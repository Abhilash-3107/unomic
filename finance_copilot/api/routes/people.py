"""People/contacts routes: create, list, suggest, change, delete."""
from __future__ import annotations

import sqlite3

from fastapi import APIRouter, Depends
from pydantic import BaseModel

from finance_copilot.actions.write_common import still_there
from finance_copilot.api.deps import get_db
from finance_copilot.changes.engine import apply_now
from finance_copilot.db.queries.groups import people_with_standing
from finance_copilot.db.queries.people import get_person, relationship_category, suggest_person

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
def suggest(transaction_id: str, name: str | None = None, conn: sqlite3.Connection = Depends(get_db)):
    """A name and a match for whoever this transaction is with (empty texts when its line
    names nobody), the person who matches it already or null, how many transactions the
    match finds, and someone else in People with that name (or with `name`, as typed) or null."""
    return still_there(suggest_person(conn, transaction_id, name), "Transaction")


class PersonUpdate(BaseModel):
    """Every field is optional; one that is left out stays as it is. An explicit
    null clears the match or the relationship."""
    name: str | None = None
    upi: str | None = None
    relationship: str | None = None


@router.patch("/{person_id}")
def update(person_id: str, body: PersonUpdate, conn: sqlite3.Connection = Depends(get_db)):
    """Change a person. `updated`, `consequence` and `label` as in create."""
    out, change_id = apply_now(conn, "update_person", {"person_id": person_id, **body.model_dump(exclude_unset=True)})
    person = still_there(get_person(conn, person_id), "Person")
    return {
        **person, "change_id": change_id, "updated": out.updated, "consequence": out.consequence,
        "label": _label(person),
    }


@router.delete("/{person_id}")
def remove(person_id: str, conn: sqlite3.Connection = Depends(get_db)):
    _, change_id = apply_now(conn, "delete_person", {"person_id": person_id})
    return {"change_id": change_id}
