"""An answer given on a screen is for what that screen showed (POST /annotations/bulk-label with
`seen`): the person's own answer given elsewhere since is not replaced, a changed guess is. And
what is said after an answer: the payee's other transactions in another category."""
from __future__ import annotations

from unittest.mock import patch

import pytest
from test_confirm_guesses import client, conn  # noqa: F401
from test_review_undo import _pay, _state


def answer(client, seen, category="Shopping"):  # noqa: F811
    return client.post("/api/annotations/bulk-label", json={
        "transaction_ids": [s["transaction_id"] for s in seen], "label": {"category": category}, "seen": seen})


@pytest.fixture
def seen(client, conn):  # noqa: F811
    _pay(conn, "t0", "CHAI WALA", "Food & Dining", day=1)
    _pay(conn, "t1", "CHAI WALA", "Food & Dining", day=2)
    conn.commit()
    keys = ("transaction_id", "category", "subcategory", "source")
    return [{k: dict(r)[k] for k in keys} for r in conn.execute("SELECT * FROM annotations ORDER BY transaction_id")]


@pytest.mark.parametrize("sql", [
    "UPDATE annotations SET source = 'manual', category = 'Health' WHERE transaction_id = 't1'",
    "UPDATE annotations SET source = 'manual' WHERE transaction_id = 't1'",  # the same guess, confirmed
    "UPDATE annotations SET source = 'pair', category = 'Self Transfers' WHERE transaction_id = 't1'",
])
def test_an_answer_given_elsewhere_is_not_replaced(client, conn, seen, sql):  # noqa: F811
    conn.execute(sql)
    conn.commit()
    before = _state(conn)
    resp = answer(client, seen)
    assert (resp.status_code, resp.json()["code"]) == (409, "answered_elsewhere")
    assert _state(conn) == before


@pytest.mark.parametrize("sql", [
    "UPDATE annotations SET category = 'Health' WHERE transaction_id = 't1'",
    "UPDATE annotations SET source = 'manual', category = 'Uncategorized' WHERE transaction_id = 't1'",
    "DELETE FROM annotations WHERE transaction_id = 't1'",
    "SELECT 1",
])
def test_a_guess_that_changed_or_went_is_answered(client, conn, seen, sql):  # noqa: F811
    conn.execute(sql)
    conn.commit()
    assert answer(client, seen).json()["updated"] == 2
    # What the person sees is their own answer now, and they may give another.
    again = [{**s, "category": "Shopping", "source": "manual"} for s in seen]
    assert answer(client, again, "Health").status_code == 200


def test_the_payees_others_are_found_without_comparing_text(client, conn):  # noqa: F811
    _pay(conn, "t0", "CHAI WALA", "Food & Dining", day=1)
    _pay(conn, "t1", "CHAI WALA", "Food & Dining", day=2)
    _pay(conn, "t2", "CHAI WALA", "Health", day=3, source="manual")
    _pay(conn, "t3", "CHAI WALA", "Food & Dining", day=4)
    conn.execute("UPDATE transactions SET debit_credit = 'credit' WHERE id = 't3'")
    conn.commit()
    donor = conn.execute("SELECT id FROM annotations WHERE transaction_id = 't0'").fetchone()[0]
    with patch("finance_copilot.api.routes.annotations.get_embedding_single", side_effect=AssertionError("asked")):
        found = client.get(f"/api/annotations/{donor}/similar?same_payee=true").json()
    assert [f["transaction_id"] for f in found] == ["t1"]
