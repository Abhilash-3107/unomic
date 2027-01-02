"""People/contacts routes: create, list, suggest, change, delete."""
from __future__ import annotations

import sqlite3

from fastapi import APIRouter, BackgroundTasks, Depends
from pydantic import BaseModel, Field

from finance_copilot.actions.write_common import after_response, still_there
from finance_copilot.actions.write_labels import Shown
from finance_copilot.api.deps import get_db
from finance_copilot.api.routes.annotations import GroupLabel
from finance_copilot.changes.engine import apply_now
from finance_copilot.db.queries.groups import people_with_standing
from finance_copilot.db.queries.people import get_person, payees_shown, relationship_category
from finance_copilot.db.queries.who import suggest_person

router = APIRouter()


def _label(person: dict) -> dict:
    """The category that fits what this person is to the user."""
    category, subcategory = relationship_category(person["relationship"])
    return {"category": category, "subcategory": subcategory}


class PersonCreate(BaseModel):
    name: str
    upi: str | None = None
    relationship: str | None = None


@router.post("", status_code=201)
def create(body: PersonCreate, conn: sqlite3.Connection = Depends(get_db)):
    """Add a person. `updated` is how many transactions already there were categorised
    because of it: part of the change, so undoing it takes them back too. `consequence` is
    a sentence for the screen when that changes what counts as spending or income. `label`
    is the category that fits them, for the transaction the person was named on."""
    out, change_id = apply_now(conn, "add_person", body.model_dump())
    person = still_there(get_person(conn, out.person_id), "Person")
    return {
        **{key: person[key] for key in ("id", "name", "upi", "relationship")},
        "change_id": change_id, "updated": out.updated, "consequence": out.consequence, "label": _label(person),
    }


@router.get("")
def list_all(q: str = "", conn: sqlite3.Connection = Depends(get_db)):
    """List people (optionally name/upi-filtered), each with their one balance
    (what they owe you, negative when you owe them) and its per-group parts, plus
    match count and sent/received over the transactions their match-token matches."""
    return people_with_standing(conn, q)


@router.get("/suggest")
def suggest(transaction_id: str, conn: sqlite3.Connection = Depends(get_db)):
    """Whether to ask who this transaction is with, and what to fill in: `payee` is null when
    there is nobody to ask about (cash, a charge, a business). Then a name, the person it is
    recognised as with already or null, and someone else in People with that name or null."""
    return still_there(suggest_person(conn, transaction_id), "Transaction")


class Who(BaseModel):
    transaction_ids: list[str] = Field(min_length=1)
    name: str
    relationship: str | None = None
    known_id: str | None = None
    # The category they were about to get when the question came up, saved with its answer;
    # `seen` as in POST /annotations/bulk-label.
    label: GroupLabel | None = None
    seen: list[Shown] = Field(default_factory=list)


@router.post("/who")
def who(body: Who, background_tasks: BackgroundTasks, conn: sqlite3.Connection = Depends(get_db)):
    """The answer to "Who is this?": the person, the payee they are known by and the category
    that fits, or the `label` sent, as one change: all of it is saved or none. `label` is that category, `moved` the transactions that have it
    by this answer, and `stayed` those answered for that kept another, each with what it has.
    When that is someone in People and not `known_id`, whom the question showed, nothing is
    saved: 409, with them as `person`, so that the question can say so first."""
    with after_response(background_tasks.add_task):
        out, change_id = apply_now(conn, "name_payee", {
            **body.model_dump(exclude={"label", "seen"}), "label": body.label and body.label.values(), "shown": body.seen})
    person = still_there(get_person(conn, out.person_id), "Person")
    return {
        "person": {key: person[key] for key in ("id", "name", "relationship")}, "label": _label(person),
        "moved": out.moved, "stayed": out.stayed, "consequence": out.consequence, "change_id": change_id,
    }


class PersonUpdate(BaseModel):
    """Every field is optional; one that is left out stays as it is. An explicit
    null clears the match or the relationship. `remove_payee` is one of their `payees`."""
    name: str | None = None
    upi: str | None = None
    relationship: str | None = None
    remove_payee: str | None = None


@router.patch("/{person_id}")
def update(person_id: str, body: PersonUpdate, conn: sqlite3.Connection = Depends(get_db)):
    """Change a person. `updated`, `consequence` and `label` as in create."""
    out, change_id = apply_now(conn, "update_person", {"person_id": person_id, **body.model_dump(exclude_unset=True)})
    person = still_there(get_person(conn, person_id), "Person")
    return {
        **person, "payees": payees_shown(person), "change_id": change_id, "updated": out.updated, "consequence": out.consequence,
        "label": _label(person),
    }


@router.delete("/{person_id}")
def remove(person_id: str, conn: sqlite3.Connection = Depends(get_db)):
    _, change_id = apply_now(conn, "delete_person", {"person_id": person_id})
    return {"change_id": change_id}
