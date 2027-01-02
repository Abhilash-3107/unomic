"""The people the user knows.

Adding or changing one also categorises the transactions already there that are with them
(pipeline/annotate.apply_person). That is done in `apply`, never after it, so that a request
shows every transaction it would change and one undo takes all of it back."""
from __future__ import annotations

import sqlite3

from pydantic import BaseModel, Field

from finance_copilot.actions.errors import ActionError
from finance_copilot.actions.registry import ActionInput, action, in_summary
from finance_copilot.actions.write_common import PatchInput, count
from finance_copilot.actions.write_labels import (
    LabelValues,
    SetCategory,
    Shown,
    Taught,
    after_undo,
    refuse_answered_since,
    taught_many,
    teach,
)
from finance_copilot.db.queries.annotations import get_annotation_by_transaction
from finance_copilot.db.queries.common import dump_string_list
from finance_copilot.db.queries.months import ids_touching_closed
from finance_copilot.db.queries.people import (
    MIN_MATCH_LENGTH,
    clear_payee_names,
    create_person,
    delete_person,
    find_duplicate_person,
    get_person,
    give_payee,
    relationship_category,
    remove_payee,
    update_person,
)
from finance_copilot.db.queries.who import called, person_payee, whos_there


def _clean(
    conn: sqlite3.Connection, name: str, upi: str | None, exclude_id: str | None = None, check_token: bool = True
) -> tuple[str, str | None]:
    """Trim the name and match, and refuse a second copy of the same person."""
    name = name.strip()
    upi = (upi or "").strip() or None
    if not name:
        raise ActionError("invalid_input", "Give the person a name.")
    # A short match is a collision hazard. A VPA (with '@') is matched exactly.
    if check_token and upi and "@" not in upi and len(upi) < MIN_MATCH_LENGTH:
        raise ActionError("invalid_input", "Match token must be at least 3 characters (it matches by name prefix).")
    clash = find_duplicate_person(conn, name, upi, exclude_id)
    if clash:
        have = f"You already have {clash['name']}"
        raise ActionError("conflict", f'{have} with the match "{clash["upi"]}".' if clash["upi"] else f"{have}.")
    return name, upi


def _person(conn: sqlite3.Connection, person_id: str) -> dict:
    person = get_person(conn, person_id)
    if not person:
        raise ActionError("not_found", "Person not found")
    return person


def _categorise(
    conn: sqlite3.Connection, before: dict | None, person_id: str, change, *, only_name: bool = False,
) -> _Saved:
    from finance_copilot.pipeline.annotate import apply_person

    found = apply_person(conn, before, _person(conn, person_id), only_name=only_name)
    change.consequence = " ".join(
        f"{'This transaction' if n == 1 else f'These {n} transactions'} will {what}."
        for n, what in ((found.left_out, "no longer count as spending or income"),
                        (found.counted, "count as spending or income again")) if n)
    return _Saved(person_id=person_id, updated=len(found.updated), changed=found.updated, consequence=change.consequence or None)


def _with(updated: int) -> str:
    """The end of a summary, which reads the same once done and while it is asked for."""
    return f", with {count(updated, 'transaction')} updated" if updated else ""


class _Person(BaseModel):
    person_id: str


class _Saved(_Person):
    updated: int = Field(0, description="How many transactions already there were categorised because of it")
    changed: list[str] = Field(default_factory=list, exclude=True)  # their ids
    consequence: str | None = Field(None, description="What that does to the figures, when it changes them")


@action(name="add_person", effect="write", summary="Add a person; guesses on their transactions follow",
        tier="change", destructive=False, idempotent=True)
class AddPerson:
    class Input(ActionInput):
        name: str = Field(description="The person's name")
        upi: str | None = Field(None, description="Words or a UPI address their transactions are recognised by")
        relationship: str | None = Field(None, description="Who they are to the user, such as friend or family")

    Output = _Saved

    @staticmethod
    def apply(conn, inp, change) -> _Saved:
        name, upi = _clean(conn, inp.name, inp.upi)
        person = create_person(conn, name, upi, inp.relationship or None)
        saved = _categorise(conn, None, person["id"], change)
        change.summary = f"Added {in_summary(name)} to People{_with(saved.updated)}"
        return saved


@action(name="update_person", effect="write", summary="Change a person; guesses on their transactions follow",
        tier="change", destructive=False, idempotent=True, always=True)
class UpdatePerson:
    unclearable = {"name": "A person needs a name."}

    class Input(PatchInput):
        person_id: str = Field(description="A person's id, from list_people")
        name: str | None = Field(None, description="The new name")
        upi: str | None = Field(
            None, description="Words or a UPI address their transactions are recognised by. Empty text clears it")
        relationship: str | None = Field(None, description="Who they are to the user. Empty text clears it")
        remove_payee: str | None = Field(None, description="A payee that is not them, as list_people has it in match")

    Output = _Saved

    @staticmethod
    def apply(conn, inp, change) -> _Saved:
        current = _person(conn, inp.person_id)
        sent = inp.model_fields_set
        name, upi = _clean(
            conn,
            current["name"] if inp.name is None else inp.name,
            inp.upi if "upi" in sent else current["upi"],
            exclude_id=inp.person_id,
            # A match saved before the 3-character rule stays editable on its own terms.
            check_token="upi" in sent,
        )
        relationship = (inp.relationship or None) if "relationship" in sent else current["relationship"]
        update_person(conn, inp.person_id, name, upi, relationship)
        if inp.remove_payee:
            remove_payee(conn, current, inp.remove_payee)
        # A name is only what the app calls them: no transaction is decided again by it.
        only_name = not sent & {"upi", "relationship", "remove_payee"}
        saved = _categorise(conn, current, inp.person_id, change, only_name=only_name)
        was = current["name"]
        if name != was:
            clear_payee_names(conn, inp.person_id)
            change.summary = f"Renamed {in_summary(was)} to {in_summary(name)}{_with(saved.updated)}"
        else:
            change.summary = f"Changed {in_summary(was)} in People{_with(saved.updated)}"
        return saved


def _as_words(relationship: str | None) -> str:
    """" as a friend", " as your sister"; the same words as ui/src/lib/who.js."""
    if relationship in (None, "", "other"):
        return ""
    if relationship == "family":
        return " as family"
    return f" as {'a' if relationship in ('friend', 'colleague') else 'your'} {relationship}"


def _is(label: dict | None, category: str, subcategory: str | None) -> bool:
    return label is not None and (label["category"], label.get("subcategory")) == (category, subcategory)


@action(name="name_payee", effect="write", summary="Say who a payee is; guesses on their transactions follow",
        tier="change", destructive=False, idempotent=True)
class NamePayee:
    """The answer to "Who is this?", asked of transactions about to go, or already, under
    transfers to people.

    Who it is, the payee they are known by from now on, the category the transactions are
    given with it (`label`) and the one that fits the person are one change, all of it or
    none. Of the transactions answered for, only a Peer Transfer becomes Family: any other
    category was chosen on purpose, or elsewhere since."""
    app_only = True

    class Input(ActionInput):
        transaction_ids: list[str] = Field(min_length=1)
        name: str
        relationship: str | None = None  # None: as it is in People
        known_id: str | None = None  # the person the question said this is, None for nobody
        label: LabelValues | None = None  # the category waiting for this answer, None when they have it
        shown: list[Shown] = Field(default_factory=list)  # with `label`, as in SetCategory

    class Output(Taught):
        person_id: str
        moved: list[str]  # the transactions that have the person's category by this answer
        stayed: list[dict]  # of those answered for, the ones with another, and which
        consequence: str | None = None

    after_undo = staticmethod(after_undo)

    @staticmethod
    def apply(conn, inp, change) -> NamePayee.Output:
        rows = [dict(r) for r in conn.execute(
            "SELECT t.* FROM json_each(?) j JOIN transactions t ON t.id = j.value GROUP BY t.id ORDER BY MIN(j.key)",
            (dump_string_list(inp.transaction_ids),))]
        if not rows:
            raise ActionError("not_found", "Transaction not found")
        ids = [r["id"] for r in rows]
        refuse_answered_since(conn, inp.shown)
        if person_payee(rows[0]) is None:
            raise ActionError("invalid_input", "Nothing in this transaction says who it is with.")
        name = " ".join(inp.name.split())
        if not name:
            raise ActionError("invalid_input", "Give the person a name.")

        # Someone else who has the name typed, else whoever the payee was taken for.
        known = called(conn, name) or whos_there(conn, rows[0])
        if known and known["id"] != inp.known_id:
            # To answer for them may rename them or change what they are: not unseen.
            raise ActionError(
                "conflict", f"{known['name']} is already in People{_as_words(known['relationship'])}.",
                person={key: known[key] for key in ("id", "name", "relationship")})
        relationship = inp.relationship or (known and known["relationship"])
        if known and relationship == "family" and relationship_category(known["relationship"])[1] == "Family":
            relationship = known["relationship"]  # a sister is family already, and said better
        if known:
            if name.casefold() == known["name"].casefold():
                name = known["name"]  # as it is written in People
            person_id = known["id"]
            update_person(conn, person_id, name, known["upi"], relationship)
        else:
            person_id = create_person(conn, name, None, relationship)["id"]
        for token in dict.fromkeys(person_payee(r) for r in rows):
            if token is not None:
                give_payee(conn, person_id, token)
        clear_payee_names(conn, person_id)

        category, subcategory = relationship_category(relationship)
        if inp.label:
            values = dict(inp.label)
            if subcategory == "Family" and _is(values, "Transfers", "Peer Transfer"):
                values |= {"category": category, "subcategory": subcategory}
            SetCategory.answer(conn, ids, values, change)
        frozen = ids_touching_closed(conn, ids)
        relabel = [
            t for t in ids if subcategory == "Family" and t not in frozen
            and _is(get_annotation_by_transaction(conn, t), "Transfers", "Peer Transfer")]
        if relabel:
            SetCategory.answer(conn, relabel, {"category": category, "subcategory": subcategory}, change)
        saved = _categorise(conn, known, person_id, change)
        labels = {t: get_annotation_by_transaction(conn, t) for t in dict.fromkeys([*ids, *saved.changed])}
        moved = [t for t, label in labels.items() if _is(label, category, subcategory)]
        others, shown = _with(len(set(saved.changed) - set(ids)) + (len(ids) if inp.label else 0)), in_summary(name)
        if known is None:
            change.summary = f"Added {shown} to People{others}"
        elif known["name"] != name:
            change.summary = f"Renamed {in_summary(known['name'])} to {shown}{others}"
        else:
            change.summary = f"Changed {shown} in People{others}"
        return NamePayee.Output(
            person_id=person_id, moved=moved, consequence=saved.consequence,
            stayed=[{
                "transaction_id": t, "category": labels[t] and labels[t]["category"],
                "subcategory": labels[t] and labels[t]["subcategory"],
            } for t in ids if t not in moved])

    @staticmethod
    def follow_up(conn, inp, out, change) -> None:
        teach(conn, out, change, taught_many(inp.transaction_ids, change))


@action(name="delete_person", effect="write", summary="Delete a person; groups keep the name",
        tier="change", destructive=True, idempotent=True)
class DeletePerson:
    class Input(ActionInput):
        person_id: str = Field(description="A person's id, from list_people")

    Output = _Person

    @staticmethod
    def apply(conn, inp, change) -> _Person:
        name = _person(conn, inp.person_id)["name"]
        delete_person(conn, inp.person_id)
        change.summary = f"Removed {in_summary(name)} from People"
        return _Person(person_id=inp.person_id)
