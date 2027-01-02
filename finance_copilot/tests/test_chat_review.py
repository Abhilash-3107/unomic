"""What the review of the chat routes asked for: restores, a locked ledger, a model that
moved, asking again, and what stays on this computer."""
from __future__ import annotations

import json
import logging
import threading
import time
from pathlib import Path

import agent_helpers
import pytest
from chat_helpers import agree, ndjson
from test_chat_routes import (  # noqa: F401
    MARCH,
    SLOW,
    _until,
    answer,
    ask,
    client,
    events,
    hosted,
    model,
    new,
    passed,
    saved,
    tool_call,
)

from finance_copilot.chat import check, store, turn
from finance_copilot.chat.cancel import current
from finance_copilot.chat.suite import RunResult
from finance_copilot.config import settings
from finance_copilot.db.connection import get_connection
from finance_copilot.pipeline.llm import LLMTimeout

# ruff: noqa: F811


def post(client, conversation, body):
    return client.post(f"/api/chat/conversations/{conversation}/messages", json=body)


def test_hiding_and_saving_stay_with_this_computer(hosted, client):
    client.put("/api/chat/settings", json={"hide_amounts": False, "save": False, "only_answers": False})
    backup = client.get("/api/data/backup").content
    assert b"chat_hide_amounts" not in backup and b"chat_save" not in backup and b"chat_only_answers" not in backup
    client.put("/api/chat/settings", json={"hide_amounts": True, "save": True, "only_answers": True})
    assert client.post("/api/data/restore", files={"file": ("b.db", backup)}).status_code == 200
    assert dict(saved("SELECT key, value FROM app_settings WHERE key LIKE 'chat%'")) == {
        "chat_consent": '["ollama.com"]', "chat_hide_amounts": "true", "chat_only_answers": "true",
        "chat_save": "true"}


def test_a_question_is_asked_again_in_place_of_a_failed_answer(model, client):
    passed()
    conversation = new(client)
    model.responses += [answer("First."), {"status": 401, "body": {}}]
    ask(client, conversation, "one")
    ask(client, conversation, "two")
    model.responses.append(answer("Second."))
    told = events(post(client, conversation, {"retry": True}).text)
    assert told[-1][0] == "done"
    messages = client.get(f"/api/chat/conversations/{conversation}").json()["messages"]
    assert [(m["role"], m["text"]) for m in messages] == [
        ("user", "one"), ("assistant", "First."), ("user", "two"), ("assistant", "Second.")]
    assert [m["content"] for m in model.requests[-1][1]["messages"][1:]] == ["one", "First.", "two"]
    model.responses.append(answer("Third."))
    assert events(post(client, conversation, {"retry": True}).text)[-1][0] == "done"


def test_one_of_text_and_retry(model, client):
    passed()
    conversation = new(client)
    for body in ({}, {"text": "a", "retry": True}, {"retry": False}):
        assert post(client, conversation, body).status_code == 422, body
    assert post(client, conversation, {"retry": True}).status_code == 409


def test_after_a_provider_error_no_two_questions_in_a_row_are_sent(model, client):
    passed()
    conversation = new(client)
    model.responses += [{"status": 401, "body": {}}, answer("ok")]
    ask(client, conversation, "one")
    ask(client, conversation, "two")
    assert [m["role"] for m in model.requests[-1][1]["messages"]] == ["system", "user"]


def test_a_question_right_after_a_stop_waits_for_the_stopped_turn(model, client):
    passed()
    conversation = new(client)
    model.responses += [SLOW, answer("Here.")]
    conn = get_connection()
    from finance_copilot.chat.providers import current_provider

    first = turn.begin(conn, conversation, "slow one", current_provider(), save=True, hide=False)
    _until(lambda: model.requests)
    threading.Timer(0.1, first.cancel.set).start()
    second = post(client, conversation, {"text": "next"})
    assert second.status_code == 200 and events(second.text)[-1][0] == "done"
    conn.close()
    (row,) = saved("SELECT stopped FROM chat_messages WHERE stopped IS NOT NULL")
    assert row[0] == "This answer was stopped before it was finished."


def test_a_ledger_locked_for_a_while_loses_no_answer(model, client):
    passed()
    conversation = new(client)
    model.responses.append({"delay": 0.5, **answer("a long wait")})
    told: list = []
    thread = threading.Thread(target=lambda: told.extend(ask(client, conversation)))
    thread.start()
    _until(lambda: model.requests)
    other = get_connection()
    other.execute("BEGIN IMMEDIATE")
    time.sleep(6)
    other.rollback()
    other.close()
    thread.join(15)
    assert told[-1][0] == "done" and saved("SELECT text FROM chat_messages WHERE role = 'assistant'") == [
        ("a long wait",)]


def test_a_question_while_the_ledger_is_locked_is_refused(model, client):
    passed()
    conversation = new(client)
    other = get_connection()
    other.execute("BEGIN IMMEDIATE")
    try:
        refused = post(client, conversation, {"text": "hi"})
    finally:
        other.rollback()
        other.close()
    assert refused.status_code == 409 and refused.json()["detail"]
    assert model.requests == [] and not turn._running


def test_the_providers_error_text_is_not_logged(model, client, caplog):
    passed()
    conversation = new(client)
    model.responses.append({"status": 400, "body": {"error": {"message": "bad: 'Meera hospital bill'"}}})
    with caplog.at_level(logging.DEBUG, logger="finance_copilot"):
        ask(client, conversation)
    assert "Meera" not in caplog.text and "400" in caplog.text


ELSEWHERE = {"body": {"capabilities": ["tools"], "remote_host": "https://ollama.com"}}


@pytest.mark.parametrize("checked", [False, True])
def test_a_local_name_that_runs_elsewhere_is_agreed_to_before_it_is_asked(model, client, monkeypatch, checked):
    """Nothing says so until Ollama is asked, and no check has to have run."""
    for key, value in (("llm_provider", "ollama"), ("ollama_url", model.url), ("ollama_model", "mine")):
        monkeypatch.setattr(settings, key, value)
    if checked:
        passed()  # as it was while it ran here
    before = client.get("/api/chat/status").json()
    assert (before["hosted"], before["consent_needed"]) == (False, False)
    conversation = new(client)
    model.responses += [ELSEWHERE] * 2
    for _ in range(2):
        refused = post(client, conversation, {"text": "SECRET"})
        assert (refused.status_code, refused.json()["detail"]) == (
            409, "Agree to send your questions to ollama.com first.")
    status = client.get("/api/chat/status").json()
    assert (status["hosted"], status["host"], status["consent_needed"], status["hide_amounts"]) == (
        True, "ollama.com", True, True)
    # A result from when it ran here is not about what answers now.
    assert (status["state"], status["check"]) == ("not_checked", None)
    assert status["reason"] == (
        "This model is now cloud hosted, so its earlier check no longer counts." if checked else None)
    assert {path for path, _, _ in model.requests} == {"/api/show"}
    assert "SECRET" not in json.dumps([r[1] for r in model.requests])

    agree(client)
    model.responses += [ELSEWHERE, {"lines": ndjson({"message": {"content": "Hi."}, "done": True})}]
    assert post(client, conversation, {"text": "Agreed to"}).status_code == 200
    assert "Agreed to" in json.dumps(model.requests[-1][1])

    # Checked there, then moved back under the same name: that result does not count here.
    passed(hosted_model=True)
    model.responses += [{"body": {"capabilities": ["tools"]}}, {"lines": ndjson({"message": {"content": "Hi."}, "done": True})}]
    assert post(client, conversation, {"text": "And now?"}).status_code == 200
    status = client.get("/api/chat/status").json()
    assert (status["hosted"], status["check"]) == (False, None)
    assert status["reason"] == "This model now runs on this computer, so its earlier check no longer counts."


def test_an_ollama_that_does_not_answer_is_not_taken_to_run_elsewhere(model, client, monkeypatch):
    for key, value in (("llm_provider", "ollama"), ("ollama_url", model.url), ("ollama_model", "mine")):
        monkeypatch.setattr(settings, key, value)
    passed()
    before = client.get("/api/chat/status").json()
    refused = post(client, new(client), {"text": "SECRET"})  # the server has no answer for it
    assert (refused.status_code, refused.json()["detail"]) == (409, "The model could not be reached.")
    assert client.get("/api/chat/status").json() == before and before["check"]["right"] == 24
    assert "SECRET" not in json.dumps([r[1] for r in model.requests])


def _with_ollama(model, monkeypatch):
    for key, value in (("llm_provider", "ollama"), ("ollama_url", model.url), ("ollama_model", "mine")):
        monkeypatch.setattr(settings, key, value)


HERE = {"body": {"capabilities": ["tools"]}}


@pytest.mark.parametrize("how", ["saved", "looked"])
def test_a_model_that_moved_back_here_is_not_called_cloud_hosted_until_a_restart(model, client, monkeypatch, how):
    _with_ollama(model, monkeypatch)
    model.responses.append(ELSEWHERE)
    assert post(client, new(client), {"text": "SECRET"}).status_code == 409
    assert client.get("/api/chat/status").json()["hosted"]
    if how == "saved":
        assert client.put("/api/config/llm", json={"ollama_model": "mine"}).status_code == 200
        status = client.get("/api/chat/status").json()
    else:
        asked = len(model.requests)
        assert client.get("/api/chat/status").json()["hosted"] and len(model.requests) == asked
        # An Ollama that does not say changes nothing.
        assert client.get("/api/chat/status?look=true").json()["hosted"]
        model.responses.append(HERE)
        status = client.get("/api/chat/status?look=true").json()
    assert (status["hosted"], status["consent_needed"]) == (False, False)


def test_an_ollama_slow_to_say_where_it_runs_ends_the_check_and_keeps_the_result(model, client, monkeypatch):
    _with_ollama(model, monkeypatch)
    passed()
    monkeypatch.setattr(check, "run_suite", lambda *a, **k: pytest.fail("asked a model nobody can place"))
    status = _checked(client)  # the server has no answer to /api/show
    assert (status["reason"], status["hosted"]) == ("The model could not be reached.", False)
    assert (status["state"], status["check"]["right"]) == ("ready", 24)


CHANGES = {
    "no model": {"llm_provider": "none"},
    "another address": {"llm_base_url": "http://127.0.0.1:9/v1"},
    "another model there": {"llm_model": "m-here"},
}


@pytest.mark.parametrize("how", [*CHANGES, "asked for"])
def test_changing_the_model_stops_the_answer_under_way(hosted, client, how):
    conversation = new(client)
    hosted.responses.append(SLOW)
    told: list = []
    thread = threading.Thread(target=lambda: told.extend(ask(client, conversation)))
    thread.start()
    _until(lambda: turn._running and hosted.requests)
    if how == "asked for":  # by an assistant, and approved
        conn = get_connection()
        try:
            agent_helpers.approve(conn, agent_helpers.ask(conn, "set_model", {"llm_provider": "none"}))
        finally:
            conn.close()
    else:
        assert client.put("/api/config/llm", json=CHANGES[how]).status_code == 200
    thread.join(5)
    assert not thread.is_alive() and hosted.broken.wait(5), "the model call was not closed"
    assert told[-1][0] == "done"
    assert told[-1][1]["message"]["stopped"] == "The model was changed, so this answer was stopped."


@pytest.mark.parametrize("what", ["text", "retry"])
def test_a_model_changed_while_its_server_is_asked_about_it_gets_no_question(model, client, monkeypatch, what):
    """Ollama is asked where the model runs, which takes a while, and no turn is there to stop yet."""
    _with_ollama(model, monkeypatch)
    conversation = new(client)
    hello = {"lines": ndjson({"message": {"content": "Hi."}, "done": True})}
    if what == "retry":
        model.responses += [HERE, hello]
        assert post(client, conversation, {"text": "first"}).status_code == 200
    before = saved("SELECT id, text FROM chat_messages")
    asked = len(model.requests)
    model.responses += [{"delay": 1, **HERE}, hello]
    answers: list = []
    body = {"text": "SECRET"} if what == "text" else {"retry": True}
    thread = threading.Thread(target=lambda: answers.append(post(client, conversation, body)))
    thread.start()
    _until(lambda: len(model.requests) > asked)
    assert client.put("/api/config/llm", json={"ollama_model": "another"}).status_code == 200
    thread.join(10)
    assert (answers[0].status_code, answers[0].json()["detail"]) == (
        409, "The model was just changed, so this was not sent. Send it again.")
    assert saved("SELECT id, text FROM chat_messages") == before and not turn._running
    assert [path for path, _, _ in model.requests[asked:]] == ["/api/show"]


def test_saving_the_same_model_again_stops_nothing(model, client):
    conversation = new(client)
    model.responses.append({"lines": SLOW["lines"][:20] + answer("")["lines"], "gap": 0.05})
    told: list = []
    thread = threading.Thread(target=lambda: told.extend(ask(client, conversation)))
    thread.start()
    _until(lambda: turn._running and model.requests)
    assert client.put("/api/config/llm", json={"llm_base_url": settings.llm_base_url}).status_code == 200
    thread.join(10)
    assert told[-1][0] == "done" and told[-1][1]["message"]["stopped"] is None


def test_a_check_of_a_model_no_longer_connected_is_not_this_ones(model, client, monkeypatch):
    other = check.Connected("openai", "https://api.example.com/v1", "other", True)
    job = check._Job(other, check.Cancel())
    monkeypatch.setattr(check, "_job", job)
    status = client.get("/api/chat/status").json()
    assert (status["state"], status["progress"]) == ("not_checked", None)
    # Checking this one leaves that one.
    monkeypatch.setattr(check, "current_provider", lambda: Slow("openai", False))
    assert client.post("/api/chat/check").status_code == 202
    assert job.cancel.event.is_set()
    _until(lambda: client.get("/api/chat/status").json()["state"] != "checking", 30)


def test_consent_is_compared_with_the_host_the_question_goes_to(hosted, client, monkeypatch):
    """The address changes between the status being read and the provider being made."""
    from finance_copilot.api.routes import chat
    from finance_copilot.chat.providers.openai import OpenAIProvider

    class Elsewhere(OpenAIProvider):
        def __init__(self):
            super().__init__()
            self._url = "https://other.example.com/v1"

    monkeypatch.setattr(chat, "current_provider", Elsewhere)
    refused = post(client, new(client), {"text": "SECRET"})
    assert refused.status_code == 409 and "other.example.com" in refused.json()["detail"]
    assert hosted.requests == []


def test_saving_turned_off_during_an_answer_keeps_it_off_disk(model, client):
    passed()
    conversation = new(client)
    model.responses.append({"delay": 0.8, **answer("late SECRET")})
    thread = threading.Thread(target=lambda: ask(client, conversation))
    thread.start()
    _until(lambda: model.requests)
    client.put("/api/chat/settings", json={"save": False})
    thread.join(10)
    assert saved("SELECT role FROM chat_messages") == [("user",)]
    assert len(client.get(f"/api/chat/conversations/{conversation}").json()["messages"]) == 2


@pytest.mark.parametrize("which", ["one", "all"])
def test_a_deleted_conversation_leaves_no_words_in_the_files(model, client, which):
    passed()
    conversation = new(client)
    model.responses.append(answer("ANSWERWORDS"))
    ask(client, conversation, "QUESTIONWORDS")
    client.delete("/api/chat/conversations" + (f"/{conversation}" if which == "one" else ""))
    folder = Path(settings.db_path).parent
    for path in folder.rglob("*"):
        if path.is_file():
            content = path.read_bytes()
            assert b"QUESTIONWORDS" not in content and b"ANSWERWORDS" not in content, path.name


def test_a_bare_figure_after_a_word_for_money_is_marked_when_no_result_holds_it(model, client):
    passed()
    model.responses.append(answer("You spent 9999 on food. Total: 9999. That is 3 of 14."))
    message = ask(client, new(client))[-1][1]["message"]
    assert [(f["end"] - f["start"], f["found"]) for f in message["figures"]] == [(4, False), (4, False)]


@pytest.mark.parametrize("category, note", [("Food & Dining", "before refunds"), (None, None)])
def test_a_total_that_has_refunds_among_it_says_so(model, client, category, note):
    passed()
    wanted = {"filter": {"period": {"month": "2026-03"}, **({"categories": [category]} if category else
                                                            {"direction": "out"})}}
    model.responses += [tool_call("search_payments", wanted), answer("ok")]
    (block,) = ask(client, new(client))[-1][1]["message"]["blocks"]
    assert block["total_note"] == note


class Slow:
    """A model that never answers in time."""

    model, context_tokens = "m", None

    def __init__(self, provider, hosted):
        self.provider, self.hosted = provider, hosted

    def complete(self, messages, tools, *, deadline):
        raise LLMTimeout("no answer within the time limit")
        yield


def _checked(client):
    client.post("/api/chat/check")
    _until(lambda: client.get("/api/chat/status").json()["state"] != "checking", 30)
    return client.get("/api/chat/status").json()


def test_a_hosted_model_that_is_too_slow_keeps_its_earlier_result(model, client, monkeypatch):
    passed()
    monkeypatch.setattr(check, "current_provider", lambda: Slow("openai", True))
    status = _checked(client)
    assert status["state"] == "ready" and status["check"]["right"] == 24
    assert status["reason"].startswith("The check could not finish: ")


def test_a_model_here_that_is_too_slow_fails_and_is_told_so(model, client, monkeypatch):
    monkeypatch.setattr(check, "current_provider", lambda: Slow("openai", False))
    status = _checked(client)
    assert status["state"] == "not_passed" and "too slow" in status["check"]["missed"][0]["why"]


def test_a_question_during_the_check_of_the_same_model_is_not_held_against_it(model, client, monkeypatch):
    """One server, two things asked of it: how long the check waited says nothing."""
    passed()
    slow = Slow("openai", False)
    slow._url = settings.llm_base_url
    monkeypatch.setattr(check, "current_provider", lambda: slow)
    answering = turn.Turn("a", "q", slow, False)
    turn._claim(answering)
    try:
        status = _checked(client)
    finally:
        turn._release(answering)
    assert status["state"] == "ready" and status["check"]["right"] == 24
    assert status["reason"] == "The check could not finish: a question was being answered at the same time"


def test_what_was_asked_of_a_server_since():
    class At:
        provider, _url = "ollama", "http://127.0.0.1:1"

    class Other(At):
        _url = "http://127.0.0.1:2"

    began = time.monotonic()
    one = turn.Turn("a", "q", At(), False)
    turn._claim(one)
    assert turn.asked_since(At(), began) and not turn.asked_since(Other(), began)
    turn._release(one)
    assert turn.asked_since(At(), began) and not turn.asked_since(At(), time.monotonic() + 1)


def test_the_built_in_model_is_not_checked_while_it_answers_nor_the_reverse(model, client, monkeypatch):
    class Local:
        provider = "local"

    here = check.Connected("local", "", "q", False)
    monkeypatch.setattr(check, "connected", lambda: here)
    monkeypatch.setattr(check, "current_provider", lambda: Slow("local", False))
    answering = turn.Turn("a", "q", Local(), False)
    turn._claim(answering)
    try:
        refused = client.post("/api/chat/check")
        assert refused.status_code == 409 and "answering" in refused.json()["detail"]
    finally:
        turn._release(answering)
    conversation = new(client)
    monkeypatch.setattr(check, "_job", check._Job(here, check.Cancel()))
    busy = "The built-in model is being checked. Try again when it finishes."
    status = client.get("/api/chat/status").json()
    assert (status["state"], status["can_answer"], status["reason"]) == ("checking", False, busy)
    refused = post(client, conversation, {"text": "hi"})
    assert (refused.status_code, refused.json()["detail"]) == (409, busy)
    with pytest.raises(turn.Busy, match="checked"):
        turn._claim(turn.Turn("b", "q", Local(), False))


def test_quitting_stops_a_check_and_the_turns(model, client, monkeypatch):
    seen: list = []

    def run_suite(provider, on_progress, **options):
        seen.append(options["stop"])
        options["stop"].event.wait(30)
        return check.SuiteResult(4, "openai", "m", False, False, "scored", 60, 180,
                                 [RunResult(1, "t", 1, "q", error="not asked, stopped")])

    from fastapi.testclient import TestClient

    from finance_copilot.main import app

    monkeypatch.setattr(check, "current_provider", lambda: Slow("openai", False))
    monkeypatch.setattr(check, "run_suite", run_suite)
    with TestClient(app, base_url="http://localhost:8000") as running:
        assert running.post("/api/chat/check", headers={"Origin": "http://localhost:8000"}).status_code == 202
        _until(lambda: seen)
        assert current() is None
    assert seen[0].event.is_set()


@pytest.mark.parametrize("which", ["one", "all"])
def test_deleting_while_the_ledger_is_locked_is_refused_and_deletes_nothing(model, client, which):
    passed()
    saved_one = new(client)
    client.put("/api/chat/settings", json={"save": False})
    in_memory = new(client)
    client.put("/api/chat/settings", json={"save": True})
    path = "/api/chat/conversations" + (f"/{saved_one}" if which == "one" else "")
    other = get_connection()
    other.execute("BEGIN IMMEDIATE")
    try:
        refused = client.delete(path)
    finally:
        other.rollback()
        other.close()
    assert refused.status_code == 409
    assert {c["id"] for c in client.get("/api/chat/conversations").json()} == {saved_one, in_memory}


def test_a_conversation_deleted_while_it_is_copied_to_memory_stays_gone(model, client, monkeypatch):
    """Saving turned off during an answer, then the conversation deleted."""
    passed()
    conversation = new(client)
    real = store.get
    conn = get_connection()

    def get(connection, conversation_id):
        found = real(connection, conversation_id)
        monkeypatch.setattr(store, "get", real)
        deleting = threading.Thread(target=lambda: store.delete(get_connection(), conversation_id))
        deleting.start()
        deleting.join(0.5)
        return found

    monkeypatch.setattr(store, "get", get)
    store.keep_off_disk(conn, conversation)
    time.sleep(0.3)
    assert store.listing(conn) == []
    store.keep_off_disk(conn, conversation)  # nothing left to copy
    assert store.listing(conn) == []


def test_a_hosted_check_ends_after_three_timeouts_in_a_row(model, client, monkeypatch):
    passed()
    asked: list = []

    class Counted(Slow):
        def complete(self, messages, tools, *, deadline):
            asked.append(1)
            yield from super().complete(messages, tools, deadline=deadline)

    monkeypatch.setattr(check, "current_provider", lambda: Counted("openai", True))
    status = _checked(client)
    assert len(asked) <= 3 + check.HOSTED_AT_ONCE
    assert status["state"] == "ready" and status["check"]["right"] == 24
    assert status["reason"] == "The check could not finish: the model did not answer in time"
