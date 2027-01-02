"""Shared test isolation."""
from __future__ import annotations

import os
import random
import sqlite3
import sys
import tempfile
import threading
from importlib.machinery import ModuleSpec
from pathlib import Path
from types import ModuleType, SimpleNamespace

import pytest

# A checkout's own .env names the developer's AI provider and key. Set before anything imports
# finance_copilot.config, so no test depends on it or can call that provider.
os.environ["FC_IGNORE_DOTENV"] = "1"

_real_connect = sqlite3.connect
_TEMP_ROOT = Path(tempfile.gettempdir()).resolve()


def _only_temp_databases(database, *args, **kwargs):
    """Refuse any on-disk database outside the system temp folder.

    The default ledger (<repo>/data/finance.db) is the owner's real data: a
    background runner, a re-embed or a backup that opens it from a test would
    sort, reap or overwrite it. Every test path is under tmp, so anything else
    is a bug in the test, and it fails loudly instead of touching real data."""
    if isinstance(database, bytes):
        database = os.fsdecode(database)
    target = str(database)
    # "" is SQLite's anonymous temporary database: a private file it deletes on close.
    if target != "" and target != ":memory:" and not target.startswith("file::memory:"):
        raw = target[len("file:"):].split("?")[0] if target.startswith("file:") else target
        path = Path(raw).expanduser().resolve()
        if _TEMP_ROOT not in path.parents:
            raise AssertionError(
                f"a test tried to open {path}, which is outside {_TEMP_ROOT}. "
                "Tests must use tmp_path; the real ledger is never opened from a test."
            )
    return _real_connect(database, *args, **kwargs)


@pytest.fixture(autouse=True)
def _isolated_data_dir(tmp_path_factory, monkeypatch):
    """Point every path the app resolves from settings at a temp folder, and
    make opening anything outside the temp folder an error.

    The inline job runner (below) and background re-embeds open their own
    connection from settings.db_path, which in a dev checkout is the real
    <repo>/data/finance.db. Without this a route test would reap and run real
    sorting jobs on the owner's ledger with their configured model."""
    from finance_copilot.config import settings

    data_dir = tmp_path_factory.mktemp("data")
    monkeypatch.setenv("FC_DATA_DIR", str(data_dir))
    monkeypatch.setattr(settings, "data_dir", str(data_dir))
    monkeypatch.setattr(settings, "db_path", str(data_dir / "finance.db"))
    monkeypatch.setattr(sqlite3, "connect", _only_temp_databases)
    assert "FC_DATA_DIR" in os.environ


class _StandInEmbedder:
    def __init__(self, **_):
        pass

    def embed(self, texts):
        for text in texts:
            vector = random.Random(text)
            yield SimpleNamespace(tolist=lambda vector=vector: [vector.gauss(0, 1) for _ in range(384)])


@pytest.fixture(autouse=True)
def _isolate_llm_settings(monkeypatch):
    """PUT /api/config/llm applies the new model config onto the process-wide
    settings singleton. Snapshot those fields so a test that saves a config
    can't change which provider every later test runs against.

    The app starts with no model. The tests start with Ollama as the model chosen, which
    what most of them stand in for speaks. The built-in matcher is a stand-in, which
    downloads nothing and makes vectors that are alike only for the same text."""
    from finance_copilot.config import settings
    from finance_copilot.db.queries.app_settings import _LLM_KEYS
    from finance_copilot.pipeline import embed

    for key in _LLM_KEYS:
        monkeypatch.setattr(settings, key, getattr(settings, key))
    fastembed = ModuleType("fastembed")
    fastembed.__spec__ = ModuleSpec("fastembed", None)
    fastembed.TextEmbedding = _StandInEmbedder
    monkeypatch.setitem(sys.modules, "fastembed", fastembed)
    for name in ("_loaded", "_load_failed", "_not_here", "table_problem"):  # each test is a new process
        monkeypatch.setattr(embed, name, None)
    monkeypatch.setenv("LLM_PROVIDER", "ollama")
    # Nobody answers here: an Ollama running on the developer's computer is never asked.
    monkeypatch.setenv("OLLAMA_URL", "http://127.0.0.1:1")
    monkeypatch.setattr(settings, "ollama_url", "http://127.0.0.1:1")
    monkeypatch.setattr(settings, "llm_provider", "ollama")
    yield
    for thread in threading.enumerate():
        if thread.name == "embedding-refresh":  # it must not reach into the next test's ledger
            thread.join(10)


@pytest.fixture(autouse=True)
def _run_queued_jobs_inline(monkeypatch):
    """Queued sorting jobs run on the job runner's thread, which only the app's
    lifespan starts. Without it a route test would never see its job run, so
    waking the runner runs the oldest queued job right here instead: the same
    code path, deterministic and on the test's own thread."""
    from finance_copilot.api.routes.annotations import runner

    monkeypatch.setattr(runner, "wake", runner.run_one)
