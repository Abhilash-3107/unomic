"""CRUD helpers for people/contacts."""
from __future__ import annotations

import json
import re
import sqlite3
import unicodedata
from collections.abc import Callable, Iterable, Iterator
from functools import lru_cache

import ulid

from finance_copilot.db.connection import fold
from finance_copilot.db.queries.common import dump_string_list, parse_string_list
from finance_copilot.parsers.line import (
    CUT_LETTERS,
    is_way_of_paying,
    line_parts,
    may_be_someone,
    payee_in_line,
    printed_parts,
    says_something,
    without_title,
)
from finance_copilot.parsers.payee import BUSINESS, classify_payee

# Relationships that mean "family" - payments to these people are labelled
# Transfers › Family rather than the generic Transfers › Peer Transfer. Kept as a
# flat set (not a per-relationship subcategory map) because Family is the only
# subcategory that currently distinguishes the person rule; everything else,
# including an unlabelled person, is a Peer Transfer.
_FAMILY_RELATIONSHIPS = frozenset(
    {
        "dad", "mom", "father", "mother", "parent", "sister", "brother",
        "sibling", "wife", "husband", "spouse", "son", "daughter", "family",
        # Typed in the person's own words.
        "mum", "mummy", "mommy", "mama", "maa", "ma", "amma", "papa", "daddy", "baba", "appa", "parents", "sis", "didi",
        "bro", "bhai", "bhaiya", "partner", "child", "kid", "aunt", "aunty", "auntie", "uncle", "cousin", "niece",
        "nephew", "grandma", "grandpa", "grandmother", "grandfather", "grandson", "granddaughter", "nani", "nana",
        "dadi", "dada", "chacha", "chachi", "mausi", "bua", "relative", "fiance", "fiancee",
    }
)
# What may stand before one of them: "elder sister", "my mom", "step-brother". Any other word
# makes it someone else ("business partner", "friend's brother").
_FAMILY_KIND = frozenset({"my", "elder", "older", "eldest", "younger", "youngest", "big", "little", "step", "half", "twin", "great"})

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
    words = re.findall("[a-z]+", (relationship or "").lower())
    if words[-2:] == ["in", "law"]:
        words = words[:-2]
    family = bool(words) and words[-1] in _FAMILY_RELATIONSHIPS and _FAMILY_KIND.issuperset(words[:-1])
    return "Family" if family else "Peer Transfer"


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


# What a match that is one exact payee begins with. A person answered for in "Who is this?"
# has these (people.payees), so that KIRAN is never KIRAN STORES too.
_EXACT = "="
_LINE = "line:"  # a payee with no key, known by the name its line prints


def payee_token(txn: sqlite3.Row | dict) -> str | None:
    """The exact match for a transaction's payee, and for no other: its key, or its UPI
    address when the key is one word, which is many people's name. With no key, the full name
    its line prints, and None when that is in any doubt (line.payee_in_line)."""
    key, vpa = (txn["counterparty_key"] or "").lower(), txn_vpa(txn["upi_meta"])
    if key:
        return _EXACT + (vpa if vpa and ("@" in key or len(without_title(key.split())) < 2) else key)
    name = payee_in_line(txn["raw_description"])
    return f"{_EXACT}{_LINE}{name.lower()}" if name else None


def payees_shown(person: dict) -> list[str]:
    """The exact payees a person is known by, as read on a screen. One that some lines print
    with a key and some without reads the same, and is there once."""
    return list(dict.fromkeys(map(_as_shown, parse_string_list(person["payees"]))))


def _as_shown(token: str) -> str:
    return token.removeprefix(_EXACT).removeprefix(_LINE)


def match_tokens(person: dict | None) -> list[str]:
    """Everything a person's transactions are recognised by: the payees they were said to
    be, then the match typed in People."""
    if person is None:
        return []
    typed = (person.get("upi") or "").strip().lower()
    return [*parse_string_list(person.get("payees")), *([typed] if typed else [])]


def match_entries(conn: sqlite3.Connection) -> list[tuple[dict, str]]:
    """(person, match) for every match, in the order they are asked about a transaction: one
    exact payee, an address, then the match with the most words, then the longest. The first
    that fits decides, so "asha rao" is heard before "asha"."""
    def says_least(entry: tuple[dict, str]) -> tuple:
        match = entry[1]
        return not match.startswith(_EXACT), "@" not in match, -len(match.split()), -len(match)

    return sorted(((p, token) for p in list_people(conn) for token in match_tokens(p)), key=says_least)


def give_payee(conn: sqlite3.Connection, person_id: str, token: str) -> None:
    """Make a payee this person's, and no one else's."""
    for person in list_people(conn):
        had = parse_string_list(person["payees"])
        now = [p for p in had if p != token] + ([token] if person["id"] == person_id else [])
        if now != had:
            _set_payees(conn, person["id"], now)


def remove_payee(conn: sqlite3.Connection, person: dict, shown: str) -> None:
    """Take a payee off a person, by what payees_shown calls it."""
    had = parse_string_list(person["payees"])
    now = [p for p in had if _as_shown(p) != shown.strip().lower()]
    if now != had:
        _set_payees(conn, person["id"], now)


def leave_claimed(conn: sqlite3.Connection, person_id: str) -> None:
    """Take off a person the payees that are someone else's too: an undo put them back."""
    had, taken = [], set()
    for person in list_people(conn):
        payees = parse_string_list(person["payees"])
        if person["id"] == person_id:
            had = payees
        else:
            taken.update(payees)
    if not taken.isdisjoint(had):
        _set_payees(conn, person_id, [p for p in had if p not in taken])


def move_person_payee(conn: sqlite3.Connection, old_key: str, new_key: str) -> None:
    """A person follows their payee to its new key. Caller commits."""
    old, new = _EXACT + old_key.lower(), _EXACT + new_key.lower()
    for person in list_people(conn):
        had = parse_string_list(person["payees"])
        if old in had:
            _set_payees(conn, person["id"], list(dict.fromkeys(new if p == old else p for p in had)))


def _set_payees(conn: sqlite3.Connection, person_id: str, payees: list[str]) -> None:
    conn.execute("UPDATE people SET payees = ? WHERE id = ?", (dump_string_list(payees) if payees else None, person_id))


def search_people(conn: sqlite3.Connection, query: str) -> list[dict]:
    rows = conn.execute(
        "SELECT * FROM people WHERE name LIKE ? OR upi LIKE ? OR payees LIKE ? ORDER BY name LIMIT 20",
        (f"%{query}%",) * 3,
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
    annotation pipeline (stage-1 person rule) and the People page stats. `desc` is the line
    as printed.

    - One exact payee (begins with '='; see payee_token): that payee and no other.
    - VPA tokens (contain '@'): exact VPA equality when the txn has a VPA, else
      substring in the description (legacy rows ingested before VPA extraction).
    - Name tokens: each word starts the next word of the counterparty name, in
      order and from any word of it ('meena' and 'meena ver' match 'MEENA VERMA',
      'verma meena' does not); the same in the description for non-UPI rows that
      have no counterparty_key.
    """
    if token.startswith(_EXACT):
        return token in _exact_matches(vpa, counterparty_key, desc)
    if "@" in token:
        if vpa:
            return vpa == token
        return token in desc.lower()
    words, in_line = _of_token(token)
    if not words:
        return False
    if counterparty_key:
        name = counterparty_key.lower().split()
        return any(
            all(printed.startswith(word) for printed, word in zip(name[i:], words, strict=False))
            for i in range(len(name) - len(words) + 1)
        )
    return in_line(desc.lower()) is not None


def _exact_matches(vpa: str | None, counterparty_key: str | None, desc: str) -> set[str]:
    """Every exact match that would find a transaction."""
    name = None if counterparty_key else payee_in_line(desc)
    return {_EXACT + p.lower() for p in (vpa, counterparty_key, name and _LINE + name) if p}


@lru_cache(maxsize=1000)
def _of_token(token: str) -> tuple[list[str], Callable]:
    """A name token's words, and the search for them in a line."""
    words = token.split()
    return words, re.compile(r"\b" + r"\w*[\W_]+".join(map(re.escape, words))).search


def _matched(token: str, prepared: list[tuple]) -> Iterator[sqlite3.Row]:
    """The rows one match finds, of _prepared. A name is asked about once for each payee,
    however many transactions the payee has."""
    by_payee: dict[str, bool] = {}
    for row, desc, vpa, exact in prepared:
        key = row["counterparty_key"]
        if token.startswith(_EXACT):
            found = token in exact
        elif not key or "@" in token:
            found = person_token_matches(token, vpa, key, desc)
        elif (found := by_payee.get(key)) is None:
            found = by_payee[key] = person_token_matches(token, vpa, key, desc)
        if found:
            yield row


def _any_matched(tokens: Iterable[str], prepared: list[tuple]) -> Iterator[sqlite3.Row]:
    """The rows any of the matches finds, each once, in their order."""
    found = {row["id"] for token in tokens for row in _matched(token, prepared)}
    return (row for row, *_ in prepared if row["id"] in found)


def _prepared(rows: list[sqlite3.Row]) -> list[tuple]:
    """(row, its line, its VPA, the exact matches that find it)."""
    out = []
    for r in rows:
        line, vpa = r["raw_description"] or "", txn_vpa(r["upi_meta"])
        out.append((r, line, vpa, _exact_matches(vpa, r["counterparty_key"], line)))
    return out


def txn_vpa(upi_meta) -> str | None:
    if not upi_meta:
        return None
    try:
        meta = json.loads(upi_meta) if isinstance(upi_meta, str) else upi_meta
        return (meta.get("vpa") or "").lower() or None
    except (json.JSONDecodeError, AttributeError):
        return None




def _name_words(name: str | None) -> list[str]:
    """The words of a name in small letters, without accents, dots, hyphens and a title
    in front."""
    plain = "".join(c for c in unicodedata.normalize("NFKD", name or "") if not unicodedata.combining(c))
    return without_title(re.sub("[.-]", " ", plain.casefold()).split())


def first_name(name: str) -> str:
    """What to call someone by their full name: its first word that is no title or initial."""
    words = without_title(name.split())
    return next((word for word in words if len(word.strip(".")) > 1), " ".join(words))


# Spellings of one sound that differ between a bank's print and how people write their name.
_SAME_SOUND = (("ee", "i"), ("oo", "u"), ("ph", "f"), ("w", "v"))
_NEAR_LETTERS = 5  # a shorter word with a letter more or less is mostly another name


def _nearly(a: str, b: str) -> bool:
    """Whether two words are one name spelled in two ways: the same but for sounds written
    differently, or for one letter inside that is missing or swapped with its neighbour.
    Another letter in its place is another name (Meena and Meera), and so is another end
    (Sunil and Sunila)."""
    for written, sound in _SAME_SOUND:
        a, b = a.replace(written, sound), b.replace(written, sound)
    if a == b:
        return True
    if min(len(a), len(b)) < _NEAR_LETTERS or a[0] != b[0] or a[-1] != b[-1]:
        return False
    if len(a) < len(b):
        a, b = b, a
    i = next((i for i, (x, y) in enumerate(zip(a, b, strict=False)) if x != y), len(b))
    if len(a) == len(b):
        return a[i:i + 2] == b[i:i + 2][::-1] and a[i + 2:] == b[i + 2:]
    return a[i + 1:] == b[i:]


@lru_cache(maxsize=4096)
def is_own_name(name: str | None, payee: str | None) -> bool:
    """Whether a payee is the user, by the full name they gave. Banks print one name in many
    ways: surname first, without a middle name or with one the user left out, with initials,
    cut short at the end, in one word, or spelled a little differently. All of those count.

    Two whole words have to agree, so a first name or a surname alone never does, and one of
    them is the first word of the name, so that family is not taken for the user. A word
    that is not in the name makes it someone else's, except a middle name. The caller only
    guesses from it: a namesake is possible."""
    own, printed = _name_words(name), _name_words(payee)
    if len(own) < 2 or not printed:
        return False
    if printed == own or (len("".join(own)) >= 8 and "".join(printed) == "".join(own)):
        return True
    pair: dict[int, int] = {}  # which word of the name each printed word is
    whole = set()  # the words of the name that agree as words, not as initials
    near = 0

    def take(i: int, fits: Callable[[str], bool], *, as_word: bool = True) -> bool:
        found = next((k for k, word in enumerate(own) if k not in pair.values() and fits(word)), None)
        if found is None:
            return False
        pair[i] = found
        if as_word:
            whole.add(found)
        return True

    for i, word in enumerate(printed):
        take(i, word.__eq__, as_word=len(word) > 1)
    for i, word in enumerate(printed):
        if i in pair:
            continue
        if i == len(printed) - 1 and len(word) >= CUT_LETTERS and take(i, lambda w, cut=word: w.startswith(cut)):
            continue
        if len(word) > 1 and not near and take(i, lambda w, p=word: len(w) > 1 and _nearly(w, p)):
            near += 1
            continue
        take(i, lambda w, p=word: w[0] == p[0] and 1 in (len(w), len(p)), as_word=False)
    complete = len(pair) == len(own)
    if len(whole) < 2 or not (0 in whole or complete):
        return False
    # Before or after the name, a word more is a relative or a business.
    return len(pair) == len(printed) or (complete and 0 in pair and len(printed) - 1 in pair)


def may_be_own_name(name: str | None, payee: str | None) -> bool:
    """is_own_name, and for someone who gave only their first name, a person whose name
    begins with it. That fits a namesake too, so nothing but a question may hang on it."""
    own = _name_words(name)
    if len(own) != 1:
        return is_own_name(name, payee)
    printed = _name_words(payee)
    return (len(own[0]) >= 4 and 2 <= len(printed) <= 4 and _nearly(own[0], printed[0])
            and all(word.isalpha() for word in printed) and classify_payee(payee) != BUSINESS)


def own_name_in_line(name: str | None, raw_description: str | None) -> bool:
    """may_be_own_name for a line with no payee key, which may name more than one party."""
    def is_user(words: list[str]) -> bool:
        # "TO", "TRANSFER" and the like in front are no part of it, unless it begins so.
        while words:
            if may_be_own_name(name, " ".join(words)):
                return True
            words = words[1:] if is_way_of_paying(words[0]) else []
        return False

    return bool(name) and _with_the_user(raw_description, is_user) is not None


def self_person_matches(
    token: str, vpa: str | None, counterparty_key: str | None, desc: str, own_name: str | None,
) -> str | None:
    """person_token_matches for a person who is the user: "sure", or why it is only a guess,
    "name" or "number", or None. Self Transfers are left out of spending and income, so in a
    line with no payee key a name has to be who the money is with: the account holder is
    printed beside the other party on many a line. A match with a number in it, such as an
    account's, is looked for in the whole line, and is sure when the line names nobody but
    the user, by `own_name`."""
    if not person_token_matches(token, vpa, counterparty_key, desc):
        return None
    if counterparty_key or "@" in token or token.startswith(_EXACT):
        return "sure"
    if re.search(r"\d{3}", token):
        others = [words for words in line_parts(desc) if not is_own_name(own_name, " ".join(words))]
        return "number" if others else "sure"
    return _with_the_user(desc, lambda words: person_token_matches(token, None, None, " ".join(words)))


def _with_the_user(line: str | None, is_user: Callable[[list[str]], bool]) -> str | None:
    """Whether the user is the first party a line names, and no one else is named after: a
    name that follows another is only who received the money, and one that another follows
    is only who sent it. "sure" when the line says nothing else; "name" when a bank's
    written name or a single other word is there too, which may be the other party."""
    parts = printed_parts(line)
    parties = [words for words in parts if may_be_someone(words)]
    if not parties or not is_user(parties[0]):
        return None
    others = [words for words in parts if words not in parties or not is_user(words)]
    if any(words in parties and sum(not is_way_of_paying(word) for word in words) > 1 for words in others):
        return None
    return "name" if any(map(says_something, others)) else "sure"


def matched_transaction_ids(conn: sqlite3.Connection, *tokens: str) -> list[str]:
    """Transaction ids whose counterparty any of these match-tokens finds.

    Reuses the pipeline's matching predicate so the People page and the auto
    annotation agree on "this is a payment to/from this person".
    """
    tokens = tuple(token.strip().lower() for token in tokens if token)
    if not tokens:
        return []
    return [r["id"] for r in _any_matched(tokens, _prepared(conn.execute(
        "SELECT id, raw_description, counterparty_key, upi_meta FROM transactions").fetchall()))]


def ids_with_person(conn: sqlite3.Connection, person: str) -> list[str]:
    """Transaction ids with someone in People, by their id, or that a match typed out finds."""
    if get_person(conn, person) is None:
        return matched_transaction_ids(conn, person)
    rows = conn.execute("SELECT id, raw_description, counterparty_key, upi_meta FROM transactions").fetchall()
    return [r["id"] for r in rows_by_person(conn, rows, only=person)[person]]


def names_by_payee(conn: sqlite3.Connection, containing: str = "") -> dict[str, str]:
    """{exact match: the name in People} for every payee that is surely one person: the ones
    they were said to be, and the address or the whole printed name typed as their match.
    Part of a name finds someone else's payments too, so it names nobody. `containing`: only
    the people with this in their name."""
    names: dict[str, str] = {}
    for person, token in match_entries(conn):
        if fold(containing) in fold(person["name"]):
            names.setdefault(token if token.startswith(_EXACT) else _EXACT + token, person["name"])
    return names


def name_in_people(names: dict[str, str], txn: dict) -> str | None:
    """What People calls a transaction's payee, of names_by_payee. The address decides first."""
    if not names:
        return None
    exact = _exact_matches(txn_vpa(txn.get("upi_meta")), txn.get("counterparty_key"), txn.get("raw_description") or "")
    return next((names[token] for token in sorted(exact, key=lambda t: "@" not in t) if token in names), None)


def key_in_people(names: dict[str, str], counterparty_key: str) -> str | None:
    return names.get(_EXACT + counterparty_key.lower())


def ids_named_in_people(conn: sqlite3.Connection, containing: str) -> list[str]:
    """Transactions shown under a name in People that has this text in it."""
    names = names_by_payee(conn, containing)
    return matched_transaction_ids(conn, *names) if names else []


def clear_payee_names(conn: sqlite3.Connection, person_id: str) -> None:
    """Take off the names given to a person's payees elsewhere: the one just given to the
    person is newer, and is what those transactions are to be called."""
    conn.execute(
        "DELETE FROM payee_names WHERE ? || lower(counterparty_key) IN "
        "(SELECT j.value FROM people p, json_each(p.payees) j WHERE p.id = ?)", (_EXACT, person_id))


def rows_by_person(conn: sqlite3.Connection, rows: list[sqlite3.Row], only: str | None = None) -> dict[str, list[sqlite3.Row]]:
    """The transactions of each person: {person_id: their rows}. One whose
    exact payee is someone's is theirs alone. Typed matches may overlap: a transaction that
    two of them find counts for both here, though categorising takes the closer one.
    `only`: the id of the one person asked about."""
    prepared = _prepared(rows)
    owner: dict[str, str] = {}
    for person, token in match_entries(conn):
        if token.startswith(_EXACT):
            for row in _matched(token, prepared):
                owner.setdefault(row["id"], person["id"])
    return {
        p["id"]: [r for r in _any_matched(match_tokens(p), prepared) if owner.get(r["id"], p["id"]) == p["id"]]
        for p in list_people(conn) if only in (None, p["id"])
    }


def people_transaction_stats(conn: sqlite3.Connection) -> dict[str, dict]:
    """Per-person match count and net sent/received over all transactions.

    Returns {person_id: {matched, sent, received}}. `sent` is money that
    left the account to this person (debits), `received` is money that came from
    them (credits). They are context, not a balance: the balance is groups.person_balances.
    Someone with no transactions gets zeroes.
    """
    # One scan of transactions, matched against every token: a single DB round-trip.
    rows = conn.execute(
        """
        SELECT t.id, t.raw_description, t.counterparty_key, t.upi_meta,
               t.amount, t.debit_credit
        FROM transactions t
        """
    ).fetchall()
    stats: dict[str, dict] = {}
    for person_id, theirs in rows_by_person(conn, rows).items():
        acc = {"matched": 0, "sent": 0.0, "received": 0.0}
        for r in theirs:
            acc["matched"] += 1
            acc["sent" if r["debit_credit"] == "debit" else "received"] += r["amount"]
        acc["sent"] = round(acc["sent"], 2)
        acc["received"] = round(acc["received"], 2)
        stats[person_id] = acc
    return stats
