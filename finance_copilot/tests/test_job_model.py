"""A statement is categorised by the model that was chosen when it was added. A switch is for
what is added after it, and sends no more of the earlier ones out of this computer."""
from __future__ import annotations

import json
import sqlite3
import threading
from unittest.mock import MagicMock, patch

import httpx
import pytest
from fastapi.testclient import TestClient

from finance_copilot.api.routes.annotations import enqueue_annotation_job, runner
from finance_copilot.config import settings
from finance_copilot.db.connection import get_connection
from finance_copilot.db.lifecycle import reconcile_database
from finance_copilot.main import app

CLOUD = {"llm_provider": "openai", "llm_base_url": "https://one.example/v1", "llm_model": "big",
         "llm_api_key": "sk-made-up-one-0123"}
OTHER_CLOUD = {"llm_provider": "openai", "llm_base_url": "https://two.example/v1", "llm_model": "other",
               "llm_api_key": "sk-made-up-two-0123"}
HERE = {"llm_provider": "ollama", "ollama_url": "http://127.0.0.1:9", "ollama_model": "small"}
HERE_TOO = {"llm_provider": "ollama", "ollama_url": "http://127.0.0.1:19", "ollama_model": "small-two"}
NONE = {"llm_provider": "none"}
LABEL = json.dumps({"category": "Shopping", "subcategory": None, "merchant": None, "tags": [], "confidence": 0.95})


class Models:
    """Every model there is: notes who was asked what, with which key. `during(n)` runs its
    function while the n-th request about a transaction waits for its answer, matching included."""

    def __init__(self):
        self.asked: list[tuple] = []  # (host and port, model)
        self.keys: list[tuple] = []  # (host, key)
        self.embedded: list[str] = []
        self.elsewhere: set[str] = set()  # names Ollama runs on another computer
        self.at, self.then = 0, None
        self.broken = False  # every service and Ollama answer with an error that may pass
        self.picky = False  # every service refuses max_tokens, as some models do
        self.silent: set[str] = set()  # where nothing answers
        self.mute: set[str] = set()  # where the question of who runs a model gets no answer
        self.not_ollama: set[str] = set()  # where a server is that only speaks OpenAI's way

    def during(self, n, then):
        self.at, self.then = n, then

    def maybe_switch(self):
        if len(self.asked) + len(self.embedded) == self.at:
            # As from a page: on a thread that is not the job's.
            person = threading.Thread(target=self.then)
            person.start()
            person.join()

    def __call__(self, request):
        where = request.url.netloc.decode()
        body = json.loads(request.content) if request.content else {}
        if where in self.silent:
            raise httpx.ConnectError("refused", request=request)
        if request.url.path == "/api/show":
            if where in self.mute:
                raise httpx.ReadTimeout("slow", request=request)
            if body["model"] == "not-there" or where in self.not_ollama:
                return httpx.Response(404, json={"error": "not found"}, request=request)
            about = {"remote_host": "https://ollama.example"} if body["model"] in self.elsewhere else {}
            return httpx.Response(200, json=about, request=request)
        if request.url.path.endswith("/models"):
            return httpx.Response(200, json={"data": []}, request=request)
        if request.url.path == "/api/tags":
            return httpx.Response(200, json={"models": []}, request=request)
        if request.url.path == "/api/embed":
            self.embedded.append(where)
            self.maybe_switch()
            vector = [1.0] + [0.0] * 767
            return httpx.Response(200, json={"embeddings": [vector] * len(body["input"])}, request=request)
        self.asked.append((where, body["model"]))
        self.keys.append((where, request.headers.get("authorization")))
        self.maybe_switch()
        if self.broken:
            return httpx.Response(503, headers={"retry-after": "0"}, request=request)
        if self.picky and "max_tokens" in body:
            refusal = {"code": "unsupported_parameter", "param": "max_tokens", "message": "no"}
            return httpx.Response(400, json={"error": refusal}, request=request)
        said = {"role": "assistant", "content": LABEL}
        return httpx.Response(200, json={"message": said, "choices": [{"message": said}]}, request=request)


@pytest.fixture
def models(monkeypatch):
    # Nothing starts by itself here: each test runs the line when it is ready.
    monkeypatch.setattr(runner, "wake", lambda: None)
    for name in ("LLM_PROVIDER", "EMBEDDING_PROVIDER"):
        monkeypatch.delenv(name, raising=False)
    found = Models()
    with patch("httpx.HTTPTransport.handle_request", side_effect=found):
        yield found


@pytest.fixture
def client(models):
    with get_connection() as conn:
        reconcile_database(conn)
    return TestClient(app, base_url="http://127.0.0.1", headers={"Origin": "http://127.0.0.1"})


def choose(client, choice):
    answer = client.put("/api/config/llm", json=choice)
    assert answer.status_code == 200, answer.text


def add(name="s1", rows=4):
    """A statement no rule knows, with its job in line. Returns the job's id."""
    with get_connection() as conn:
        conn.execute("INSERT INTO statements (id, bank_name, parser_version, statement_month) "
                     "VALUES (?, 'kotak', '1', '2026-10')", (name,))
        conn.executemany(
            "INSERT INTO transactions (id, statement_id, txn_date, raw_description, amount, debit_credit) "
            "VALUES (?, ?, '2026-10-02', ?, 100, 'debit')",
            [(f"{name}-{i}", name, f"UNHEARD OF PLACE {name} {i}") for i in range(rows)])
        conn.commit()
        return enqueue_annotation_job(conn, name, queue=True)["job_id"]


def run_all():
    while runner.run_one():
        pass


def result(client, job):
    row = client.get(f"/api/annotations/jobs/{job}").json()
    assert row["status"] == "completed", row
    return row["result"]


def labels():
    with get_connection() as conn:
        return dict(conn.execute("SELECT transaction_id, category FROM annotations").fetchall())


def restart():
    with get_connection() as conn:
        reconcile_database(conn)


BIG, TWO, SMALL, SMALL_TWO = (
    ("one.example", "big"), ("two.example", "other"), ("127.0.0.1:9", "small"), ("127.0.0.1:19", "small-two"))


def test_a_statement_that_waits_goes_to_the_model_it_was_added_with(client, models):
    choose(client, HERE)
    first = add("s1", 2)
    choose(client, HERE_TOO)
    second = add("s2", 2)
    run_all()
    assert models.asked == [SMALL] * 2 + [SMALL_TWO] * 2
    assert not result(client, second)["model_changed"] and result(client, first)["llm_annotated"] == 2


def test_each_keeps_its_own_through_several_switches_and_a_restart(client, models):
    for name, choice in (("s1", HERE), ("s2", HERE_TOO), ("s3", NONE)):
        choose(client, choice)
        add(name, 2)
    choose(client, CLOUD)
    add("s4", 1)
    with get_connection() as conn:  # closed in the middle of the first
        conn.execute("UPDATE annotation_jobs SET status = 'running', attempts = 1 WHERE statement_id = 's1'")
        conn.commit()
    restart()
    run_all()
    assert models.asked == [SMALL] * 2 + [SMALL_TWO] * 2 + [BIG]
    assert set(labels()) == {"s1-0", "s1-1", "s2-0", "s2-1", "s4-0"}


def test_a_switch_in_the_middle_leaves_the_running_one_with_its_model(client, models):
    choose(client, HERE)
    job = add()
    models.during(2, lambda: choose(client, CLOUD))
    run_all()
    assert models.asked == [SMALL] * 4
    assert settings.llm_provider == "openai"
    assert result(client, job)["llm_annotated"] == 4


def test_so_does_one_taken_up_again_after_a_restart(client, models):
    choose(client, HERE)
    job = add()
    with get_connection() as conn:  # the app was closed in the middle of it
        conn.execute("UPDATE annotation_jobs SET status = 'running', attempts = 1")
        conn.commit()
    choose(client, HERE_TOO)
    restart()
    run_all()
    assert models.asked == [SMALL] * 4
    assert result(client, job)["llm_annotated"] == 4


def test_another_model_at_the_same_service_waits_for_the_next_statement(client, models):
    choose(client, CLOUD)
    add("s1", 2)
    choose(client, {"llm_model": "bigger", "llm_api_key": "sk-made-up-new-0123"})
    run_all()
    assert models.asked == [BIG] * 2
    assert {key for _, key in models.keys} == {"Bearer sk-made-up-new-0123"}  # the key there is now


@pytest.mark.parametrize("after", [NONE, HERE, OTHER_CLOUD], ids=["none", "this computer", "another service"])
@pytest.mark.parametrize("running", [True, False], ids=["running", "waiting"])
def test_nothing_more_is_sent_to_a_service_that_is_no_longer_chosen(client, models, after, running):
    choose(client, CLOUD)
    job = add()
    if running:
        models.during(2, lambda: choose(client, after))
    else:
        choose(client, after)
    run_all()
    assert models.asked == ([BIG] * 2 if running else [])
    assert len(labels()) == len(models.asked)
    found = result(client, job)
    assert found["model_changed"] == ("none" if after is NONE else "other")
    assert found["llm_failed"] == 4 - len(models.asked)
    assert found["llm_error"] and "sk-" not in str(found)
    # What is left is the person's, or the model's they have now when they ask for it.
    asked_before = len(models.asked)
    client.post("/api/annotations/auto-annotate/jobs", json={"statement_id": "s1"})
    run_all()
    now = {"none": [], "ollama": [SMALL], "openai": [TWO]}[after["llm_provider"]]
    assert models.asked[asked_before:] == now * (4 - asked_before)


def test_a_request_that_failed_is_not_sent_again_after_the_switch(client, models):
    models.broken = True
    choose(client, CLOUD)
    job = add()
    models.during(1, lambda: choose(client, NONE))
    run_all()
    assert models.asked == [BIG]
    assert result(client, job)["model_changed"] == "none"


@pytest.mark.parametrize("after", [NONE, OTHER_CLOUD], ids=["none", "another service"])
def test_nor_is_one_whose_settings_were_refused(client, models, after, monkeypatch):
    monkeypatch.setattr("finance_copilot.pipeline.llm._REFUSED_SETTINGS", {})
    models.picky = True
    choose(client, CLOUD)
    add()
    models.during(1, lambda: choose(client, after))
    run_all()
    assert models.asked == [BIG]


def test_a_removed_key_is_not_sent_with_the_resend(client, models, monkeypatch):
    monkeypatch.setattr("finance_copilot.pipeline.llm._REFUSED_SETTINGS", {})
    models.picky = True
    choose(client, CLOUD)
    add("s1", 2)
    models.during(1, lambda: choose(client, {"llm_api_key": "sk-made-up-new-0123"}))
    run_all()
    assert [key for _, key in models.keys].count("Bearer sk-made-up-one-0123") == 1


def test_a_key_is_only_ever_sent_to_its_own_address(client, models):
    choose(client, CLOUD)
    add("s1")
    models.during(1, lambda: choose(client, OTHER_CLOUD))
    run_all()
    add("s2", 1)
    run_all()
    assert models.keys == [("one.example", "Bearer sk-made-up-one-0123"), ("two.example", "Bearer sk-made-up-two-0123")]


def test_a_key_that_is_gone_ends_it_before_anything_is_sent(client, models):
    choose(client, CLOUD)
    job = add()
    with get_connection() as conn:
        from finance_copilot.db.queries.app_settings import remove_llm_key

        remove_llm_key(conn)
        conn.commit()
    run_all()
    assert models.asked == []
    assert "key" in result(client, job)["llm_error"]


@pytest.mark.parametrize("after", [NONE, CLOUD], ids=["none", "a service"])
def test_a_model_on_this_computer_finishes_what_it_was_given(client, models, after):
    choose(client, HERE)
    add()
    choose(client, after)
    run_all()
    assert models.asked == [SMALL] * 4


@pytest.mark.parametrize("name", ["small-cloud", "plain-name"])
def test_but_not_one_that_ollama_runs_elsewhere(client, models, name):
    models.elsewhere.add("plain-name")
    choose(client, {**HERE, "ollama_model": name})
    job = add()
    models.during(1, lambda: choose(client, HERE))  # the same Ollama, a model that is here
    run_all()
    assert models.asked == [("127.0.0.1:9", name)]
    assert result(client, job)["model_changed"] == "other"


@pytest.mark.parametrize("name", ["small-cloud", "plain-name"])
@pytest.mark.parametrize("after", [
    {**HERE, "ollama_model": "not-there"}, {**HERE, "ollama_model": "big-cloud"}, HERE_TOO,
], ids=["not downloaded", "another cloud model", "an Ollama that is not running"])
def test_nor_when_it_cannot_be_told_where_the_new_one_runs(client, models, name, after):
    models.elsewhere.add("plain-name")
    models.silent.add("127.0.0.1:19")
    choose(client, {**HERE, "ollama_model": name})
    add()
    models.during(1, lambda: choose(client, after))
    run_all()
    assert models.asked == [("127.0.0.1:9", name)]


@pytest.mark.parametrize("after", [NONE, HERE, {"llm_model": "small"}], ids=["none", "ollama", "a model that is here"])
def test_nor_through_ollamas_other_address(client, models, after):
    address = {"llm_provider": "openai", "llm_base_url": "http://127.0.0.1:9/v1"}
    choose(client, {**address, "llm_model": "big-cloud"})
    add()
    models.during(1, lambda: choose(client, after))
    run_all()
    assert models.asked == [("127.0.0.1:9", "big-cloud")]


@pytest.mark.parametrize("there, asked", [
    ("elsewhere", 1), ("mute", 1), ("here", 4), ("not_ollama", 4)])
def test_an_address_here_is_asked_whether_its_model_runs_elsewhere(client, models, there, asked):
    choose(client, {"llm_provider": "openai", "llm_base_url": "http://127.0.0.1:9/v1", "llm_model": "plain-name"})
    add()

    def switch():
        choose(client, NONE)
        if there == "elsewhere":
            models.elsewhere.add("plain-name")
        elif there != "here":
            getattr(models, there).add("127.0.0.1:9")

    models.during(1, switch)
    run_all()
    assert models.asked == [("127.0.0.1:9", "plain-name")] * asked


@pytest.mark.parametrize("address", ["https://One.example/v1", "https://one.example:443/v1/"])
def test_the_same_address_typed_another_way_is_no_switch(client, models, address):
    choose(client, CLOUD)
    add()
    models.during(1, lambda: choose(client, {"llm_base_url": address}))
    run_all()
    assert models.asked == [BIG] * 4


@pytest.mark.parametrize("after", [NONE, HERE, OTHER_CLOUD], ids=["none", "this computer", "another service"])
def test_a_run_for_a_script_stops_too(client, models, after):
    choose(client, CLOUD)
    add()
    models.during(1, lambda: choose(client, after))
    found = client.post("/api/annotations/auto-annotate", json={"statement_id": "s1"}).json()
    assert models.asked == [BIG]
    assert found["model_changed"] == ("none" if after is NONE else "other")


def test_another_path_at_the_same_host_is_another_place(client, models):
    choose(client, CLOUD)
    add()
    models.during(1, lambda: choose(client, {"llm_base_url": "https://one.example/team/v1"}))
    run_all()
    assert models.asked == [BIG]


def test_one_added_with_no_model_is_not_sent_to_one_chosen_later(client, models):
    choose(client, NONE)
    job = add()
    choose(client, CLOUD)
    run_all()
    assert models.asked == []
    found = result(client, job)
    assert (found["ai_active"], found["model_changed"], found["llm_error"]) == (False, "other", None)


def test_the_built_in_model_deleted_meanwhile_is_not_replaced(client, models):
    choose(client, {"llm_provider": "local"})
    job = add()
    choose(client, CLOUD)
    run_all()
    assert models.asked == []
    found = result(client, job)
    # It is the model that failed, not the switch that stopped it.
    assert found["llm_error"] and found["llm_failed"] == 4 and found["model_changed"] is None


def test_a_service_that_fails_is_not_put_down_to_a_switch(client, models):
    choose(client, HERE)
    job = add()
    choose(client, CLOUD)
    models.broken = True
    run_all()
    found = result(client, job)
    assert found["llm_error"] and found["model_changed"] is None


class TestAskedForByHand:
    def test_a_statement_that_still_waits_gets_the_choice_now(self, client, models):
        choose(client, HERE)
        add("s1", 1)
        add("s2", 2)
        choose(client, HERE_TOO)
        client.post("/api/annotations/auto-annotate/jobs", json={"statement_id": "s2"})
        run_all()
        assert models.asked == [SMALL] + [SMALL_TWO] * 2


class TestDeletedAndPutBack:
    def put_back(self, client, before=None):
        assert client.delete("/api/statements/s1").status_code in (200, 204)
        if before:
            before()
        change = client.get("/api/changes").json()[0]["id"]
        answer = client.post(f"/api/changes/{change}/undo")
        assert answer.status_code == 200, answer.text
        assert "one.example" not in answer.text

    def test_it_keeps_its_model(self, client, models):
        choose(client, HERE)
        add()
        self.put_back(client, lambda: choose(client, CLOUD))
        run_all()
        assert models.asked == [SMALL] * 4

    def test_one_with_no_model_is_not_sent_to_one(self, client, models):
        choose(client, NONE)
        add()
        self.put_back(client, lambda: choose(client, CLOUD))
        run_all()
        assert models.asked == []

    def test_one_deleted_by_an_older_version_is_left_to_rules(self, client, models):
        def as_it_was():
            with get_connection() as conn:
                contents = json.loads(conn.execute("SELECT contents FROM statement_bin").fetchone()[0])
                contents["was_waiting_to_sort"] = True
                conn.execute("UPDATE statement_bin SET contents = ?", (json.dumps(contents),))
                conn.commit()

        choose(client, CLOUD)
        add()
        self.put_back(client, as_it_was)
        run_all()
        assert models.asked == []
        client.post("/api/annotations/auto-annotate/jobs", json={"statement_id": "s1"})
        run_all()
        assert models.asked == [BIG] * 4

    def test_one_deleted_before_any_choice_is_not_sent_to_a_later_one(self, client, models):
        add()
        self.put_back(client, lambda: (choose(client, NONE), choose(client, CLOUD)))
        run_all()
        assert models.asked == []

    def test_one_deleted_before_any_choice_waits_for_it(self, client, models):
        add()
        self.put_back(client)
        run_all()
        assert models.asked == []
        choose(client, HERE)
        run_all()
        assert models.asked == [SMALL] * 4


class TestBeforeAnyChoice:
    def test_it_takes_the_first_choice_not_a_later_one(self, client, models):
        job = add()
        run_all()
        choose(client, {"ollama_model": "typed-first"})  # no choice yet
        run_all()
        assert models.asked == []
        choose(client, HERE)
        choose(client, HERE_TOO)
        run_all()
        assert models.asked == [SMALL] * 4
        assert result(client, job)["llm_annotated"] == 4

    def test_a_waiting_job_of_an_older_version_takes_the_model_in_use_when_it_is_opened(self, client, models):
        choose(client, HERE)
        job = add()
        with get_connection() as conn:  # as 0.10.0 left it
            conn.execute("DROP TRIGGER annotation_jobs_model_forgotten")
            conn.execute("ALTER TABLE annotation_jobs DROP COLUMN model")
            conn.execute("DELETE FROM schema_migrations WHERE version = '056_job_model.sql'")
            conn.commit()
        restart()
        choose(client, HERE_TOO)
        run_all()
        assert models.asked == [SMALL] * 4
        assert result(client, job)["llm_annotated"] == 4


class TestMatching:
    """Matching compares with stored vectors. A run brings them to the model chosen now first."""

    OLLAMA = {**HERE, "embedding_provider": "ollama"}

    @pytest.fixture(autouse=True)
    def vectors(self, client):
        try:
            with get_connection() as conn:
                conn.execute("SELECT 1 FROM vec_items LIMIT 1")
        except sqlite3.OperationalError:
            pytest.skip("sqlite-vec is not loaded")

    def test_stays_off_for_one_added_with_it_off(self, client, models):
        choose(client, HERE)
        choose(client, {"embedding_provider": "none"})
        add()
        choose(client, self.OLLAMA)
        run_all()
        assert models.embedded == []

    def test_stays_on_for_one_added_with_it_on(self, client, models):
        choose(client, self.OLLAMA)
        add()
        choose(client, NONE)
        assert settings.embedding_provider == "none"
        run_all()
        assert models.embedded == ["127.0.0.1:9"] * 4

    @pytest.mark.parametrize("downloads", [False, True])
    def test_uses_the_matcher_whose_vectors_are_stored(self, client, models, downloads, monkeypatch):
        from finance_copilot.pipeline import embed

        built_in = []

        class Embedder:
            def embed(self, texts):
                import numpy

                built_in.extend(texts)
                return [numpy.array([1.0] + [0.0] * 383)] * len(texts)

        monkeypatch.setattr(embed, "_get_local_embedder", Embedder)
        monkeypatch.setattr(embed, "local_embeddings_installed", lambda: True)
        choose(client, self.OLLAMA)
        add("s0", 1)
        run_all()
        with get_connection() as conn:
            embed.embed_transaction(conn, "s0-0")
        models.embedded.clear()
        job = add()
        choose(client, {"embedding_provider": "local"})
        if not downloads:
            monkeypatch.setattr("fastembed.TextEmbedding", MagicMock(side_effect=OSError("offline")))
        run_all()
        # The older one is made ready for the built-in one too, before the four.
        assert (len(models.embedded), len(built_in)) == ((0, 5) if downloads else (4, 0))
        assert (result(client, job)["llm_failed"], result(client, job)["matching_failed"]) == (0, False)

    def test_sends_nothing_to_another_computer_once_that_is_no_longer_chosen(self, client, models):
        choose(client, {**self.OLLAMA, "ollama_url": "http://ollama.example:11434"})
        add()
        models.during(1, lambda: choose(client, HERE))
        run_all()
        assert models.embedded == ["ollama.example:11434"]
        assert models.asked == []


@pytest.mark.parametrize("trouble", ["", "broken", "picky"])
def test_a_model_only_tried_gets_one_go_at_a_made_up_transaction(client, models, trouble, monkeypatch):
    """Also while a statement is with the saved model, which goes on."""
    monkeypatch.setattr("finance_copilot.pipeline.llm._REFUSED_SETTINGS", {})
    sent = []
    see = httpx.HTTPTransport.handle_request

    def watched(request):
        sent.append((request.url.netloc.decode(), request.content.decode(), request.extensions["timeout"]["read"]))
        return see(request)

    found = {}

    def try_it():
        if trouble:
            setattr(models, trouble, True)
        found.update(client.post("/api/config/llm/test", json=OTHER_CLOUD).json())
        models.broken = models.picky = False

    choose(client, CLOUD)
    job = add("s1", 3)
    models.during(2, try_it)
    with patch("httpx.HTTPTransport.handle_request", side_effect=watched):
        run_all()
    assert found["ok"] is (trouble != "broken")
    tried = [(text, seconds) for where, text, seconds in sent if where == "two.example"]
    assert len(tried) == (3 if trouble == "picky" else 2)  # its list of models, then the one go
    assert not any("UNHEARD OF PLACE" in text for text, _ in tried)
    assert tried[0][1] <= 5 and all(seconds <= 15 for _, seconds in tried[1:])
    assert {key for where, key in models.keys if where == "two.example"} == {"Bearer sk-made-up-two-0123"}
    assert {key for where, key in models.keys if where == "one.example"} == {"Bearer sk-made-up-one-0123"}
    done = result(client, job)
    assert not done["model_changed"] and len(labels()) == 3


def test_a_switch_changes_nothing_that_is_there(client, models):
    choose(client, HERE)
    add()
    run_all()
    asked = len(models.asked)
    with get_connection() as conn:
        conn.execute("UPDATE annotations SET confidence = 0.2 WHERE transaction_id = 's1-0'")
        conn.execute("DELETE FROM annotations WHERE transaction_id = 's1-1'")
        conn.commit()
        before = [tuple(r) for r in conn.execute("SELECT * FROM annotations ORDER BY id")]
    for choice in (HERE_TOO, CLOUD, NONE, HERE):
        choose(client, choice)
        run_all()
    restart()
    run_all()
    with get_connection() as conn:
        assert [tuple(r) for r in conn.execute("SELECT * FROM annotations ORDER BY id")] == before
    assert len(models.asked) == asked


def test_no_key_is_kept_with_a_job(client, models):
    choose(client, CLOUD)
    add()
    with get_connection() as conn:
        assert "sk-" not in str([tuple(r) for r in conn.execute("SELECT * FROM annotation_jobs")])


def test_where_it_was_asked_is_forgotten_once_it_ends(client, models):
    from finance_copilot.api.routes.annotations import reap_interrupted_jobs
    from finance_copilot.db.queries.app_settings import set_llm_config

    with get_connection() as conn:  # from a version that took such an address
        set_llm_config(conn, {**CLOUD, "llm_base_url": "https://me:secret@one.example/v1"})
        conn.commit()
    job = add("s1", 1)
    add("s2", 1)
    assert "secret" not in client.get(f"/api/annotations/jobs/{job}").text + client.get("/api/annotations/jobs").text
    runner.run_one()
    with get_connection() as conn:
        conn.execute("UPDATE annotation_jobs SET status = 'running', attempts = 2 WHERE statement_id = 's2'")
        reap_interrupted_jobs(conn)
        ended = conn.execute("SELECT status, model FROM annotation_jobs ORDER BY id").fetchall()
    assert [tuple(r) for r in ended] == [("completed", None), ("failed", None)]
