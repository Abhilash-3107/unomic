"""A locked PDF is a question, and the password given for it is kept nowhere.

The PDFs are the invented fixture statements with a password put on them (locked_pdf.py),
so what opens them is the real reader and not a stand-in.
"""
from __future__ import annotations

import logging
import threading
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from locked_pdf import lock, locked_with_aes_256

from finance_copilot.api.upload_once import uploads
from finance_copilot.config import settings
from finance_copilot.db import connection as dbc

FIXTURES = Path(__file__).parent / "fixtures"
RIGHT = "MARKED-right-7193"
WRONG = "MARKED-wrong-4402"


def locked(name: str = "sample_statement.pdf", password: str = RIGHT) -> bytes:
    return lock((FIXTURES / name).read_bytes(), password)


@pytest.fixture
def client(monkeypatch):
    """The app on a ledger file of its own, as it runs for a person."""
    from finance_copilot.api.deps import get_db
    from finance_copilot.main import app

    # The sort an upload queues runs for real here, on the built-in rules alone.
    monkeypatch.setattr(settings, "llm_provider", "none")
    monkeypatch.setattr(settings, "embedding_provider", "none")
    dbc.get_migrated_db(settings.db_path).close()

    def own_ledger():
        conn = dbc.get_connection(settings.db_path)
        try:
            yield conn
        finally:
            conn.close()

    app.dependency_overrides[get_db] = own_ledger
    yield TestClient(app, raise_server_exceptions=False)
    app.dependency_overrides.pop(get_db, None)


def send(client, contents: bytes, **fields):
    return client.post(
        "/api/statements/upload", files={"file": ("oct.pdf", contents, "application/pdf")}, data=fields)


def statements(client) -> list:
    return client.get("/api/statements").json()


def test_a_locked_pdf_asks_for_its_password_and_stores_nothing(client):
    asked = send(client, locked())
    assert asked.status_code == 422
    assert asked.json() == {
        "detail": "This PDF is password-protected. Enter its password and upload again.",
        "needs": ["password"],
    }
    assert statements(client) == []
    assert client.get("/api/annotations/jobs").json() == []


def test_a_wrong_password_asks_again_and_says_so(client):
    asked = send(client, locked(), password=WRONG)
    assert asked.status_code == 422
    assert asked.json() == {
        "detail": "That password didn't unlock this PDF. Check it and try again.",
        "needs": ["password"],
    }


@pytest.mark.parametrize("password", ["\u20b9500", "\u092e\u0941\u0902\u092c\u0908"])
def test_a_password_the_pdf_cannot_even_spell_is_a_wrong_one(client, password):
    """The reader cannot try a letter outside the PDF's own alphabet. That is a typing
    mistake to put right, not a damaged file."""
    asked = send(client, locked(), password=password)
    assert asked.json()["needs"] == ["password"]
    assert "didn't unlock" in asked.json()["detail"]


def test_a_password_the_reader_refuses_to_try_is_not_called_wrong(client):
    """It may be the right one: the reader never tried it."""
    newest = locked_with_aes_256()
    assert "didn't unlock" in send(client, newest, password=WRONG).json()["detail"]
    asked = send(client, newest, password="sesame\U0001f600")
    assert asked.status_code == 422
    assert asked.json() == {
        "detail": "We couldn't try that password, because of a character in it. "
        "Save a copy of the PDF without a password and add that.",
        "needs": ["password"],
    }


def test_the_right_password_adds_the_statement(client):
    added = send(client, locked(), password=RIGHT)
    assert added.status_code == 200, added.text
    assert added.json()["transaction_count"] == 8
    assert added.json()["balance_check"]["balanced"]


def test_a_password_for_a_pdf_that_is_not_locked_changes_nothing(client):
    added = send(client, (FIXTURES / "sample_statement.pdf").read_bytes(), password=RIGHT)
    assert added.status_code == 200


def test_a_locked_pdf_already_added_needs_no_password(client):
    assert send(client, locked(), password=RIGHT).status_code == 200
    again = send(client, locked())
    assert again.status_code == 409
    assert "already added" in again.json()["detail"]


def test_the_password_is_kept_nowhere(client, caplog, monkeypatch):
    """Every way a password comes in, then a search of all there is to find it in."""
    from finance_copilot.parsers.generic import GenericStatementParser
    from finance_copilot.pipeline import intake

    caplog.set_level(logging.DEBUG)
    folder = Path(settings.db_path).parent
    said = []

    def traces(where: str):
        marks = [b"MARKED-", "MARKED-".encode("utf-16-le"), b"MARKED-".hex().encode()]
        return [f"{where}: {p.name}" for p in folder.rglob("*")
                if p.is_file() and any(m in p.read_bytes() for m in marks)]

    # The copy of the file made for reading it: what is on disk while the password is in use.
    while_reading = []
    read = intake.ingest_pdf

    def watched(path, password=None, conn=None):
        statement = read(path, password=password, conn=conn)
        while_reading.extend(traces("while reading"))
        assert Path(path).read_bytes().startswith(b"%PDF") and b"/Encrypt" in Path(path).read_bytes()
        return statement

    monkeypatch.setattr(intake, "ingest_pdf", watched)

    october = locked()
    said.append(send(client, october, password=WRONG, upload_id="u1"))
    # The browser sends a dropped request again by itself: both copies carry the password.
    copies = []
    both = [threading.Thread(target=lambda: copies.append(send(client, october, password=RIGHT, upload_id="u1")))
            for _ in range(2)]
    for copy in both:
        copy.start()
    for copy in both:
        copy.join()
    assert [c.status_code for c in copies] == [200, 200]
    assert len(statements(client)) == 1
    said += copies
    said.append(send(client, october, password=RIGHT))  # already added
    said.append(send(client, october, password=RIGHT, upload_id="x" * 101))  # a request refused as invalid
    said.append(client.post("/api/statements/upload", data={"password": RIGHT}))  # no file
    # The reader breaks with the password in its hands.
    with monkeypatch.context() as broken:
        def parse(self, path, password=None):
            raise RuntimeError("the reader broke")
        broken.setattr(GenericStatementParser, "parse", parse)
        broken.setattr(GenericStatementParser, "detect", lambda *a, **k: True)
        crashed = send(client, locked("sample_statement_other_bank.pdf"), password=RIGHT)
    assert crashed.status_code == 500
    said.append(crashed)
    assert [r.status_code for r in said] == [422, 200, 200, 409, 422, 422, 500]

    with dbc.get_connection(settings.db_path) as conn:
        conn.execute("PRAGMA wal_checkpoint(FULL)")
        assert conn.execute("SELECT COUNT(*) FROM annotation_jobs").fetchone()[0] == 1
        dump = "\n".join(conn.iterdump())
    assert "MARKED-" not in dump
    assert while_reading == []
    assert traces("afterwards") == []
    assert not list(folder.glob("*.pdf"))
    logged = caplog.text + "".join(str(r.__dict__) for r in caplog.records)
    assert "MARKED-" not in logged
    assert all("MARKED-" not in r.text for r in said)
    assert "MARKED-" not in repr([(k, vars(u)) for k, u in uploads._uploads.items()])
