"""CRUD helpers for people/contacts."""
from __future__ import annotations

import json
import re
import sqlite3
import unicodedata
from collections.abc import Callable, Iterator
from functools import lru_cache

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
    words, in_line = _of_token(token)
    if not words:
        return False
    if counterparty_key:
        name = counterparty_key.lower().split()
        return any(
            all(printed.startswith(word) for printed, word in zip(name[i:], words, strict=False))
            for i in range(len(name) - len(words) + 1)
        )
    return in_line(desc) is not None


@lru_cache(maxsize=1000)
def _of_token(token: str) -> tuple[list[str], Callable]:
    """A name token's words, and the search for them in a line."""
    words = token.split()
    return words, re.compile(r"\b" + r"\w*[\W_]+".join(map(re.escape, words))).search


def _matched(token: str, prepared: list[tuple]) -> Iterator[sqlite3.Row]:
    """The rows one match finds, of (row, its line in small letters, its VPA). A name is
    asked about once for each payee, however many transactions the payee has."""
    by_payee: dict[str, bool] = {}
    for row, desc, vpa in prepared:
        key = row["counterparty_key"]
        if not key or "@" in token:
            found = person_token_matches(token, vpa, key, desc)
        elif (found := by_payee.get(key)) is None:
            found = by_payee[key] = person_token_matches(token, vpa, key, desc)
        if found:
            yield row


def _prepared(rows: list[sqlite3.Row]) -> list[tuple]:
    return [(r, (r["raw_description"] or "").lower(), _txn_vpa(r["upi_meta"])) for r in rows]


def _txn_vpa(upi_meta) -> str | None:
    if not upi_meta:
        return None
    try:
        meta = json.loads(upi_meta) if isinstance(upi_meta, str) else upi_meta
        return (meta.get("vpa") or "").lower() or None
    except (json.JSONDecodeError, AttributeError):
        return None


# Printed before a name, and no part of it. "Sri" is a first name too, so it is one only
# when a whole name follows.
_TITLES = frozenset({"mr", "mrs", "ms", "miss", "dr", "shri", "smt"})
_TITLE_OR_NAME = "sri"
# How much of a word the bank cut short has to be left for the name to be recognised.
_CUT_LETTERS = 3


def _without_title(words: list[str]) -> list[str]:
    while words:
        first = words[0].strip(".").casefold()
        if first not in _TITLES and not (first == _TITLE_OR_NAME and len(words) > 2):
            break
        words = words[1:]
    return words


def _name_words(name: str | None) -> list[str]:
    """The words of a name in small letters, without accents, dots, hyphens and a title
    in front."""
    plain = "".join(c for c in unicodedata.normalize("NFKD", name or "") if not unicodedata.combining(c))
    return _without_title(re.sub("[.-]", " ", plain.casefold()).split())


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


def own_name_in_line(bank_name: str | None, raw_description: str | None) -> bool:
    """is_own_name for a line with no payee key, which may name more than one party."""
    from finance_copilot.db.queries.payee import is_way_of_paying

    def is_user(words: list[str]) -> bool:
        # "TO", "TRANSFER" and the like in front are no part of it, unless it begins so.
        while words:
            if is_own_name(bank_name, " ".join(words)):
                return True
            words = words[1:] if is_way_of_paying(words[0]) else []
        return False

    return bool(bank_name) and _with_the_user(raw_description, is_user) is not None


def self_person_matches(
    token: str, vpa: str | None, counterparty_key: str | None, desc: str, bank_name: str | None,
) -> str | None:
    """person_token_matches for a person who is the user: "sure", or why it is only a guess,
    "name" or "number", or None. Self Transfers are left out of spending and income, so in a
    line with no payee key a name has to be who the money is with: the account holder is
    printed beside the other party on many a line. A match with a number in it, such as an
    account's, is looked for in the whole line, and is sure when the line names nobody but
    the user, by `bank_name`."""
    from finance_copilot.db.queries.payee import line_parts

    if not person_token_matches(token, vpa, counterparty_key, desc):
        return None
    if counterparty_key or "@" in token:
        return "sure"
    if re.search(r"\d{3}", token):
        others = [words for words in line_parts(desc) if not is_own_name(bank_name, " ".join(words))]
        return "number" if others else "sure"
    return _with_the_user(desc, lambda words: person_token_matches(token, None, None, " ".join(words)))


def _with_the_user(line: str | None, is_user: Callable[[list[str]], bool]) -> str | None:
    """Whether the user is the first party a line names, and no one else is named after: a
    name that follows another is only who received the money, and one that another follows
    is only who sent it. "sure" when the line says nothing else; "name" when a bank's
    written name or a single other word is there too, which may be the other party."""
    from finance_copilot.db.queries.payee import (
        is_way_of_paying,
        may_be_someone,
        printed_parts,
        says_something,
    )

    parts = printed_parts(line)
    parties = [words for words in parts if may_be_someone(words)]
    if not parties or not is_user(parties[0]):
        return None
    others = [words for words in parts if words not in parties or not is_user(words)]
    if any(words in parties and sum(not is_way_of_paying(word) for word in words) > 1 for words in others):
        return None
    return "name" if any(map(says_something, others)) else "sure"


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
    words = _without_title(printed.split())
    match = " ".join(words).lower()
    # One word is many people's name, so their address says it better.
    if vpa and len(words) < 2:
        match = vpa
    return _tidy(words), match


def _namesake(conn: sqlite3.Connection, name: str, match: str, existing: dict | None) -> dict | None:
    """Someone in People called `name` who does not match the transaction yet, so that no
    second one need be added. `can_take_match`: given `match` they keep every transaction
    their own match finds now. Never the user's own entry."""
    same = [
        p for p in list_people(conn)
        if p["name"].strip().casefold() == name.strip().casefold() and not is_self_relationship(p["relationship"])
        and p["id"] != (existing or {}).get("id")
    ]
    if not same:
        return None
    found = set(matched_transaction_ids(conn, match))
    for person in same:
        person["can_take_match"] = not match or found.issuperset(matched_transaction_ids(conn, person["upi"] or ""))
    return max(same, key=lambda p: p["can_take_match"])


def suggest_person(conn: sqlite3.Connection, transaction_id: str, name: str | None = None) -> dict | None:
    """What to fill in when the user says who a transaction is with: {name, match,
    existing, matches, namesake}. `existing` is the person who matches it already, or None,
    `matches` is how many transactions the match finds, and `namesake` is someone else in
    People who is called `name`, or else the name suggested. None when there is no such
    transaction; empty texts when its line names nobody."""
    from finance_copilot.db.queries.payee import with_payee

    found = conn.execute("SELECT * FROM transactions WHERE id = ?", (transaction_id,)).fetchone()
    if found is None:
        return None
    [row] = with_payee(conn, [dict(found)])
    desc, vpa = (row["raw_description"] or "").lower(), _txn_vpa(row["upi_meta"])

    def fits(match: str) -> bool:
        return person_token_matches(match.strip().lower(), vpa, row["counterparty_key"], desc)

    printed, match = _named_in(row)
    if len(match) < MIN_MATCH_LENGTH or not fits(match):
        match = ""
    existing = next((p for p in matching_people(conn) if fits(p["upi"])), None)
    suggested = (row["display_name"] or "").strip() or row["payee_name"] or printed
    namesake = _namesake(conn, name or suggested, match, existing)
    shown = ("id", "name", "upi", "relationship")
    return {
        "name": suggested,
        "match": match,
        "existing": existing and {key: existing[key] for key in shown},
        "matches": len(matched_transaction_ids(conn, match)),
        "namesake": namesake and {key: namesake[key] for key in (*shown, "can_take_match")},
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
    return [r["id"] for r in _matched(token, _prepared(rows))]


def people_transaction_stats(conn: sqlite3.Connection) -> dict[str, dict]:
    """Per-person match count and net sent/received over all transactions.

    Returns {person_id: {matched, sent, received}}. `sent` is money that
    left the account to this person (debits), `received` is money that came from
    them (credits). They are context, not a balance: the balance is groups.person_balances. People with no match token, or whose
    token matches nothing, get zeroes.
    """
    people = list_people(conn)
    # One scan of transactions, matched against every token: a single DB round-trip.
    rows = conn.execute(
        """
        SELECT t.id, t.raw_description, t.counterparty_key, t.upi_meta,
               t.amount, t.debit_credit
        FROM transactions t
        """
    ).fetchall()
    prepared = _prepared(rows)
    stats: dict[str, dict] = {}
    for p in people:
        token = (p.get("upi") or "").strip().lower()
        acc = {"matched": 0, "sent": 0.0, "received": 0.0}
        if token:
            for r in _matched(token, prepared):
                acc["matched"] += 1
                acc["sent" if r["debit_credit"] == "debit" else "received"] += r["amount"]
        acc["sent"] = round(acc["sent"], 2)
        acc["received"] = round(acc["received"], 2)
        stats[p["id"]] = acc
    return stats
