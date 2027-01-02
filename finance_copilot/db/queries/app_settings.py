"""Read/write helpers for runtime app settings (the app_settings key-value table).

These are settings the UI can toggle at runtime and the backend reads live - unlike
finance_copilot.config.Settings, which is process-static env/.env config. The env value (e.g.
DEV_MODE) only seeds the initial default the first time a key is read.
"""
from __future__ import annotations

import logging
import sqlite3

from finance_copilot.config import Settings, settings

logger = logging.getLogger(__name__)

_DEV_MODE_KEY = "dev_mode"
_CONFIDENCE_THRESHOLD_KEY = "confidence_threshold"
# On a ledger that was new when the app first opened it and has to be asked for its model.
_WAITING_KEY = "model_choice_waiting"
# Matching was moved off an Ollama without its model (mend_matching).
_MENDED_KEY = "matching_mended"
# Who the user is: what to call them, and their full name as the bank prints it.
_YOU_KEYS = {"name": "your_name", "bank_name": "your_bank_name"}

# BYOM: LLM provider config the user edits at runtime (Settings › Model),
# stored here and applied onto the process-static `settings` so the pipeline reads
# it live. Each maps to a field on finance_copilot.config.Settings. api_key is stored but never
# returned to the client (see get_llm_config).
_LLM_KEYS = (
    "llm_provider",
    "ollama_url",
    "ollama_model",
    "llm_base_url",
    "llm_model",
    "llm_api_key",
    "embedding_provider",
    "local_embedding_model",
    "local_llm_model",
)


def _get(conn: sqlite3.Connection, key: str) -> str | None:
    row = conn.execute("SELECT value FROM app_settings WHERE key = ?", (key,)).fetchone()
    return row[0] if row else None


def _set(conn: sqlite3.Connection, key: str, value: str) -> None:
    conn.execute(
        """
        INSERT INTO app_settings (key, value, updated_at)
        VALUES (?, ?, datetime('now'))
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
        """,
        (key, value),
    )


def get_dev_mode(conn: sqlite3.Connection) -> bool:
    """Current dev_mode, falling back to the DEV_MODE env default when unset."""
    stored = _get(conn, _DEV_MODE_KEY)
    if stored is None:
        return settings.dev_mode
    return stored == "true"


def set_dev_mode(conn: sqlite3.Connection, enabled: bool) -> None:
    """Persist dev_mode. Caller commits."""
    _set(conn, _DEV_MODE_KEY, "true" if enabled else "false")


def get_confidence_threshold(conn: sqlite3.Connection) -> float:
    """Current review-bar threshold, falling back to the config default when unset.

    This is the read-time gate the review queue and the dev-mode summary apply, so
    the user can tune "what needs review" from the UI without re-running the
    pipeline (stored per-annotation confidence is unchanged; only the cutoff moves).
    """
    stored = _get(conn, _CONFIDENCE_THRESHOLD_KEY)
    if stored is None:
        return settings.confidence_threshold
    try:
        return float(stored)
    except ValueError:
        return settings.confidence_threshold


def set_confidence_threshold(conn: sqlite3.Connection, value: float) -> None:
    """Persist the review-bar threshold, clamped to [0, 1]. Caller commits."""
    clamped = max(0.0, min(1.0, float(value)))
    _set(conn, _CONFIDENCE_THRESHOLD_KEY, repr(clamped))


def get_you(conn: sqlite3.Connection) -> dict[str, str]:
    """{name, bank_name}, each empty until the user gives it."""
    return {field: _get(conn, key) or "" for field, key in _YOU_KEYS.items()}


def set_you(conn: sqlite3.Connection, *, name: str | None = None, bank_name: str | None = None) -> None:
    """Keep the user's name; one that is None stays as it is, an empty one is taken away.
    Caller commits."""
    for field, value in (("name", name), ("bank_name", bank_name)):
        if value is not None:
            _set(conn, _YOU_KEYS[field], value)


def get_llm_config(conn: sqlite3.Connection, include_secret: bool = False) -> dict:
    """Effective LLM config: stored runtime overrides falling back to the env/config
    defaults. api_key is redacted to a boolean flag unless include_secret is set (it
    must never be returned to the client)."""
    cfg = {key: (_get(conn, key) if _get(conn, key) is not None else getattr(settings, key)) for key in _LLM_KEYS}
    if not include_secret:
        cfg["llm_api_key_set"] = bool(cfg.pop("llm_api_key", ""))
    return cfg


def remove_llm_key(conn: sqlite3.Connection) -> None:
    """Forget the API key, stored and live. Stored as "" so that a key in the environment
    does not come back. Caller commits."""
    _set(conn, "llm_api_key", "")
    settings.llm_api_key = ""


def llm_config_with(conn: sqlite3.Connection, values: dict) -> dict:
    """The settings as they would be with `values`, key included and nothing stored. The saved
    key belongs to the address it was saved for and does not go to another."""
    from finance_copilot.model_config import origin

    now = get_llm_config(conn, include_secret=True)
    after = {**now, **{k: v for k, v in values.items() if v is not None}}
    if not values.get("llm_api_key"):
        moved = origin(after["llm_base_url"]) != origin(now["llm_base_url"])
        after["llm_api_key"] = "" if moved else now["llm_api_key"]
    return after


def set_llm_config(conn: sqlite3.Connection, values: dict) -> None:
    """Persist LLM config overrides and apply them onto the live settings singleton.

    Only keys present in `values` are changed. An empty api_key value is ignored
    (the UI sends it blank to mean 'leave the stored key untouched'); pass the
    sentinel '' via a dedicated clear action if you need to wipe it. Matching follows a
    change of provider (matching_after)."""
    values = {**values, **matching_after(conn, values)}
    for key in _LLM_KEYS:
        if key not in values or values[key] is None:
            continue
        val = values[key]
        if key == "llm_api_key" and val == "":
            continue  # blank = keep existing key
        _set(conn, key, val)
    apply_llm_config(conn)


def model_chosen(conn: sqlite3.Connection) -> bool:
    """Whether someone decided which model categorises, "none" included: in the app, or in
    the environment. Until then nothing is categorised, whoever adds a statement, and the
    app opens on the first-run page. The shared demo is never asked."""
    return settings.demo_mode or _get(conn, "llm_provider") is not None or bool(_from_env("llm_provider"))


def choice_waited_for(conn: sqlite3.Connection) -> bool:
    """Whether this ledger was new to the app and what waited for the choice has not been
    let through yet (api/routes/annotations.py, _run_next_queued_job)."""
    return _get(conn, _WAITING_KEY) is not None


def clear_choice_waited_for(conn: sqlite3.Connection) -> None:
    """Caller commits."""
    conn.execute("DELETE FROM app_settings WHERE key = ?", (_WAITING_KEY,))


def _from_env(key: str) -> str:
    """The setting as the environment (or a checkout's .env) gives it, "" when it does not.
    Read afresh: the live `settings` also carry what the ledger stored."""
    given = Settings()
    return getattr(given, key) if key in given.model_fields_set else ""


def _built_in_matching() -> str:
    """Matching nobody has to set up: the built-in one. Where it cannot be installed, Ollama's,
    if its model for it is really there. With neither it stays the built-in one, which is off
    and says why (matching_unavailable_reason)."""
    from finance_copilot.pipeline.embed import (
        has_matching_model,
        local_embeddings_installed,
        ollama_models,
    )

    return "ollama" if not local_embeddings_installed() and has_matching_model(ollama_models()) else "local"


def _ollama_as_before(conn: sqlite3.Connection) -> str | None:
    """"ollama" when what was matched before was matched by it and it still has the model, so
    nothing has to be built again."""
    from finance_copilot.pipeline.embed import has_matching_model, ollama_models

    its = conn.execute("SELECT 1 FROM embedding_meta WHERE model_version = ? LIMIT 1",
                       (settings.ollama_embedding_model,)).fetchone()
    return "ollama" if its and has_matching_model(ollama_models()) else None


def matching_after(conn: sqlite3.Connection, values: dict) -> dict:
    """What saving `values` does to matching, {} when nothing. No AI means no model at all,
    so matching goes off with it. A model chosen while it is off turns it on: the built-in one,
    or Ollama's where it did the matching before and still can. Matching that
    is on is left as it is, and so is one that `values` change themselves, except by a save
    that chooses no AI."""
    now = get_llm_config(conn)
    provider, given = values.get("llm_provider"), values.get("embedding_provider")
    if provider is None or (model_chosen(conn) and provider == now["llm_provider"]):
        return {}
    if provider == "none":
        return {"embedding_provider": "none"}
    if given not in (None, now["embedding_provider"]) or now["embedding_provider"] != "none":
        return {}
    return {"embedding_provider": _from_env("embedding_provider") or _ollama_as_before(conn) or _built_in_matching()}


def ensure_model_defaults(conn: sqlite3.Connection) -> None:
    """What a ledger with no stored provider starts with. Caller commits.

    A new one waits for the person's choice, and is marked as waiting: it can gain
    transactions before the choice (the sample data, an assistant) and must then not pass
    for an old one.

    An old one, with transactions and no mark, had a model without storing which. It is
    settled once, as it always was: Ollama when it answers, else none.
    """
    if _get(conn, "llm_provider") is not None:
        return
    from_env = _from_env("llm_provider")
    matching_set = _get(conn, "embedding_provider") is not None or bool(_from_env("embedding_provider"))
    if choice_waited_for(conn) or conn.execute("SELECT 1 FROM transactions LIMIT 1").fetchone() is None:
        if not from_env:
            _set(conn, _WAITING_KEY, "true")
        elif not matching_set:
            _set(conn, "embedding_provider", "none" if from_env == "none" else _built_in_matching())
        return
    if from_env:
        return  # the environment stays in charge; store nothing
    from finance_copilot.pipeline.embed import has_matching_model, ollama_models

    models = ollama_models()
    _set(conn, "llm_provider", "none" if models is None else "ollama")
    if not matching_set:
        _set(conn, "embedding_provider", "ollama" if has_matching_model(models) else _built_in_matching())


def mend_matching(conn: sqlite3.Connection) -> None:
    """Move matching from Ollama to the built-in matcher where it cannot have worked. At the
    start of the app, with the stored settings live. Caller commits.

    Either Ollama answers and does not have the model, which is mended once: who goes back to
    Ollama by hand stays there. Or it does not answer, nobody ever chose it, it is not what
    categorises either and nothing was ever matched with it. Any other Ollama that does not
    answer may only be stopped, and is left alone, as is what the environment names, and
    someone with no AI model."""
    from finance_copilot.db.queries.embeddings import has_embeddings
    from finance_copilot.pipeline.embed import (
        EmbeddingsUnavailable,
        get_embedding_single,
        has_matching_model,
        local_embeddings_installed,
        ollama_models,
    )

    if settings.embedding_provider != "ollama" or settings.llm_provider == "none" \
            or _from_env("embedding_provider") or not local_embeddings_installed():
        return
    models = ollama_models()
    if models is None:
        if settings.llm_provider == "ollama" or _get(conn, "embedding_provider") is not None or has_embeddings(conn):
            return
    else:
        if has_matching_model(models) or _get(conn, _MENDED_KEY) is not None:
            return
        try:  # the list says no; only Ollama refusing the model itself settles it
            get_embedding_single("matching", timeout=5.0)
            return
        except EmbeddingsUnavailable:
            pass
        except Exception:
            return
        _set(conn, _MENDED_KEY, "true")
    _set(conn, "embedding_provider", "local")
    settings.embedding_provider = "local"
    logger.info("matching now uses the built-in matcher, as Ollama could not do it")


# The order for taking model settings away: the key before the address it belongs to.
KEY_FIRST = ("llm_api_key", *(key for key in _LLM_KEYS if key != "llm_api_key"))


def apply_llm_config(conn: sqlite3.Connection) -> None:
    """Copy stored LLM overrides onto the process-static `settings` so the pipeline
    (which reads the singleton) uses the user's runtime choices. Called on write and
    at app startup. With no choice made, no model is used."""
    # A key that was removed goes before the address changes under a request.
    keys = KEY_FIRST if _get(conn, "llm_api_key") == "" else _LLM_KEYS
    for key in keys:
        stored = _get(conn, key)
        if stored is not None:
            setattr(settings, key, stored)
    if not model_chosen(conn):
        settings.llm_provider = "none"
        if _get(conn, "embedding_provider") is None and not _from_env("embedding_provider"):
            settings.embedding_provider = "none"
