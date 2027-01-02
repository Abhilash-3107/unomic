"""Matching with similar past transactions works, or the app says why it cannot."""
from __future__ import annotations

import json
import sys
import threading
import time
from contextlib import contextmanager
from unittest.mock import MagicMock, patch

import httpx
import pytest
from fastapi.testclient import TestClient

from finance_copilot.config import Settings, settings
from finance_copilot.db.connection import get_connection
from finance_copilot.db.lifecycle import fit_vector_table, reconcile_database
from finance_copilot.db.queries.app_settings import set_llm_config
from finance_copilot.db.restore_points import RestorePointError
from finance_copilot.main import app
from finance_copilot.pipeline import embed

NOMIC = "nomic-embed-text:latest"
FASTEMBED = "finance_copilot.pipeline.embed.local_embeddings_installed"
NO_REFRESH = "finance_copilot.api.routes.embeddings.refresh_stale_embeddings_in_background"


@pytest.fixture(autouse=True)
def as_installed(monkeypatch):
    for name in ("LLM_PROVIDER", "EMBEDDING_PROVIDER"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr(settings, "llm_provider", Settings().llm_provider)
    monkeypatch.setattr(settings, "embedding_provider", Settings().embedding_provider)
    with patch(FASTEMBED, return_value=True):
        yield


@contextmanager
def ollama(*models, lists=None):
    """An Ollama with these models, in place of every request the app sends. `lists`: what
    it says it has, when that is something else."""
    def answer(request):
        path = request.url.path
        if path in ("/api/tags", "/api/ps"):
            named = models if lists is None else lists
            return httpx.Response(200, json={"models": [{"name": m} for m in named]}, request=request)
        body = json.loads(request.content)
        if body["model"] not in models and f"{body['model']}:latest" not in models:
            return httpx.Response(404, json={"error": f"model \"{body['model']}\" not found"}, request=request)
        if path == "/api/embed":
            return httpx.Response(200, json={"embeddings": [[0.1] * 768 for _ in body["input"]]}, request=request)
        label = {"category": "Shopping", "subcategory": None, "merchant": None, "tags": [], "confidence": 0.95}
        return httpx.Response(200, json={"message": {"content": json.dumps(label)}}, request=request)

    with patch("httpx.HTTPTransport.handle_request", side_effect=answer) as sent:
        yield sent


def built_in(fails: Exception | None = None, *, here: bool = False):
    """The built-in matcher's model: a download that fails, or one that works. `here`: its
    files are on this computer already, as they are once it was downloaded."""
    made = MagicMock()

    def load(**given):
        if not here and given.get("local_files_only"):
            raise ValueError("Could not find model in cache_dir")
        if fails:
            raise fails
        return made.return_value

    made.side_effect = load
    made.return_value.embed.side_effect = lambda texts: [MagicMock(tolist=lambda: [0.1] * 384) for _ in texts]
    return patch.dict(sys.modules, {"fastembed": MagicMock(TextEmbedding=made)}), made


def downloads(made):
    """How many times the model was asked for in a way that may download it."""
    return sum(not c.kwargs.get("local_files_only") for c in made.call_args_list)


def rows(sql, *args):
    with get_connection() as conn:
        return [tuple(r) for r in conn.execute(sql, args)]


def start(**stored):
    """The app starting on the ledger, after storing these settings as an earlier version did."""
    with get_connection() as conn, patch(NO_REFRESH):
        from finance_copilot.db.connection import init_db

        init_db(conn)
        conn.executemany("INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)", list(stored.items()))
        conn.commit()
        for key in ("llm_provider", "embedding_provider"):  # a new process
            setattr(settings, key, getattr(Settings(), key))
        reconcile_database(conn)
    return settings.embedding_provider


def add(statement="s1", *payees, label=None):
    with get_connection() as conn:
        conn.execute("INSERT INTO statements (id, bank_name, parser_version, statement_month) "
                     "VALUES (?, 'kotak', '1', '2026-10')", (statement,))
        for i, payee in enumerate(payees):
            txn = f"{statement}-{i}"
            conn.execute("INSERT INTO transactions (id, statement_id, txn_date, raw_description, amount, debit_credit) "
                         "VALUES (?, ?, '2026-10-01', ?, 100, 'debit')", (txn, statement, payee))
            if label:
                conn.execute("INSERT INTO annotations (id, transaction_id, category, source, confidence) "
                             "VALUES (?, ?, ?, ?, ?)", (f"a-{txn}", txn, *label))
        conn.commit()


def categorise(client, statement="s1"):
    job = client.post("/api/annotations/auto-annotate/jobs", json={"statement_id": statement}).json()["job_id"]
    return client.get(f"/api/annotations/jobs/{job}").json()


def no_room():
    return patch("finance_copilot.db.restore_points.create_restore_point", side_effect=RestorePointError("no room"))


def matched(result):
    return result["rag_direct_annotated"] + result["rag_prompted_annotated"]


@pytest.fixture
def client():
    return TestClient(app, base_url="http://127.0.0.1")


def health(client):
    found = client.get("/api/health").json()
    return found["embeddings"], found["embeddings_message"]


class TestHealth:
    def test_ollama_without_the_model_cannot_match(self, client):
        settings.embedding_provider = "ollama"
        with ollama("qwen3.5:4b"):
            state, why = health(client)
        assert state == "unavailable"
        assert "ollama pull nomic-embed-text" in why and "Built-in" in why

    def test_ollama_with_it_can(self, client):
        settings.embedding_provider = "ollama"
        with ollama(NOMIC):
            assert health(client) == ("ok", "")

    def test_another_version_of_the_model_is_not_it(self, client):
        # Ollama takes the name without a tag to mean :latest, and refuses it here.
        settings.embedding_provider = "ollama"
        with ollama("nomic-embed-text:v1.5"):
            assert health(client)[0] == "unavailable"

    def test_a_stopped_ollama_is_said_to_be_that(self, client):
        settings.embedding_provider = "ollama"
        state, why = health(client)
        assert state == "unavailable"
        assert "can't be reached" in why and "pull" not in why

    def test_no_built_in_one_on_this_python(self, client):
        settings.embedding_provider = "local"
        with patch(FASTEMBED, return_value=False):
            state, why = health(client)
        assert state == "unavailable" and "Python version" in why

    def test_says_how_to_start_it_on_a_python_that_has_it(self, client):
        settings.embedding_provider = "local"
        with patch(FASTEMBED, return_value=False):
            assert "uvx --python 3.14 finance-copilot" in health(client)[1]

    def test_asks_ollama_no_more_than_it_did(self, client):
        # The launcher gives it a second, and each question can take half of one.
        settings.embedding_provider = "ollama"
        with ollama(NOMIC) as sent:
            health(client)
        assert [c.args[0].url.path for c in sent.call_args_list] == ["/api/ps", "/api/tags"]

    def test_off_is_off(self, client):
        settings.embedding_provider = "none"
        assert health(client)[0] == "off"

    def test_update_now_gives_the_same_reason(self, client):
        start(llm_provider="ollama", embedding_provider="ollama")
        with ollama("qwen3.5:4b"):
            refused = client.post("/api/embeddings/generate", json={})
            assert refused.status_code == 409
            assert refused.json()["detail"] == health(client)[1]
            assert client.get("/api/embeddings/coverage").json()["unavailable"] == health(client)[1]


class TestAModelFromTheEnvironment:
    """Nobody is asked, so nobody would turn matching on."""

    @pytest.fixture(autouse=True)
    def named(self, monkeypatch):
        monkeypatch.setenv("LLM_PROVIDER", "openai")

    def test_an_existing_ledger_with_no_ollama_gets_the_built_in_one(self):
        start()
        with get_connection() as conn:
            conn.execute("DELETE FROM app_settings")  # as 0.10.0 left one: nothing stored
            conn.commit()
        add("s1", "CORNER SHOP", label=("Shopping", "manual", 1))
        assert start() == "local"
        assert rows("SELECT value FROM app_settings WHERE key = 'llm_provider'") == []

    def test_one_that_was_matched_by_ollama_before_waits_for_it(self):
        add_schema()
        add("s1", "CORNER SHOP", label=("Shopping", "manual", 1))
        with get_connection() as conn:
            conn.execute("INSERT INTO embedding_meta (id, transaction_id, model_version, text_hash) "
                         "VALUES ('e', 's1-0', 'nomic-embed-text', 'h')")
            conn.commit()
        assert start() == "ollama"

    def test_matching_it_names_itself_stays(self, monkeypatch):
        monkeypatch.setenv("EMBEDDING_PROVIDER", "ollama")
        with ollama("qwen3.5:4b"):
            assert start() == "ollama"


def add_schema():
    from finance_copilot.db.connection import init_db

    with get_connection() as conn:
        init_db(conn)


class TestMovingOffAnOllamaWithoutTheModel:
    OLD = {"llm_provider": "ollama", "embedding_provider": "ollama"}

    def test_moves_where_nothing_was_ever_matched(self):
        with ollama("qwen3.5:4b"):
            assert start(**self.OLD) == "local"
            assert start() == "local"

    def test_stays_where_the_ledger_holds_what_it_matched_before(self, client):
        add_schema()
        add("s1", "CORNER SHOP", label=("Shopping", "manual", 1))
        with ollama("qwen3.5:4b", NOMIC):
            assert start(**self.OLD) == "ollama"
            assert client.post("/api/embeddings/generate", json={}).json() == {"embedded": 1}
        with ollama("qwen3.5:4b"):
            assert start() == "ollama"
            assert "ollama pull" in health(client)[1]
        assert rows("SELECT COUNT(*) FROM embedding_meta") == [(1,)]

    def test_matching_that_works_stays(self):
        with ollama("qwen3.5:4b", NOMIC):
            assert start(**self.OLD) == "ollama"

    @pytest.mark.parametrize("provider", ["ollama", "openai"])
    def test_a_stopped_ollama_stays(self, provider):
        assert start(**{**self.OLD, "llm_provider": provider}) == "ollama"

    def test_stays_where_there_is_no_built_in_one(self):
        with ollama("qwen3.5:4b"), patch(FASTEMBED, return_value=False):
            assert start(**self.OLD) == "ollama"

    def test_no_ai_gets_no_model_to_download(self):
        with ollama("qwen3.5:4b"):
            assert start(**{**self.OLD, "llm_provider": "none"}) == "ollama"


class TestADownloadThatFails:
    @pytest.fixture(autouse=True)
    def chosen(self, client):
        start()
        with get_connection() as conn:
            set_llm_config(conn, {"llm_provider": "ollama", "embedding_provider": "local"})
            conn.commit()

    @pytest.mark.parametrize("error", [
        httpx.ConnectError("refused"), OSError(28, "No space left on device"), ValueError("Could not load model")])
    def test_categorising_goes_on_and_the_next_run_tries_again(self, client, error):
        add("s1", "QUIET LANE", "BUSY LANE", "THIRD LANE")
        fake, made = built_in(error)
        with ollama("qwen3.5:4b"), fake:
            job = categorise(client)
            assert job["status"] == "completed"
            assert job["result"]["llm_annotated"] == 3
            assert job["result"]["embed_error"] is None, "said once by the app, not after every run"
            assert job["result"]["matching_failed"] is True
            assert downloads(made) == 1, "not once for each transaction"
            state, why = health(client)
            assert state == "unavailable"
            assert "could not be downloaded" in why and "tries again" in why
        add("s2", "FOURTH LANE")
        fake, made = built_in()
        with ollama("qwen3.5:4b"), fake:
            assert categorise(client, "s2")["result"]["matching_failed"] is False
            assert health(client) == ("ok", "")
        assert rows("SELECT COUNT(*) FROM embedding_meta WHERE transaction_id LIKE 's1-%'") == [(3,)]

    def test_it_is_still_said_while_the_next_try_is_under_way(self, client):
        add("s1", "CORNER SHOP", label=("Shopping", "manual", 1))
        seen = []

        def try_again(**_):
            seen.append(health(client)[0])
            raise OSError("no")

        fake, made = built_in()
        made.side_effect = try_again
        with fake:
            for _ in range(2):
                client.post("/api/embeddings/generate", json={})
        assert seen == ["ok", "unavailable"]

    def test_a_python_without_it_is_not_a_failed_download(self, client):
        add("s1", "QUIET LANE")
        with ollama("qwen3.5:4b"), patch(FASTEMBED, return_value=False):
            assert categorise(client)["result"]["matching_failed"] is False

    def test_update_now_tries_again_and_says_it_in_the_same_words(self, client):
        add("s1", "CORNER SHOP", label=("Shopping", "manual", 1))
        fake, made = built_in(httpx.ConnectError("refused"))
        with fake:
            for _ in range(2):
                refused = client.post("/api/embeddings/generate", json={})
                assert refused.status_code == 409
                assert refused.json()["detail"] == embed.NOT_DOWNLOADED
        assert downloads(made) == 2
        assert client.get("/api/embeddings/coverage").json()["unavailable"] is None


class TestOnlyARunDownloadsTheModel:
    """An answer, or a look at similar ones, never waits for a download."""

    @pytest.fixture(autouse=True)
    def built_in_chosen(self):
        start(llm_provider="ollama", embedding_provider="local")
        add("s1", "CORNER SHOP", label=("Shopping", "manual", 1))
        add("s2", "CORNER SHOP TWO", label=("Shopping", "llm", 0.9))

    def similar(self, client):
        return [c["transaction_id"] for c in client.get("/api/annotations/a-s1-0/similar").json()]

    def test_files_that_are_here_are_loaded_by_whoever_asks_first(self, client):
        # After a restart, with no run yet.
        fake, made = built_in(here=True)
        with fake, get_connection() as conn:
            fit_vector_table(conn)
            assert embed.embed_transactions(conn, ["s1-0", "s2-0"]) == 2
            assert self.similar(client) == ["s2-0"]
        assert (made.call_count, downloads(made)) == (1, 0)

    def test_an_answer_does_not_download_it_and_the_next_run_brings_it_in(self, client):
        fake, made = built_in()
        with fake, ollama("qwen3.5:4b"), get_connection() as conn:
            for _ in range(3):
                assert embed.embed_transaction(conn, "s1-0") is False
            assert embed.embed_transactions(conn, ["s1-0"]) == 0
            assert self.similar(client) == []
            assert (made.call_count, downloads(made)) == (1, 0), "looked for once"
            add("s3", "OTHER LANE")
            categorise(client, "s3")
            assert rows("SELECT COUNT(*) FROM embedding_meta WHERE transaction_id = 's1-0'") == [(1,)]
            assert self.similar(client) == ["s2-0"]
        assert downloads(made) == 1

    def test_an_answer_does_not_wait_while_it_downloads(self, client):
        under_way, release = threading.Event(), threading.Event()
        fake, made = built_in()
        embedder = made.return_value

        def slow(**_):
            under_way.set()
            release.wait(10)
            return embedder

        made.side_effect = slow
        with fake:
            loading = [threading.Thread(target=embed.load_matcher) for _ in range(2)]
            for thread in loading:
                thread.start()
            try:
                assert under_way.wait(5)
                began = time.monotonic()
                with pytest.raises(embed.EmbeddingsUnavailable):
                    embed.get_embedding_single("x")
                assert client.get("/api/annotations/a-s1-0/similar").status_code == 200
                assert time.monotonic() - began < 2
            finally:
                release.set()
                for thread in loading:
                    thread.join(10)
            assert embed.get_embedding_single("x") == [0.1] * 384
        assert made.call_count == 1, "two at once are one download"


class TestTheOtherModelsVectors:
    """They are of another size, and make way only once a restore point holds them."""

    @pytest.fixture(autouse=True)
    def matched_by_ollama(self, client):
        add_schema()
        add("s1", "CORNER SHOP", label=("Shopping", "manual", 1))
        with ollama("qwen3.5:4b", NOMIC):
            start(llm_provider="ollama", embedding_provider="ollama")
            client.post("/api/embeddings/generate", json={})
            client.put("/api/config/llm", json={"embedding_provider": "local"})
        assert self.held() == [(settings.ollama_embedding_model,)]

    def held(self):
        return rows("SELECT model_version FROM embedding_meta")

    def test_stay_when_no_restore_point_can_be_saved_and_settings_says_so(self, client):
        add("s2", "OTHER LANE")
        with ollama("qwen3.5:4b"), no_room():
            job = categorise(client, "s2")
            assert (job["status"], job["result"]["llm_annotated"]) == ("completed", 1)
            assert "no restore point could be saved" in health(client)[1]
            refused = client.post("/api/embeddings/generate", json={})
            assert (refused.status_code, refused.json()["detail"]) == (409, health(client)[1])
            with get_connection() as conn:
                embed.load_matcher()
                assert embed.embed_transactions(conn, ["s1-0", "s2-0"]) == 0
        assert self.held() == [(settings.ollama_embedding_model,)]
        add("s3", "THIRD LANE")
        with ollama("qwen3.5:4b"):
            categorise(client, "s3")
        assert health(client) == ("ok", "")
        assert set(self.held()) == {(settings.local_embedding_model,)}

    def test_a_rebuild_saves_them_once(self, client):
        job = client.post("/api/embeddings/reembed").json()["job_id"]
        assert client.get(f"/api/annotations/jobs/{job}").json()["status"] == "completed"
        assert self.held() == [(settings.local_embedding_model,)]
        points = client.get("/api/data/restore-points").json()
        assert [p["reason"] for p in points] == ["rebuild_matching"]

    def test_a_rebuild_is_refused_with_no_ai_and_they_stay(self, client):
        client.put("/api/config/llm", json={"llm_provider": "none"})
        refused = client.post("/api/embeddings/reembed")
        assert (refused.status_code, refused.json()["detail"]) == (409, embed.OFF)
        assert self.held() == [(settings.ollama_embedding_model,)]
        with get_connection() as conn:
            fit_vector_table(conn)
        assert self.held() == [(settings.ollama_embedding_model,)]


def test_a_hanging_ollama_does_not_hold_a_run_for_long():
    start(llm_provider="ollama", embedding_provider="ollama")
    add("s1", *(f"SHOP {i}" for i in range(40)), label=("Shopping", "manual", 1))
    with ollama("qwen3.5:4b", NOMIC) as sent, get_connection() as conn:
        embed.prepare_matching(conn)
    waits = [c.args[0].extensions["timeout"]["read"] for c in sent.call_args_list]
    assert waits == [20, 120], "one that answered may take its time"


class TestTurningItOnLater:
    @pytest.fixture(autouse=True)
    def without_it(self, client):
        start()
        client.put("/api/config/llm", json={"llm_provider": "none"})
        add("s1", "CORNER SHOP", "CORNER SHOP TWO", label=("Shopping", "manual", 1))
        add("s2", "CORNER SHOP THREE", label=("Groceries", "llm", 0.3))
        add("s3", "CORNER SHOP FOUR")

    def before_and_after(self, client, act):
        seen = "SELECT transaction_id, category, source, confidence, annotated_at FROM annotations ORDER BY 1"
        before = rows(seen)
        act()
        assert rows(seen) == before

    def test_older_ones_become_examples_and_nothing_else_changes(self, client):
        fake, _ = built_in()

        def act():
            client.put("/api/config/llm", json={"llm_provider": "ollama", "embedding_provider": "local"})
            job = client.post("/api/embeddings/reembed").json()["job_id"]
            assert client.get(f"/api/annotations/jobs/{job}").json()["status"] == "completed"

        with fake, ollama("qwen3.5:4b"):
            self.before_and_after(client, act)
        assert rows("SELECT COUNT(*) FROM embedding_meta WHERE model_version = ?",
                    settings.local_embedding_model) == [(3,)]

    def test_with_no_rebuild_asked_for_the_next_statement_brings_them_in(self, client):
        # The first run and an assistant save the choice and ask for nothing more.
        fake, _ = built_in()
        with fake, ollama("qwen3.5:4b"):
            client.put("/api/config/llm", json={"llm_provider": "ollama", "embedding_provider": "local"})
            add("s4", "CORNER SHOP FIVE")
            result = categorise(client, "s4")["result"]
        assert matched(result) == 1
        assert rows("SELECT category, source FROM annotations WHERE transaction_id = 's2-0'") == [("Groceries", "llm")]
        assert rows("SELECT * FROM annotations WHERE transaction_id = 's3-0'") == []

    def test_a_statement_added_between_the_move_and_the_rebuild_is_categorised(self, client):
        # The store still holds the other model's vectors, of another size.
        with ollama("qwen3.5:4b", NOMIC):
            client.put("/api/config/llm", json={"llm_provider": "ollama", "embedding_provider": "ollama"})
            assert client.post("/api/embeddings/generate", json={}).json()["embedded"] == 3
            client.put("/api/config/llm", json={"llm_provider": "ollama", "embedding_provider": "local"})
            add("s4", "CORNER SHOP FIVE")
            fake, _ = built_in(OSError("offline"))
            with fake:
                assert categorise(client, "s4")["status"] == "completed"
            add("s5", "CORNER SHOP SIX")
            fake, _ = built_in()
            with fake:
                job = categorise(client, "s5")
        assert (job["status"], matched(job["result"])) == ("completed", 1)


def test_what_is_made_ready_is_for_the_matching_chosen_now():
    # A job can run with the settings its statement was added with.
    from finance_copilot.config import trying

    add_schema()
    add("s1", "CORNER SHOP", label=("Shopping", "manual", 1))
    settings.embedding_provider = "local"
    fake, _ = built_in()
    with fake, get_connection() as conn, trying({"embedding_provider": "ollama"}):
        embed.prepare_matching(conn)
    assert rows("SELECT model_version FROM embedding_meta") == [(settings.local_embedding_model,)]


class TestNoAiAndBack:
    """Matching goes off with the model. Its memory stays, and is used again as it was."""

    def off(self, client):
        client.put("/api/config/llm", json={"llm_provider": "none"})
        assert start() == "none"  # and a restart does not clear it
        assert rows("SELECT COUNT(*) FROM embedding_meta") == [(1,)]

    def back(self, client):
        # As Settings saves it: matching comes along as it was.
        return client.put("/api/config/llm", json={"llm_provider": "openai", "embedding_provider": "none"}).json()

    def matched_by(self, client, provider):
        start(llm_provider="ollama", embedding_provider=provider)
        add("s1", "CORNER SHOP", label=("Shopping", "manual", 1))
        assert client.post("/api/embeddings/generate", json={}).json() == {"embedded": 1}

    def test_the_built_in_one_comes_back_with_nothing_to_rebuild(self, client):
        fake, _ = built_in()
        with fake:
            self.matched_by(client, "local")
            self.off(client)
            saved = self.back(client)
            assert (saved["embedding_provider"], saved["embedding_model_changed"]) == ("local", False)
            # An answer given while it was off is not ready yet.
            client.put("/api/config/llm", json={"llm_provider": "none"})
            add("s2", "ANOTHER SHOP", label=("Shopping", "manual", 1))
            assert self.back(client)["embedding_model_changed"] is True

    def test_who_was_matched_by_ollama_gets_the_built_in_one(self, client):
        with ollama("qwen3.5:4b", NOMIC):
            self.matched_by(client, "ollama")
            self.off(client)
            saved = self.back(client)
        assert (saved["embedding_provider"], saved["embedding_model_changed"]) == ("local", True)


def test_vectors_of_another_size_are_never_searched():
    from finance_copilot.db.queries.embeddings import find_similar

    add_schema()
    settings.embedding_provider = "local"
    with get_connection() as conn:
        assert find_similar(conn, [0.1] * 384) == []
