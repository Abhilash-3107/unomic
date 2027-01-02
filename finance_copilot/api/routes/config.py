"""Client-facing config: runtime, UI-toggleable flags the UI reads and writes."""
from __future__ import annotations

import sqlite3

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from finance_copilot.actions.registry import clean_text
from finance_copilot.api.deps import get_db
from finance_copilot.config import settings, trying
from finance_copilot.db.connection import write_transaction
from finance_copilot.db.queries.app_settings import (
    apply_llm_config,
    get_confidence_threshold,
    get_dev_mode,
    get_llm_config,
    get_you,
    llm_config_with,
    model_chosen,
    remove_llm_key,
    set_confidence_threshold,
    set_dev_mode,
    set_llm_config,
    set_you,
)
from finance_copilot.model_config import choice_problem, origin
from finance_copilot.pipeline import embed
from finance_copilot.pipeline.annotate import apply_own_name

router = APIRouter()

class ConfigPatch(BaseModel):
    dev_mode: bool | None = None
    confidence_threshold: float | None = Field(default=None, ge=0.0, le=1.0)


def _flags(conn: sqlite3.Connection) -> dict:
    return {
        "dev_mode": get_dev_mode(conn),
        "confidence_threshold": get_confidence_threshold(conn),
        # A model is configured, so a sorting run can ask it; with provider
        # "none" a run only applies rules and history.
        "ai_active": settings.llm_provider != "none",
        "model_chosen": model_chosen(conn),
    }


@router.get("")
def get_config(conn: sqlite3.Connection = Depends(get_db)):
    """Flags the frontend reads on startup. dev_mode gates the review-queue trace
    panel; confidence_threshold is the review bar the queue explains and the
    Settings page tunes (a runtime override of the config default); ai_active
    says whether a model is configured; model_chosen whether anyone has decided,
    "no model" included. Until then nothing is categorised and the app opens on its
    first-run page."""
    return _flags(conn)


@router.put("")
def update_config(body: ConfigPatch, conn: sqlite3.Connection = Depends(get_db)):
    """Persist runtime flags toggled from the Settings page. Only fields present
    in the request are changed."""
    if body.dev_mode is not None:
        set_dev_mode(conn, body.dev_mode)
    if body.confidence_threshold is not None:
        set_confidence_threshold(conn, body.confidence_threshold)
    conn.commit()
    return _flags(conn)


class You(BaseModel):
    """`name` is what Solon calls the user. `bank_name` is their full name as the bank
    prints it, which their own transfers are recognised by; no model is sent it."""
    name: str | None = Field(default=None, max_length=80)
    bank_name: str | None = Field(default=None, max_length=80)


@router.get("/you")
def read_you(conn: sqlite3.Connection = Depends(get_db)):
    """Who the user is, each field empty until it is given."""
    return get_you(conn)


@router.put("/you")
def update_you(body: You, conn: sqlite3.Connection = Depends(get_db)):
    """Keep the user's name. A field that is left out stays; an empty one is cleared. A new
    `bank_name` is looked for once in what waits to be checked: `updated` is how many
    transactions that changed."""
    given = {field: clean_text(value, None, mask=False)
             for field, value in body.model_dump(exclude_none=True).items()}
    with write_transaction(conn):
        before = get_you(conn)
        set_you(conn, **given)
        you = get_you(conn)
        updated = len(apply_own_name(conn)) if you["bank_name"] != before["bank_name"] else 0
    return {**you, "updated": updated}


class LlmConfigPatch(BaseModel):
    llm_provider: str | None = None
    ollama_url: str | None = None
    ollama_model: str | None = None
    llm_base_url: str | None = None
    llm_model: str | None = None
    # Blank means "keep the stored key", unless the address moves to another host: the key
    # belongs to the address it was saved for. A real value replaces it. Never echoed back.
    llm_api_key: str | None = None
    embedding_provider: str | None = None
    local_embedding_model: str | None = None
    local_llm_model: str | None = None


@router.get("/llm")
def get_llm(conn: sqlite3.Connection = Depends(get_db)):
    """Effective BYOM/LLM config for the Settings › Model form. The API key is
    never returned - only a boolean `llm_api_key_set` indicating one is stored."""
    return get_llm_config(conn)


@router.put("/llm")
def update_llm(body: LlmConfigPatch, conn: sqlite3.Connection = Depends(get_db)):
    """Persist BYOM/LLM config and apply it to the live pipeline."""
    values = body.model_dump(exclude_none=True)
    if problem := choice_problem(values):
        raise HTTPException(status_code=422, detail=problem)
    # Surface whether this save moved the vector space, so the UI can offer the
    # re-embed job (provider switch = full re-embed; single vector space).
    from finance_copilot.api.routes.annotations import runner
    from finance_copilot.chat import check
    from finance_copilot.config import current_embedding_model
    from finance_copilot.db.queries.embeddings import ensure_vec_dimension, has_embeddings

    before = settings.embedding_provider, current_embedding_model()
    connected_before = check.connected()
    address = values.get("llm_base_url")
    if address is not None and origin(address) != origin(get_llm_config(conn)["llm_base_url"]):
        remove_llm_key(conn)  # a new key in `values` is stored below
    set_llm_config(conn, values)
    conn.commit()
    check.settings_changed(connected_before)
    out = get_llm_config(conn)
    off = settings.embedding_provider == "none" or (
        settings.embedding_provider == "local" and not embed.local_embeddings_installed())
    # Matching was turned on or moved, and something it would match with is not ready for it.
    out["embedding_model_changed"] = (
        not off and (settings.embedding_provider, current_embedding_model()) != before
        and bool(embed.stale_embedding_rows(conn)))
    if not off and not has_embeddings(conn):
        ensure_vec_dimension(conn)  # nothing to lose, so the next transaction can be matched
    runner.wake()  # what waited for the choice
    return out


@router.post("/llm/test")
def test_llm(body: LlmConfigPatch | None = None, conn: sqlite3.Connection = Depends(get_db)):
    """Whether a model can be used. With no body, the saved one is probed. With the values
    of a choice, those are, before anything is stored: saving the choice lets the statements
    that waited for it start, so a wrong key has to be known by then. Values that are only
    tried are not stored, logged or sent back."""
    from finance_copilot.pipeline.llm import test_connection

    values = body.model_dump(exclude_none=True) if body else {}
    if not values:
        apply_llm_config(conn)  # ensure the singleton reflects what's stored
        return test_connection()
    if problem := choice_problem(values):
        raise HTTPException(status_code=422, detail=problem)
    # Someone is waiting for the answer: one try, and about 20 seconds in all.
    with trying({**llm_config_with(conn, values), "llm_max_attempts": 1, "llm_timeout_s": 15.0}):
        # A service is asked about a made-up transaction, which also proves the key.
        return test_connection(timeout=5.0) if settings.llm_provider == "openai" else _reach(conn)


@router.get("/llm/reach")
def reach_llm(conn: sqlite3.Connection = Depends(get_db)):
    """Whether the model in use answers, for the Add page to say so before a file goes in.
    Asks it nothing about a transaction, so it costs nothing."""
    return _reach(conn)


def _reach(conn: sqlite3.Connection) -> dict:
    from finance_copilot.pipeline.llm import reach

    found = reach()
    if not found["ok"] and settings.llm_provider == "local" and conn.execute(
            "SELECT 1 FROM annotation_jobs WHERE kind = 'model_download' AND status IN ('queued', 'running')").fetchone():
        # Categorising waits for it (annotations.py, _run_next_queued_job).
        return {"ok": True, "detail": "", "downloading": True}
    return found
