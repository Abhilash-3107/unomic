"""Who picks the model: nobody but the person. A new ledger waits for the choice, and no
ledger that had a model before loses it or is asked again."""
from __future__ import annotations

import json
import sqlite3
from unittest.mock import MagicMock, patch

import httpx
import pytest
from fastapi.testclient import TestClient

from finance_copilot.config import Settings, settings
from finance_copilot.db.connection import get_connection, init_db
from finance_copilot.db.lifecycle import reconcile_database
from finance_copilot.db.queries import annotations, app_settings
from finance_copilot.db.queries.app_settings import (
    apply_llm_config,
    ensure_model_defaults,
    model_chosen,
    set_llm_config,
)
from finance_copilot.main import app
from finance_copilot.pipeline.embed import matching_unavailable_reason
from finance_copilot.pipeline.pairing import pair_transfers

real_matching = app_settings._built_in_matching  # conftest.py replaces it for each test
FASTEMBED = "finance_copilot.pipeline.embed.local_embeddings_installed"


@pytest.fixture(autouse=True)
def as_installed(monkeypatch):
    """The settings of a process that was given none, whatever the shell running the tests has."""
    monkeypatch.setattr(app_settings, "_built_in_matching", real_matching)
    for name in ("LLM_PROVIDER", "EMBEDDING_PROVIDER", "FC_DEMO_MODE", "DEMO_MODE"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr(settings, "llm_provider", Settings().llm_provider)
    monkeypatch.setattr(settings, "embedding_provider", Settings().embedding_provider)


@pytest.fixture
def conn():
    c = sqlite3.connect(":memory:")
    c.row_factory = sqlite3.Row
    init_db(c)
    yield c
    c.close()


@pytest.fixture
def no_probe():
    with patch("httpx.get") as get:
        yield get
    get.assert_not_called()


def stored(conn, key="llm_provider"):
    row = conn.execute("SELECT value FROM app_settings WHERE key = ?", (key,)).fetchone()
    return row[0] if row else None


def add_statement(conn):
    conn.execute("INSERT INTO statements (id, bank_name, parser_version, statement_month) "
                 "VALUES ('s1', 'kotak', '1', '2026-10')")
    conn.execute("INSERT INTO transactions (id, statement_id, txn_date, raw_description, amount, debit_credit) "
                 "VALUES ('t1', 's1', '2026-10-01', 'CORNER SHOP', 100, 'debit')")


class TestANewLedger:
    def test_no_model_is_picked_even_with_ollama_running(self, conn, no_probe):
        ensure_model_defaults(conn)
        apply_llm_config(conn)
        assert stored(conn) is None
        assert model_chosen(conn) is False
        assert settings.llm_provider == "none"

    def test_still_waits_after_a_restart_with_a_statement_nobody_chose_a_model_for(self, conn, no_probe):
        # An assistant can add one, and so can the sample data.
        ensure_model_defaults(conn)
        add_statement(conn)
        ensure_model_defaults(conn)
        apply_llm_config(conn)
        assert model_chosen(conn) is False
        assert settings.llm_provider == "none"

    def test_a_setting_that_is_not_the_choice_does_not_count_as_one(self, conn):
        ensure_model_defaults(conn)
        set_llm_config(conn, {"ollama_model": "another", "embedding_provider": "none"})
        assert model_chosen(conn) is False
        assert settings.llm_provider == "none"

    @pytest.mark.parametrize("provider", ["ollama", "openai", "local", "none"])
    def test_any_choice_counts_none_too(self, conn, provider):
        ensure_model_defaults(conn)
        set_llm_config(conn, {"llm_provider": provider})
        assert model_chosen(conn) is True
        assert settings.llm_provider == provider

    def test_matching_waits_with_it(self, conn, monkeypatch):
        ensure_model_defaults(conn)
        apply_llm_config(conn)
        assert stored(conn, "embedding_provider") is None
        assert settings.embedding_provider == "none"


NOMIC = "nomic-embed-text:latest"


def ollama_with(*models):
    return patch("httpx.get", return_value=MagicMock(json=lambda: {"models": [{"name": m} for m in models]}))


class TestMatchingFollowsTheChoice:
    """No AI is no model at all. Any model brings matching, with nothing to set up."""

    def matching(self, conn, **values):
        set_llm_config(conn, values)
        assert settings.embedding_provider == stored(conn, "embedding_provider")
        return settings.embedding_provider

    @pytest.fixture(autouse=True)
    def new(self, conn):
        ensure_model_defaults(conn)
        apply_llm_config(conn)

    def test_none_is_no_matching_either(self, conn, no_probe):
        assert self.matching(conn, llm_provider="none") == "none"

    @pytest.mark.parametrize("provider", ["ollama", "openai", "local"])
    def test_any_model_brings_the_built_in_matching(self, conn, no_probe, provider):
        with patch(FASTEMBED, return_value=True):
            assert self.matching(conn, llm_provider=provider) == "local"

    @pytest.mark.parametrize(("models", "expected"), [
        ([NOMIC], "ollama"), (["qwen3.5:4b"], "local"), ([], "local"),
        (["nomic-embed-text:v1.5"], "local")])
    def test_without_the_built_in_one_ollama_only_with_its_model(self, conn, models, expected):
        with patch(FASTEMBED, return_value=False), ollama_with(*models):
            assert self.matching(conn, llm_provider="ollama") == expected

    def test_without_either_it_cannot_run_and_says_why(self, conn):
        with patch(FASTEMBED, return_value=False), patch("httpx.get", side_effect=ConnectionError):
            assert self.matching(conn, llm_provider="openai") == "local"
            assert "Python version" in matching_unavailable_reason()

    def test_to_none_and_back_in_settings(self, conn):
        # The form sends every field, so matching comes along as it was.
        with patch(FASTEMBED, return_value=True):
            assert self.matching(conn, llm_provider="ollama", embedding_provider="none") == "local"
            assert self.matching(conn, llm_provider="none", embedding_provider="local") == "none"
            assert self.matching(conn, llm_provider="openai", embedding_provider="none") == "local"

    @pytest.mark.parametrize("on", ["ollama", "local"])
    def test_matching_that_is_on_is_left_alone(self, conn, on):
        with patch(FASTEMBED, return_value=True):
            self.matching(conn, llm_provider="ollama")
            assert self.matching(conn, llm_provider="ollama", embedding_provider=on) == on
            assert self.matching(conn, llm_provider="openai", embedding_provider=on) == on

    def test_a_model_chosen_while_it_is_off_turns_the_built_in_one_on(self, conn):
        with patch(FASTEMBED, return_value=True):
            self.matching(conn, llm_provider="ollama", embedding_provider="ollama")
            assert self.matching(conn, llm_provider="ollama", embedding_provider="none") == "none"
            assert self.matching(conn, llm_provider="openai", embedding_provider="none") == "local"

    def test_a_save_that_chooses_no_ai_turns_it_off_whatever_else_it_says(self, conn):
        assert self.matching(conn, llm_provider="none", embedding_provider="local") == "none"
        self.matching(conn, llm_provider="ollama", embedding_provider="none")
        set_llm_config(conn, {"embedding_provider": "none"})
        assert self.matching(conn, llm_provider="none", embedding_provider="local") == "none"

    def test_set_by_hand_while_there_is_no_model(self, conn):
        self.matching(conn, llm_provider="none")
        assert self.matching(conn, llm_provider="none", embedding_provider="local") == "local"
        assert self.matching(conn, llm_provider="openai", embedding_provider="local") == "local"


@pytest.mark.parametrize(("provider", "matching"), [("none", "ollama"), ("none", "local"), ("ollama", "ollama")])
def test_an_existing_user_keeps_both_settings_until_they_change_the_model(conn, no_probe, provider, matching):
    conn.executemany("INSERT INTO app_settings (key, value) VALUES (?, ?)",
                     [("llm_provider", provider), ("embedding_provider", matching)])
    ensure_model_defaults(conn)
    apply_llm_config(conn)
    # Saving something else sends both along.
    set_llm_config(conn, {"llm_provider": provider, "embedding_provider": matching, "ollama_model": "other"})
    assert (settings.llm_provider, settings.embedding_provider) == (provider, matching)
    set_llm_config(conn, {"llm_provider": "openai"})
    assert settings.embedding_provider == matching


class TestTheEnvironment:
    @pytest.mark.parametrize("provider", ["ollama", "openai", "none"])
    def test_a_provider_it_names_is_the_choice(self, conn, monkeypatch, no_probe, provider):
        monkeypatch.setenv("LLM_PROVIDER", provider)
        monkeypatch.setattr(settings, "llm_provider", provider)
        ensure_model_defaults(conn)
        apply_llm_config(conn)
        assert model_chosen(conn) is True
        assert settings.llm_provider == provider
        assert stored(conn) is None, "the environment stays in charge"

    def test_an_empty_one_is_no_choice(self, conn, monkeypatch):
        monkeypatch.setenv("LLM_PROVIDER", "")
        monkeypatch.setattr(settings, "llm_provider", "")
        ensure_model_defaults(conn)
        apply_llm_config(conn)
        assert model_chosen(conn) is False
        assert settings.llm_provider == "none"

    def test_the_hosted_demo_is_never_asked(self, conn, monkeypatch):
        monkeypatch.setattr(settings, "demo_mode", True)
        ensure_model_defaults(conn)
        assert model_chosen(conn) is True


class TestALedgerFromBefore:
    @pytest.mark.parametrize("provider", ["ollama", "none", "openai", "local"])
    def test_what_it_stored_stays_with_or_without_a_statement(self, conn, no_probe, provider):
        # 0.1.2 to 0.10.0 stored one at their first start, before anything was added.
        conn.execute("INSERT INTO app_settings (key, value) VALUES ('llm_provider', ?)", (provider,))
        ensure_model_defaults(conn)
        apply_llm_config(conn)
        assert model_chosen(conn) is True
        assert settings.llm_provider == provider
        assert stored(conn, "embedding_provider") is None, "matching stays as it was too"

    @pytest.mark.parametrize(("models", "provider", "matching"), [
        ([NOMIC], "ollama", "ollama"), ([], "ollama", "local"), (None, "none", "local")])
    def test_statements_and_nothing_stored_settle_as_they_used_to(self, conn, models, provider, matching):
        # Such as one whose provider came from an environment that no longer names it.
        add_statement(conn)
        answer = patch("httpx.get", side_effect=ConnectionError) if models is None else ollama_with(*models)
        with answer, patch(FASTEMBED, return_value=True):
            ensure_model_defaults(conn)
        assert (stored(conn), stored(conn, "embedding_provider")) == (provider, matching)
        assert model_chosen(conn) is True


class TestTheApp:
    """The whole app on a ledger file, as a start, a backup and a wipe leave it."""

    @pytest.fixture
    def client(self):
        with patch("finance_copilot.api.routes.embeddings.refresh_stale_embeddings_in_background"):
            with TestClient(app, base_url="http://127.0.0.1") as c:
                yield c

    def chosen(self, client):
        config = client.get("/api/config").json()
        return config["model_chosen"], config["ai_active"]

    def test_says_when_a_choice_is_made(self, client):
        assert self.chosen(client) == (False, False)
        assert client.put("/api/config", json={"dev_mode": False}).json()["model_chosen"] is False
        client.put("/api/config/llm", json={"llm_provider": "none"})
        assert self.chosen(client) == (True, False)

    def test_a_backup_brings_its_choice_and_its_model(self, client):
        client.put("/api/config/llm", json={"llm_provider": "ollama", "ollama_model": "mine"})
        backup = client.get("/api/data/backup").content
        client.post("/api/data/delete-all")
        assert self.chosen(client) == (False, False)
        restored = client.post("/api/data/restore", files={"file": ("b.db", backup)})
        assert restored.status_code == 200, restored.text
        assert self.chosen(client) == (True, True)
        assert client.get("/api/config/llm").json()["ollama_model"] == "mine"

    def test_deleting_everything_asks_again(self, client):
        client.put("/api/config/llm", json={"llm_provider": "ollama", "embedding_provider": "ollama"})
        assert client.post("/api/data/delete-all").status_code == 200
        assert self.chosen(client) == (False, False)
        assert settings.embedding_provider == "none"
        with get_connection() as conn:
            reconcile_database(conn)
        assert self.chosen(client) == (False, False)

    def test_the_first_model_leaves_matching_ready_for_its_vectors(self, client):
        with patch(FASTEMBED, return_value=True):
            saved = client.put("/api/config/llm", json={"llm_provider": "openai"}).json()
        assert saved["embedding_provider"] == "local"
        with get_connection() as conn:
            size = conn.execute("SELECT sql FROM sqlite_master WHERE name = 'vec_items'").fetchone()
            assert size is None or "FLOAT[384]" in size[0]

    def test_none_asks_for_no_rebuild(self, client):
        client.put("/api/config/llm", json={"llm_provider": "ollama", "embedding_provider": "local"})
        saved = client.put("/api/config/llm", json={"llm_provider": "none"}).json()
        assert (saved["embedding_provider"], saved["embedding_model_changed"]) == ("none", False)


def rows(sql, *args):
    with get_connection() as conn:
        return [tuple(r) for r in conn.execute(sql, args)]


class TestWhatIsAddedBeforeTheChoice:
    """It is added and nothing in it is categorised, not by a rule either, until a model or
    none is chosen. Then it starts by itself."""

    @pytest.fixture
    def client(self):
        # Not started: the runner takes its one step when it is woken (conftest.py).
        with get_connection() as conn:
            reconcile_database(conn)
        return TestClient(app, base_url="http://127.0.0.1")

    @pytest.fixture
    def no_model(self):
        with patch("httpx.post") as post, patch("httpx.Client.send") as send:
            yield
        post.assert_not_called()
        send.assert_not_called()

    def add(self):
        from finance_copilot.pipeline.intake import landed

        with get_connection() as conn:
            conn.execute("INSERT INTO accounts (id, bank_name) VALUES ('a1', 'kotak')")
            conn.execute("INSERT INTO statements (id, bank_name, parser_version, statement_month, account_id) "
                         "VALUES ('s1', 'kotak', '1', '2026-10', 'a1')")
            conn.executemany(
                "INSERT INTO transactions (id, statement_id, txn_date, raw_description, amount, debit_credit, "
                "counterparty_key) VALUES (?, 's1', ?, ?, 100, 'debit', ?)",
                [("atm", "2026-10-01", "ATM CASH WITHDRAWAL", None),
                 ("shop", "2026-10-02", "UPI/CORNER BOOKS/123", "corner books"),
                 ("other", "2026-10-03", "UPI/UNHEARD OF/456", "unheard of")])
            conn.commit()
            statement = MagicMock(id="s1", notices=[], rows_in_file=3, rows_added=3, account_is_new=True,
                                  transfers_paired=0)
            statement.model_dump.return_value = dict(conn.execute("SELECT * FROM statements").fetchone())
            with patch("finance_copilot.pipeline.intake.check_continuity", return_value=[]), \
                    patch("finance_copilot.pipeline.intake.check_description_formats", return_value=[]):
                return landed(conn, statement)["sorting_job_id"]

    def status(self, client, job):
        return client.get(f"/api/annotations/jobs/{job}").json()["status"]

    def test_waits_even_for_the_rules_and_starts_once_chosen(self, client, no_model):
        job = self.add()
        assert self.status(client, job) == "queued"
        assert rows("SELECT * FROM annotations") == []
        client.put("/api/config/llm", json={"ollama_model": "another"})  # not the choice
        assert self.status(client, job) == "queued"
        client.put("/api/config/llm", json={"llm_provider": "none"})
        assert self.status(client, job) == "completed"
        assert rows("SELECT transaction_id FROM annotations WHERE transaction_id = 'atm'") == [("atm",)]

    def test_a_person_and_the_persons_own_name_wait_for_it_too(self, client, no_model):
        job = self.add()
        with get_connection() as conn:
            conn.execute("UPDATE transactions SET counterparty_key = 'KIRAN SAMPLE' WHERE id = 'other'")
            conn.commit()
        friend = client.post("/api/people", json={"name": "Corner", "upi": "corner bo", "relationship": "Friend"}).json()
        you = client.put("/api/config/you", json={"name": "Kiran", "bank_name": "Kiran Sample"}).json()
        assert you["updated"] == 0
        # Changed while it waits: it is the person as they are then that counts.
        client.patch(f"/api/people/{friend['id']}", json={"relationship": "Brother"})
        assert rows("SELECT * FROM annotations") == []
        client.put("/api/config/llm", json={"llm_provider": "none"})
        assert self.status(client, job) == "completed"
        found = rows("SELECT transaction_id, category, subcategory, confidence < 0.7 FROM annotations "
                     "WHERE transaction_id != 'atm' ORDER BY transaction_id")
        assert found == [("other", "Self Transfers", "Self Transfer", 1), ("shop", "Transfers", "Family", 0)]
        with get_connection() as conn:
            assert annotations.waiting_ids(conn, 0.0, ["other"]) == {"other"}  # it is asked in Check

    def test_waits_through_a_restart_and_starts_after_one(self, client, no_model):
        from finance_copilot.api.routes.annotations import runner

        job = self.add()
        with get_connection() as conn:
            reconcile_database(conn)
        assert runner.run_one() is False
        assert self.status(client, job) == "queued"
        with get_connection() as conn:  # chosen, and the app closed before it could start
            set_llm_config(conn, {"llm_provider": "none"})
            conn.commit()
            reconcile_database(conn)
        assert runner.run_one() is True
        assert self.status(client, job) == "completed"

    KEYS = {"llm_provider": "openai", "llm_base_url": "https://one.example/v1", "llm_model": "m"}

    def service(self, right="sk-the-right-one", lists=("m",)):
        """An online service that knows one key, in place of every request the app sends."""
        def answer(request):
            sent = request.headers.get("authorization", "")
            if sent != f"Bearer {right}":
                return httpx.Response(401, json={"error": f"no such key: {sent}"}, request=request)
            if request.url.path.endswith("/models"):
                return httpx.Response(200, json={"data": [{"id": m} for m in lists]}, request=request)
            label = {"category": "Shopping", "subcategory": None, "merchant": None, "tags": [], "confidence": 0.95}
            return httpx.Response(200, json={"choices": [{"message": {"content": json.dumps(label)}}]}, request=request)

        return patch("httpx.HTTPTransport.handle_request", side_effect=answer)

    def test_a_wrong_key_is_only_tried_and_the_right_one_gets_the_statement(self, client, caplog):
        caplog.set_level("DEBUG")
        job, settings_before = self.add(), rows("SELECT * FROM app_settings")
        with self.service(), patch(FASTEMBED, return_value=False):
            found = client.post("/api/config/llm/test", json={**self.KEYS, "llm_api_key": "sk-a-wrong-one"}).json()
            assert (found["ok"], found["key_refused"]) == (False, True)
            assert self.status(client, job) == "queued"
            assert rows("SELECT * FROM annotations") == []
            assert rows("SELECT * FROM app_settings") == settings_before
            assert (settings.llm_provider, settings.llm_api_key) == ("none", "")
            assert "sk-a-wrong-one" not in caplog.text + json.dumps(found)

            right = {**self.KEYS, "llm_api_key": "sk-the-right-one"}
            assert client.post("/api/config/llm/test", json=right).json()["ok"] is True
            assert self.status(client, job) == "queued"
            client.put("/api/config/llm", json=right)
        assert self.status(client, job) == "completed"
        assert rows("SELECT source FROM annotations WHERE transaction_id = 'other'") == [("llm",)]
        assert "sk-the-right-one" not in caplog.text

    def test_a_key_that_only_categorising_needs_is_refused_too(self, client):
        # Some services list their models to anyone.
        def answer(request):
            listed = request.url.path.endswith("/models")
            return httpx.Response(200 if listed else 401, json={"data": []}, request=request)

        with patch("httpx.HTTPTransport.handle_request", side_effect=answer):
            found = client.post("/api/config/llm/test", json={**self.KEYS, "llm_api_key": "sk-a-wrong-one"}).json()
        assert (found["ok"], found["key_refused"]) == (False, True)

    def test_trying_another_address_does_not_send_it_the_saved_key(self, client):
        client.put("/api/config/llm", json={**self.KEYS, "llm_api_key": "sk-the-right-one"})
        with self.service() as sent:
            assert client.post("/api/config/llm/test", json=self.KEYS).json()["ok"] is True
            sent.reset_mock()
            client.post("/api/config/llm/test", json={**self.KEYS, "llm_base_url": "https://two.example/v1"})
        assert sent.call_args_list
        assert not any("authorization" in call.args[0].headers for call in sent.call_args_list)

    def test_what_cannot_be_saved_cannot_be_tried(self, client):
        assert client.post("/api/config/llm/test", json={"llm_provider": "other"}).status_code == 422

    def test_does_not_stand_in_the_way_meanwhile(self, client):
        self.add()
        assert client.get("/api/annotations/jobs?active=1").json() == []
        backup = client.get("/api/data/backup").content
        assert client.post("/api/data/restore", files={"file": ("b.db", backup)}).status_code == 200
        assert client.post("/api/data/delete-all").status_code == 200

    def test_rebuilding_matching_is_not_taken_for_it(self, client):
        job = self.add()
        started = client.post("/api/embeddings/reembed").json()
        assert (started["kind"], started["job_id"] != job) == ("reembed", True)

    def test_asking_for_it_says_to_choose_first(self, client):
        self.add()
        for route in ("/api/annotations/auto-annotate/jobs", "/api/annotations/auto-annotate"):
            refused = client.post(route, json={"statement_id": "s1"})
            assert refused.status_code == 409
            assert "until you choose" in refused.json()["detail"]
        assert rows("SELECT * FROM annotations") == []

    def test_transfers_between_accounts_are_paired_then_too(self, client, no_model):
        with get_connection() as conn:
            conn.executemany("INSERT INTO accounts (id, bank_name) VALUES (?, 'kotak')", [("a1",), ("a2",)])
            conn.executemany("INSERT INTO statements (id, bank_name, parser_version, statement_month, account_id) "
                             "VALUES (?, 'kotak', '1', '2026-10', ?)", [("s1", "a1"), ("s2", "a2")])
            conn.executemany(
                "INSERT INTO transactions (id, statement_id, txn_date, raw_description, amount, debit_credit) "
                "VALUES (?, ?, '2026-10-01', 'SELF TRANSFER', 500, ?)", [("out", "s1", "debit"), ("in", "s2", "credit")])
            conn.commit()
            assert pair_transfers(conn) == []
        client.put("/api/config/llm", json={"llm_provider": "none"})
        assert len(rows("SELECT * FROM transaction_links")) == 1

    def test_no_ai_still_uses_the_rules_and_remembered_payees_as_a_model_would(self, client, no_model):
        self.add()
        with get_connection() as conn:
            conn.execute("INSERT INTO statements (id, bank_name, parser_version, statement_month, account_id) "
                         "VALUES ('s0', 'kotak', '1', '2026-09', 'a1')")
            conn.execute("INSERT INTO transactions (id, statement_id, txn_date, raw_description, amount, debit_credit, "
                         "counterparty_key) VALUES ('before', 's0', '2026-09-02', 'UPI/CORNER BOOKS/99', 100, 'debit', "
                         "'corner books')")
            conn.execute("INSERT INTO annotations (id, transaction_id, category, source, confidence) "
                         "VALUES ('n0', 'before', 'Education', 'manual', 1)")
            conn.execute("INSERT INTO user_rules (id, pattern, category_id) SELECT 'r1', 'unheard', id FROM categories "
                         "WHERE name = 'Shopping' AND parent_id IS NULL")
            conn.commit()
        client.put("/api/config/llm", json={"llm_provider": "none"})
        found = dict(rows("SELECT transaction_id, category || ' by ' || source FROM annotations WHERE id != 'n0'"))
        assert found == {
            "atm": found["atm"], "shop": "Education by learned_rule", "other": "Shopping by user_rule"}
        assert found["atm"].endswith(" by rule")
        assert settings.embedding_provider == "none"

    def test_later_statements_use_the_saved_choice_and_a_switch_leaves_them_alone(self, client, no_model):
        client.put("/api/config/llm", json={"llm_provider": "none"})
        with get_connection() as conn:
            reconcile_database(conn)
        assert self.status(client, self.add()) == "completed"
        before = rows("SELECT * FROM annotations ORDER BY id")
        jobs = rows("SELECT id, status FROM annotation_jobs")
        client.put("/api/config/llm", json={"llm_provider": "ollama", "embedding_provider": "none"})
        assert rows("SELECT * FROM annotations ORDER BY id") == before
        assert rows("SELECT id, status FROM annotation_jobs") == jobs
