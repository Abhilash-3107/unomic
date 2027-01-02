"""A service that repeats the API key in what it answers must not get it into the log, a
stored job or an answer of the app."""
from __future__ import annotations

import logging
from unittest.mock import patch

import httpx
import pytest

from finance_copilot.api.routes.annotations import enqueue_annotation_job, get_annotation_job
from finance_copilot.config import settings
from finance_copilot.db.connection import get_connection, init_db
from finance_copilot.pipeline import llm

KEY = "sk-made-up-SECRET-0123456789"
TXN = {"id": "t1", "raw_description": "UNHEARD OF PLACE", "upi_meta": None, "amount": 100,
       "debit_credit": "debit", "txn_date": "2026-10-01"}


@pytest.fixture(autouse=True)
def service(monkeypatch):
    for name, value in {"llm_provider": "openai", "llm_base_url": "https://one.example/v1", "llm_model": "m",
                        "llm_api_key": KEY, "embedding_provider": "none", "llm_max_attempts": 1}.items():
        monkeypatch.setattr(settings, name, value)


def says(status, body):
    return lambda url, **_: httpx.Response(status, json=body, request=httpx.Request("POST", url))


@pytest.mark.parametrize("base", ["https://one.example/v1", "https://api.anthropic.com/v1"])
@pytest.mark.parametrize("status", [400, 401, 404, 429, 500])
# The key at the cut of a long message must not leave its first half behind either.
@pytest.mark.parametrize("before", ["Incorrect API key provided: ", "x" * 185])
def test_an_error_never_repeats_it(monkeypatch, caplog, base, status, before):
    monkeypatch.setattr(settings, "llm_base_url", base)
    caplog.set_level(logging.DEBUG)
    with patch("httpx.post", side_effect=says(status, {"error": {"message": f"{before}{KEY}"}})), \
            pytest.raises((llm.LLMUnavailableError, llm.LLMRequestRejected)) as refused:
        llm.annotate_transaction_llm(TXN, ["Shopping"])
    assert "[key]" in str(refused.value) or before.startswith("x")
    for text in (str(refused.value), caplog.text):
        assert KEY[:12] not in text


def test_nor_does_an_answer_that_is_none(caplog):
    caplog.set_level(logging.DEBUG)
    with patch("httpx.post", side_effect=says(200, {"error": f"bad key {KEY}"})):
        assert llm.annotate_transaction_llm(TXN, ["Shopping"], max_retries=0) is None
    assert "bad_shape" in caplog.text and KEY not in caplog.text


def test_nor_a_key_that_cannot_be_sent(monkeypatch, caplog):
    # The library that sends it names the whole header it refuses.
    monkeypatch.setattr(settings, "llm_api_key", f"{KEY}\n")
    caplog.set_level(logging.DEBUG)
    with patch("httpx.post", side_effect=httpx.LocalProtocolError(f"Illegal header value b'Bearer {KEY}\\n'")), \
            pytest.raises(llm.LLMUnavailableError) as refused:
        llm.annotate_transaction_llm(TXN, ["Shopping"])
    logging.getLogger("t").error("job failed", exc_info=refused.value)
    assert KEY not in str(refused.value) and KEY not in caplog.text


def test_a_job_it_stopped_does_not_keep_it(caplog):
    conn = get_connection()
    init_db(conn)
    conn.execute("INSERT INTO statements (id, bank_name, parser_version, statement_month) VALUES ('s1','t','1','2026-10')")
    conn.execute("INSERT INTO transactions (id, statement_id, txn_date, raw_description, amount, debit_credit) "
                 "VALUES ('t1', 's1', '2026-10-01', 'UNHEARD OF PLACE', 100, 'debit')")
    conn.commit()
    with patch("httpx.post", side_effect=says(401, {"error": f"Incorrect API key: {KEY}"})):
        job = enqueue_annotation_job(conn, "s1")["job_id"]
    found = get_annotation_job(job, conn)
    assert "401" in str(found) and KEY not in str(found)
    assert not any(KEY in str(tuple(r)) for r in conn.execute("SELECT * FROM annotation_jobs"))
    assert KEY not in caplog.text
    conn.close()
