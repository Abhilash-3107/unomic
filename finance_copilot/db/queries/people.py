"""CRUD helpers for people/contacts."""
from __future__ import annotations

import json
import re
import sqlite3

import ulid

from finance_copilot.parsers.description import parse_description

# Relationships that mean "family" - payments to these people are labelled
# Transfers › Family rather than the generic Transfers › Peer Transfer. Kept as a
# flat set (not a per-relationship subcategory map) because Family is the only
# subcategory that currently distinguishes the person rule; everything else,
# including an unlabelled person, is a Peer Transfer.
_FAMILY_RELATIONSHIPS = frozenset(
    {
        "dad", "mom", "father", "mother", "parent", "sister", "brother",
        "sibling", "wife", "husband", "spouse", "son", "daughter", "family",
    }
)

# The user's own other accounts: money moved to them is a Self Transfer, which
# insights exclude from spending. Only a fact the user states can make a payee
# "self"; see annotate._gate_fact_categories.
SELF_RELATIONSHIP = "self"

# The shortest match that is not an address: 'ma' would find MAHESH, MANOJ and MAX Fashion.
MIN_MATCH_LENGTH = 3


def is_self_relationship(relationship: str | None) -> bool:
    return bool(relationship) and relationship.strip().lower() == SELF_RELATIONSHIP


def relationship_subcategory(relationship: str | None) -> str:
    """Map a person's relationship to the Transfers subcategory for their payments."""
    if relationship and relationship.strip().lower() in _FAMILY_RELATIONSHIPS:
        return "Family"
    return "Peer Transfer"


def relationship_category(relationship: str | None) -> tuple[str, str]:
    """(category, subcategory) for payments to a person with this relationship."""
    if is_self_relationship(relationship):
        return "Self Transfers", "Self Transfer"
    return "Transfers", relationship_subcategory(relationship)


def create_person(
    conn: sqlite3.Connection,
    name: str,
    upi: str | None = None,
    relationship: str | None = None,
) -> dict:
    person_id = str(ulid.ULID())
    conn.execute(
        "INSERT INTO people (id, name, upi, relationship) VALUES (?, ?, ?, ?)",
        (person_id, name, upi, relationship),
    )
    return {"id": person_id, "name": name, "upi": upi, "relationship": relationship}


def find_duplicate_person(
    conn: sqlite3.Connection, name: str, upi: str | None, exclude_id: str | None = None
) -> dict | None:
    """The person who already has this name and this match-token.

    Two real people can share a name, so the token tells them apart; without
    one on either side the name alone is the identity. Case and surrounding
    spaces are ignored.
    """
    def norm(value: str | None) -> str:
        return (value or "").strip().casefold()

    for row in conn.execute("SELECT * FROM people"):
        if row["id"] == exclude_id:
            continue
        if norm(row["name"]) == norm(name) and norm(row["upi"]) == norm(upi):
            return dict(row)
    return None


def get_person(conn: sqlite3.Connection, person_id: str) -> dict | None:
    row = conn.execute("SELECT * FROM people WHERE id = ?", (person_id,)).fetchone()
    return dict(row) if row else None


def list_people(conn: sqlite3.Connection) -> list[dict]:
    rows = conn.execute("SELECT * FROM people ORDER BY name").fetchall()
    return [dict(r) for r in rows]


def matching_people(conn: sqlite3.Connection) -> list[dict]:
    """The people with a match, in the order they are asked about a transaction: an
    address, then the match with the most words, then the longest. The first that fits
    decides, so "asha rao" is heard before "asha"."""
    def says_least(person: dict) -> tuple:
        match = person["upi"].strip()
        return "@" not in match, -len(match.split()), -len(match)

    return sorted((p for p in list_people(conn) if (p["upi"] or "").strip()), key=says_least)


def search_people(conn: sqlite3.Connection, query: str) -> list[dict]:
    rows = conn.execute(
        "SELECT * FROM people WHERE name LIKE ? OR upi LIKE ? ORDER BY name LIMIT 20",
        (f"%{query}%", f"%{query}%"),
    ).fetchall()
    return [dict(r) for r in rows]


def update_person(
    conn: sqlite3.Connection,
    person_id: str,
    name: str,
    upi: str | None,
    relationship: str | None = None,
) -> dict | None:
    conn.execute(
        "UPDATE people SET name = ?, upi = ?, relationship = ? WHERE id = ?",
        (name, upi, relationship, person_id),
    )
    return get_person(conn, person_id)


def delete_person(conn: sqlite3.Connection, person_id: str) -> bool:
    """Delete a person. Their id in group tags becomes their name as a raw tag, so the
    group cards and the balances keep showing who it was. Tags are not locked by a closed
    month, so this works there too."""
    from finance_copilot.db.queries.common import dump_string_list, parse_string_list

    person = get_person(conn, person_id)
    if not person:
        return False
    rows = conn.execute(
        "SELECT group_id, transaction_id, people FROM transaction_group_members WHERE people LIKE ?",
        (f"%{person_id}%",),
    ).fetchall()
    for group_id, txn_id, people in rows:
        tags = parse_string_list(people)
        if person_id not in tags:
            continue
        kept: list[str] = []
        for tag in tags:
            tag = person["name"] if tag == person_id else tag
            if tag not in kept:
                kept.append(tag)
        conn.execute(
            "UPDATE transaction_group_members SET people = ? WHERE group_id = ? AND transaction_id = ?",
            (dump_string_list(kept), group_id, txn_id),
        )
    conn.execute("DELETE FROM people WHERE id = ?", (person_id,))
    return True


def person_token_matches(
    token: str, vpa: str | None, counterparty_key: str | None, desc: str
) -> bool:
    """Whether one person match-token matches a transaction.

    Single source of truth for person→transaction matching, shared by the
    annotation pipeline (stage-1 person rule) and the People page stats.

    - VPA tokens (contain '@'): exact VPA equality when the txn has a VPA, else
      substring in the description (legacy rows ingested before VPA extraction).
    - Name tokens: each word starts the next word of the counterparty name, in
      order and from any word of it ('meena' and 'meena ver' match 'MEENA VERMA',
      'verma meena' does not); the same in the description for non-UPI rows that
      have no counterparty_key.
    """
    if "@" in token:
        if vpa:
            return vpa == token
        return token in desc
    words = token.split()
    if not words:
        return False
    if counterparty_key:
        name = counterparty_key.lower().split()
        return any(
            all(printed.startswith(word) for printed, word in zip(name[i:], words, strict=False))
            for i in range(len(name) - len(words) + 1)
        )
    return re.search(r"\b" + r"\w*[\W_]+".join(map(re.escape, words)), desc) is not None


def _txn_vpa(upi_meta) -> str | None:
    if not upi_meta:
        return None
    try:
        meta = json.loads(upi_meta) if isinstance(upi_meta, str) else upi_meta
        return (meta.get("vpa") or "").lower() or None
    except (json.JSONDecodeError, AttributeError):
        return None


# Printed before a name, and no part of it.
_TITLES = frozenset({"mr", "mrs", "ms", "miss", "dr", "shri", "sri", "smt"})
# How much of a word the bank cut short has to be left for the name to be recognised.
_CUT_LETTERS = 3


def _name_words(name: str | None) -> list[str]:
    """The words of a name in small letters, without dots and a title in front."""
    words = (name or "").casefold().replace(".", " ").split()
    while words and words[0] in _TITLES:
        words = words[1:]
    return words


def is_own_name(bank_name: str | None, payee: str | None) -> bool:
    """Whether a payee is the user's own full name as the bank prints it, or that name cut
    short at the end: then at least one whole word (an initial is none) and three letters
    of a later one are left. Never one word, so never a first name or a surname alone, and
    never a longer name. The caller only guesses from it: a namesake is possible."""
    own, printed = _name_words(bank_name), _name_words(payee)
    if len(own) < 2 or len(printed) < 2:
        return False
    if printed == own:
        return True
    if not " ".join(own).startswith(" ".join(printed)):
        return False
    told = [len(word) for word in printed if len(word) > 1]  # initials tell nobody apart
    return len(told) >= 2 and told[-1] >= _CUT_LETTERS and len(printed[-1]) > 1


def _tidy(words: list[str]) -> str:
    """Words as a name is written. One the bank printed in mixed letters stays as it is."""
    return " ".join(w.capitalize() if w.isupper() or w.islower() else w for w in words)


def _named_in(row: dict) -> tuple[str, str]:
    """(name, match) of whoever a transaction is with, each empty when it names nobody."""
    from finance_copilot.db.queries.payee import name_in_line

    printed = parse_description(row["raw_description"]).counterparty if row["counterparty_key"] else None
    printed = printed or row["counterparty_key"] or name_in_line(row["raw_description"]) or ""
    vpa = _txn_vpa(row["upi_meta"])
    if "@" in printed:
        # Only the letters of an address can be a name.
        words = re.findall(r"[^\W\d_]{2,}", printed.split("@")[0])
        return _tidy(words), vpa or printed.lower()
    words = printed.split()
    while words and words[0].strip(".").casefold() in _TITLES:
        words = words[1:]
    match = " ".join(words).lower()
    # One word is many people's name, so their address says it better.
    if vpa and len(words) < 2:
        match = vpa
    return _tidy(words), match


def suggest_person(conn: sqlite3.Connection, transaction_id: str) -> dict | None:
    """What to fill in when the user says who a transaction is with: {name, match,
    existing, matches}. `existing` is the person who matches it already, or None, and
    `matches` is how many transactions the match finds. None when there is no such
    transaction; empty texts when its line names nobody."""
    from finance_copilot.db.queries.payee import with_payee

    found = conn.execute("SELECT * FROM transactions WHERE id = ?", (transaction_id,)).fetchone()
    if found is None:
        return None
    [row] = with_payee(conn, [dict(found)])
    desc, vpa = (row["raw_description"] or "").lower(), _txn_vpa(row["upi_meta"])

    def fits(match: str) -> bool:
        return person_token_matches(match.strip().lower(), vpa, row["counterparty_key"], desc)

    name, match = _named_in(row)
    if len(match) < MIN_MATCH_LENGTH or not fits(match):
        match = ""
    existing = next((p for p in matching_people(conn) if fits(p["upi"])), None)
    return {
        "name": (row["display_name"] or "").strip() or row["payee_name"] or name,
        "match": match,
        "existing": existing and {key: existing[key] for key in ("id", "name", "upi", "relationship")},
        "matches": len(matched_transaction_ids(conn, match)),
    }


def matched_transaction_ids(conn: sqlite3.Connection, token: str) -> list[str]:
    """Transaction ids whose counterparty matches this person's match-token.

    Reuses the pipeline's matching predicate so the People page and the auto
    annotation agree on "this is a payment to/from this person".
    """
    if not token:
        return []
    token = token.strip().lower()
    rows = conn.execute(
        "SELECT id, raw_description, counterparty_key, upi_meta FROM transactions"
    ).fetchall()
    matched = []
    for r in rows:
        desc = (r["raw_description"] or "").lower()
        if person_token_matches(token, _txn_vpa(r["upi_meta"]), r["counterparty_key"], desc):
            matched.append(r["id"])
    return matched


def people_transaction_stats(conn: sqlite3.Connection) -> dict[str, dict]:
    """Per-person match count and net sent/received over all transactions.

    Returns {person_id: {matched, sent, received}}. `sent` is money that
    left the account to this person (debits), `received` is money that came from
    them (credits). They are context, not a balance: the balance is groups.person_balances. People with no match token, or whose
    token matches nothing, get zeroes.
    """
    people = list_people(conn)
    # One scan of transactions, matched against every token, so the whole page is
    # O(people x txns) in Python but a single DB round-trip.
    rows = conn.execute(
        """
        SELECT t.id, t.raw_description, t.counterparty_key, t.upi_meta,
               t.amount, t.debit_credit
        FROM transactions t
        """
    ).fetchall()
    prepared = [
        (r, (r["raw_description"] or "").lower(), _txn_vpa(r["upi_meta"]))
        for r in rows
    ]
    stats: dict[str, dict] = {}
    for p in people:
        token = (p.get("upi") or "").strip().lower()
        acc = {"matched": 0, "sent": 0.0, "received": 0.0}
        if token:
            for r, desc, vpa in prepared:
                if person_token_matches(token, vpa, r["counterparty_key"], desc):
                    acc["matched"] += 1
                    if r["debit_credit"] == "debit":
                        acc["sent"] += r["amount"]
                    else:
                        acc["received"] += r["amount"]
        acc["sent"] = round(acc["sent"], 2)
        acc["received"] = round(acc["received"], 2)
        stats[p["id"]] = acc
    return stats
