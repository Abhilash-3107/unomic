"""The question "Who is this?" on a transaction put under transfers to people: whether there
is anyone to ask about, and who in People it may be already."""
from __future__ import annotations

import re
import sqlite3

from finance_copilot.db.queries.payee import with_payee
from finance_copilot.db.queries.people import (
    is_self_relationship,
    list_people,
    match_entries,
    payee_token,
    person_token_matches,
    txn_vpa,
)
from finance_copilot.parsers.description import parse_description
from finance_copilot.parsers.line import CASH_OR_CHEQUE, payee_in_line, without_title
from finance_copilot.parsers.payee import BUSINESS, classify_payee
from finance_copilot.pipeline.rules import apply_rules

# A bank's own charge, which reads like a name when nothing else is in the line.
_CHARGE = re.compile(r"\b(CHARGES?|CHRGS?|CHGS?|FEES?|GST|PENALTY|INTEREST|INT\.?PD)\b", re.IGNORECASE)


def _named_in(txn: dict) -> str:
    """Whoever a transaction is with, as a name is written. Empty when that is a number."""
    printed = parse_description(txn["raw_description"]).counterparty if txn["counterparty_key"] else None
    printed = printed or txn["counterparty_key"] or payee_in_line(txn["raw_description"]) or ""
    if "@" in printed:
        # Only the letters of an address can be a name.
        words = re.findall(r"[^\W\d_]{2,}", printed.split("@")[0])
    else:
        words = without_title(printed.split())
    # One the bank printed in mixed letters stays as it is.
    return " ".join(w.capitalize() if w.isupper() or w.islower() else w for w in words)


def person_payee(txn: dict) -> str | None:
    """The match for a transaction's payee, when it may be a person. None for cash, a cheque,
    a bank's charge, a line that names nobody for sure, and a payee the app takes for a business."""
    token = payee_token(txn)
    name = _named_in(txn)
    if token is None or classify_payee(name) == BUSINESS:
        return None
    if not txn["counterparty_key"] and (CASH_OR_CHEQUE.search(txn["raw_description"] or "") or _CHARGE.search(name)):
        return None
    known = name and apply_rules({**txn, "raw_description": name, "upi_meta": None})
    return None if known and known.merchant else token


def whos_there(conn: sqlite3.Connection, txn: dict) -> dict | None:
    """The person a transaction is recognised as with already, never the user."""
    line, vpa = (txn["raw_description"] or "").lower(), txn_vpa(txn["upi_meta"])
    return next((
        person for person, token in match_entries(conn)
        if not is_self_relationship(person["relationship"])
        and person_token_matches(token, vpa, txn["counterparty_key"], line)), None)


def called(conn: sqlite3.Connection, name: str) -> dict | None:
    """Someone in People of that name, never the user."""
    return next((
        person for person in list_people(conn)
        if person["name"].strip().casefold() == name.strip().casefold()
        and not is_self_relationship(person["relationship"])), None)


def suggest_person(conn: sqlite3.Connection, transaction_id: str) -> dict | None:
    """What to fill in when the user says who a transaction is with: {payee, name, existing,
    namesake}. `payee` stands for the payee in later questions and is None when there is
    nobody to ask about, `existing` is the person it is recognised as with already, and
    `namesake` is someone else in People with the name suggested. None when there is no such
    transaction."""
    found = conn.execute("SELECT * FROM transactions WHERE id = ?", (transaction_id,)).fetchone()
    if found is None:
        return None
    [txn] = with_payee(conn, [dict(found)])
    payee = person_payee(txn)
    if payee is None:
        return {"payee": None, "name": "", "existing": None, "namesake": None}
    name = (txn["display_name"] or "").strip() or txn["payee_name"] or _named_in(txn)
    existing = whos_there(conn, txn)
    namesake = None if existing else called(conn, name)
    shown = ("id", "name", "relationship")
    return {
        "payee": payee, "name": name,
        "existing": existing and {key: existing[key] for key in shown},
        "namesake": namesake and {key: namesake[key] for key in shown},
    }
