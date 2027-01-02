"""Nothing is categorised until the person has chosen which AI to use, or none: not by a model,
not by a rule, and whichever route is called. What the person labels themselves is theirs."""
from __future__ import annotations

from datetime import date
from pathlib import Path
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from finance_copilot.config import settings
from finance_copilot.db.connection import get_connection
from finance_copilot.db.lifecycle import reconcile_database
from finance_copilot.db.queries.jobs import held_until_choice
from finance_copilot.main import app

PDF = Path(__file__).parent / "fixtures" / "sample_statement.pdf"
WRITES = {"POST", "PUT", "PATCH", "DELETE"}


@pytest.fixture
def client(monkeypatch):
    for name in ("LLM_PROVIDER", "EMBEDDING_PROVIDER"):
        monkeypatch.delenv(name, raising=False)
    with get_connection() as conn:
        reconcile_database(conn)
        fill(conn)
        conn.commit()
    return TestClient(app, base_url="http://127.0.0.1", headers={"Origin": "http://127.0.0.1"})


def fill(conn):
    """A statement nobody has chosen an AI for. One line each for a built-in rule, a remembered
    payee, a rule of the person's own, a person, a name nobody gave yet and a policy; and a best guess a rule would
    better. `done` is the one the person labelled."""
    conn.executemany("INSERT INTO accounts (id, bank_name) VALUES (?, 'kotak')", [("a1",), ("a2",)])
    conn.executemany("INSERT INTO statements (id, bank_name, parser_version, statement_month, account_id) "
                     "VALUES (?, 'kotak', '1', '2026-10', ?)", [("s1", "a1"), ("s2", "a2")])
    conn.executemany(
        "INSERT INTO transactions (id, statement_id, txn_date, raw_description, amount, debit_credit, counterparty_key,"
        " upi_meta) VALUES (?, ?, '2026-10-02', ?, ?, ?, ?, ?)",
        [("done", "s1", "UPI/CORNER BOOKS/1", 100, "debit", "corner books", None),
         ("atm", "s1", "ATM CASH WITHDRAWAL", 2000, "debit", None, None),
         ("shop", "s1", "UPI/CORNER BOOKS/123", 120, "debit", "corner books", None),
         ("other", "s1", "UPI/UNHEARD OF/456", 130, "debit", "unheard of", None),
         ("friend", "s1", "UPI/TARA EXAMPLE/78", 50, "debit", "tara example",
          '{"vpa": "tara.example@okaxis", "ref": "78", "note": null}'),
         ("namesake", "s1", "UPI/KIRAN SAMPLE/79", 60, "debit", "kiran sample", None),
         ("guess", "s1", "UPI/UNHEARD OF/457", 140, "debit", "unheard of", None),
         ("out", "s1", "SELF TRANSFER TO A2", 500, "debit", None, None),
         ("in", "s2", "SELF TRANSFER FROM A1", 500, "credit", None, None)])
    conn.executemany("INSERT INTO annotations (id, transaction_id, category, source, confidence) VALUES (?, ?, ?, ?, ?)",
                     [("n-done", "done", "Education", "manual", 1), ("n-guess", "guess", "Travel", "llm", 0.3)])
    conn.execute("INSERT INTO people (id, name, upi) VALUES ('p1', 'Tara Example', 'tara.example@okaxis')")
    conn.execute("INSERT INTO user_rules (id, pattern, category_id) SELECT 'r1', 'unheard', id FROM categories "
                 "WHERE name = 'Shopping' AND parent_id IS NULL")
    conn.execute("INSERT INTO review_policies (id, kind, max_amount, category_id, enabled) SELECT 'po1', "
                 "'small_personal_payment', 500, id, 0 FROM categories WHERE name = 'Shopping' AND parent_id IS NULL")
    conn.execute("INSERT INTO transaction_groups (id, name) VALUES ('g1', 'Trip')")
    conn.execute("INSERT INTO transaction_group_members (group_id, transaction_id) VALUES ('g1', 'done')")
    conn.execute("INSERT INTO annotation_jobs (id, statement_id) VALUES ('j1', 's1')")


def category_id(name, parent=None):
    with get_connection() as conn:
        return conn.execute("SELECT c.id FROM categories c LEFT JOIN categories p ON p.id = c.parent_id "
                            "WHERE c.name = ? AND p.name IS ?", (name, parent)).fetchone()[0]


def labels():
    with get_connection() as conn:
        return {r["transaction_id"]: (r["category"], r["source"], r["confidence"]) for r in conn.execute(
            "SELECT * FROM annotations WHERE transaction_id NOT LIKE 'demo%'")}


def backup(client):
    return {"files": {"file": ("b.db", client.get("/api/data/backup").content)}}


def point(client):
    from finance_copilot.db.restore_points import create_restore_point

    with get_connection() as conn:
        create_restore_point(conn, reason="by_hand", label="By hand")
    return client.get("/api/data/restore-points").json()[0]["id"]


def change(client):
    return client.put("/api/transactions/atm/note", json={"note": "x"}).json()["change_id"]


def orphan(client):
    with get_connection() as conn:
        conn.execute("UPDATE annotations SET subcategory = 'Gone' WHERE id = 'n-done'")
        conn.commit()
    return {"json": {"category_id": category_id("Education"), "name": "Gone",
                     "target_id": category_id("Online Courses", "Education")}}


def upload(client):
    return {"files": {"file": ("s.pdf", PDF.read_bytes())}}


def group_with(client):
    client.post("/api/groups/g1/members", json={"transaction_id": "atm"})
    return {}


MINE = {"category": "Education", "subcategory": None}
SEEN = {"transaction_id": "guess", "category": "Travel"}

# Every route that changes something: {route: (what to send, the answer, whose labels the person
# sets with it)}. What to send is for httpx, or a function of the client that makes it. A route
# that is not here fails test_every_route_is_covered: add it, and if it categorises, have it
# leave out db/queries/jobs.py's held_until_choice.
ROUTES = {
    "PATCH /api/accounts/{a1}": ({"json": {"name": "Mine"}}, 200),
    "POST /api/statements/upload": (upload, 200),
    "POST /api/statements/upload/preview": (
        {"files": {"file": ("s.csv", b"a,b\n1,2\n")}, "data": {"mapping": "{}"}}, 200),
    "PATCH /api/statements/{s1}": ({"json": {"account_id": "a2"}}, 200),
    "DELETE /api/statements/{s2}": ({}, 200),
    "DELETE /api/statements/{s2}/data": ({}, 200),
    "PUT /api/transactions/{shop}/name": ({"json": {"name": "Corner"}}, 200),
    "PUT /api/transactions/{shop}/note": ({"json": {"note": "x"}}, 200),
    "PUT /api/transactions/{shop}/payee-name": ({"json": {"name": "Corner"}}, 200),
    "POST /api/annotations/auto-annotate": ({"json": {"statement_id": "s1"}}, 409),
    "POST /api/annotations/auto-annotate/jobs": ({"json": {"statement_id": "s1"}}, 409),
    "POST /api/annotations": (
        {"json": {"transaction_id": "shop", "category": "Education", "confidence": 1, "source": "manual"}}, 201, "shop"),
    "PATCH /api/annotations/{n-guess}": ({"json": {"category": "Shopping"}}, 200, "guess"),
    "POST /api/annotations/{n-guess}/confirm": ({"json": {"category": "Travel"}}, 200, "guess"),
    "POST /api/annotations/bulk-label": ({"json": {"transaction_ids": ["shop"], "label": MINE}}, 200, "shop"),
    "POST /api/annotations/confirm-guesses": ({"json": {"items": [SEEN]}}, 200, "guess"),
    "POST /api/annotations/bulk-category": ({"json": {"transaction_ids": ["atm"], **MINE}}, 200, "atm"),
    "POST /api/annotations/{n-done}/apply-to-similar": ({"json": {"transaction_ids": ["guess"]}}, 200, "guess"),
    "DELETE /api/annotations/learned-rules/{corner books}": ({"params": {"direction": "debit"}}, 200),
    "POST /api/annotations/review-queue/rescore": ({}, 200),
    "POST /api/annotations/review-queue/unsnooze": ({}, 200),
    "POST /api/annotations/review-queue/skip": ({"json": {"transaction_id": "atm"}}, 200),
    "PUT /api/assistant/mode": ({"json": {"mode": "read"}}, 200),
    "POST /api/assistant/token": ({}, 409),
    "POST /api/transfers/pair": ({"json": {"transaction_id": "out", "with_transaction_id": "in"}}, 200, "out", "in"),
    "POST /api/transfers/unpair": ({"json": {"transaction_id": "out"}}, 409),
    "POST /api/groups": ({"json": {"name": "Other trip"}}, 201),
    "PATCH /api/groups/{g1}": ({"json": {"name": "Other"}}, 200),
    "DELETE /api/groups/{g1}": ({}, 200),
    "POST /api/groups/{g1}/members": ({"json": {"transaction_id": "atm"}}, 201),
    "PATCH /api/groups/{g1}/members/{done}": ({"json": {"people": ["p1"]}}, 200),
    "DELETE /api/groups/{g1}/members/{done}": ({}, 200),
    "POST /api/people": ({"json": {"name": "Kiran", "upi": "kiran sample", "relationship": "Friend"}}, 201),
    "POST /api/people/who": ({"json": {"transaction_ids": ["namesake"], "name": "Kiran", "relationship": "Friend"}}, 200),
    "PATCH /api/people/{p1}": ({"json": {"relationship": "Friend"}}, 200),
    "DELETE /api/people/{p1}": ({}, 200),
    "POST /api/rules/preview": ({"json": {"pattern": "books", "category": "Shopping"}}, 200),
    "POST /api/rules": ({"json": {"pattern": "books", "category": "Shopping"}}, 201),
    "PATCH /api/rules/{r1}": ({"json": {"category": "Travel"}}, 200),
    "DELETE /api/rules/{r1}": ({}, 200),
    "POST /api/rules/{r1}/apply": ({}, 409),
    "POST /api/policies/preview": ({"json": {"max_amount": 500, "category": "Shopping"}}, 200),
    "POST /api/policies": ({"json": {"max_amount": 400, "category": "Shopping"}}, 201),
    "PATCH /api/policies/{po1}": ({"json": {"enabled": True}}, 200),
    "DELETE /api/policies/{po1}": ({}, 200),
    "POST /api/embeddings/generate": ({"json": {}}, 409),
    "POST /api/embeddings/reembed": ({}, 409),
    "POST /api/categories": ({"json": {"name": "Hobbies"}}, 201),
    "POST /api/categories/subcategories": (
        lambda _: {"json": {"parent_id": category_id("Shopping"), "name": "Books"}}, 201),
    "PATCH /api/categories/subcategories/{Online Courses}": ({"json": {"name": "Courses online"}}, 200),
    "POST /api/categories/subcategories/{Online Courses}/merge": (
        lambda _: {"json": {"target_id": category_id("Tuition & Fees", "Education")}}, 200),
    "POST /api/categories/tidy-up/dismiss": ({"json": {"keep_id": "x", "merge_id": "y"}}, 404),
    "POST /api/categories/tidy-up/orphans": (orphan, 200),
    "POST /api/changes/{change}/undo": ({}, 200),
    "POST /api/changes/{change}/decide": ({"json": {"approve": True}}, 409),
    "POST /api/chat/check": ({}, 409),
    "DELETE /api/chat/check": ({}, 200),
    "PUT /api/chat/settings": ({"json": {"save": False}}, 200),
    "POST /api/chat/conversations": ({"json": {"mode": "ask"}}, 200),
    "DELETE /api/chat/conversations": ({}, 200),
    "PATCH /api/chat/conversations/{none}": ({"json": {"mode": "ask"}}, 404),
    "DELETE /api/chat/conversations/{none}": ({}, 404),
    "POST /api/chat/conversations/{none}/messages": ({"json": {"text": "Hello"}}, 404),
    "PUT /api/config": ({"json": {"confidence_threshold": 0.2}}, 200),
    "PUT /api/config/you": ({"json": {"name": "Una", "bank_name": "Kiran Sample"}}, 200),
    "PUT /api/config/llm": ({"json": {"ollama_model": "another"}}, 200),  # not the choice itself
    "POST /api/config/llm/test": ({"json": {"llm_provider": "none"}}, 200),
    "DELETE /api/assistant/permissions": ({}, 200),
    "DELETE /api/assistant/permissions/{none}": ({}, 404),
    "POST /api/months/{2026-10}/close": ({}, 409),
    "POST /api/months/{2026-10}/reopen": ({}, 409),
    "POST /api/data/restore": (backup, 200),
    "POST /api/data/restore-points/{point}/restore": ({}, 200),
    "POST /api/data/demo": ({}, 409),  # there are statements already
    "DELETE /api/data/demo": ({}, 200),
    "POST /api/data/delete-all": ({}, 200),
    "POST /api/local-llm/download": ({"json": {}}, 409),
    "POST /api/local-llm/download/cancel": ({}, 200),
    "DELETE /api/local-llm/model": ({}, 200),
}


def shape(path):
    return "/".join("{}" if part.startswith("{") else part for part in path.split("/"))


def test_every_route_is_covered():
    there = {f"{method.upper()} {shape(path)}" for path, methods in app.openapi()["paths"].items()
             for method in methods if path.startswith("/api/") and method.upper() in WRITES}
    assert there == {shape(route) for route in ROUTES}


@pytest.mark.parametrize("route", ROUTES)
def test_nothing_is_categorised(client, route):
    sends, status, *theirs = ROUTES[route]
    method, path = route.split(" ", 1)
    for stand_in, find in (("{change}", change), ("{point}", point),
                           ("{Online Courses}", lambda _: category_id("Online Courses", "Education"))):
        if stand_in in path:
            path = path.replace(stand_in, find(client))
    path = path.replace("{", "").replace("}", "")
    if callable(sends):
        sends = sends(client)
    before = labels()
    with patch("httpx.HTTPTransport.handle_request") as sent, \
            patch("finance_copilot.local_llm.preflight", return_value={"ok": False, "problems": ["No room."]}):
        answer = client.request(method, path, **sends)
    assert answer.status_code == status, answer.text
    sent.assert_not_called()  # no request left the app, to a model or anywhere else
    after = labels()
    for transaction in set(before) | set(after):
        if transaction not in theirs and transaction in after:
            assert after[transaction] == before.get(transaction), transaction
    assert set(theirs) <= set(after)
    with get_connection() as conn:
        assert conn.execute("SELECT 1 FROM app_settings WHERE key = 'llm_provider'").fetchone() is None
        assert {r[0] for r in conn.execute("SELECT status FROM annotation_jobs WHERE kind = 'annotate'")} <= {"queued"}
    assert settings.llm_provider == "none"


def test_the_sample_data_does_not_wait(client):
    from finance_copilot.demo_seed import seed

    with get_connection() as conn:
        conn.executescript("DELETE FROM annotation_jobs; DELETE FROM annotations; DELETE FROM transaction_group_members;"
                           "DELETE FROM transactions; DELETE FROM statements; DELETE FROM accounts;")
        seed(conn, date(2026, 12, 20))
        conn.commit()
        sample = conn.execute("SELECT id FROM transactions LIMIT 1").fetchone()[0]
        assert held_until_choice(conn, [sample]) == set()
