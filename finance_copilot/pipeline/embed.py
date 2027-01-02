"""Transaction descriptions → embeddings; upsert into vec_items and embedding_meta.

Provider seam (settings.embedding_provider): "ollama" calls the Ollama API,
"local" runs fastembed/onnxruntime in-process (weights auto-download into the
data dir on first use), "none" raises EmbeddingsUnavailable which every caller
treats as "quietly skip the embedding-dependent feature".
"""
from __future__ import annotations

import hashlib
import json
import logging
import sqlite3
import threading
from pathlib import Path
from typing import Any

import httpx

from finance_copilot.config import current_embedding_model, settings, trying
from finance_copilot.db.queries.embeddings import upsert_embedding, vec_dimension_changed
from finance_copilot.models.transaction import TxnRow
from finance_copilot.parsers.description import is_known_shape, parse_description

logger = logging.getLogger(__name__)


class EmbeddingsUnavailable(RuntimeError):
    """Transactions cannot be matched, for the reason given, in words a person can act on:
    matching is off, or the model it needs is not there. Nothing else stops for it."""


OFF = "Matching similar transactions is turned off. Turn it on under Advanced in Settings > Categorising."
NO_BUILT_IN = (
    "The built-in matcher isn't available on this Python version. Switch to Ollama under Advanced, "
    "or start Unomic with: uvx --python 3.14 finance-copilot"
)
NOT_DOWNLOADED = (
    "The built-in matcher could not be downloaded. Check your internet connection and free disk space. "
    "Unomic tries again the next time it categorises."
)
NOT_READY = "The built-in matcher gets ready the next time Unomic categorises."
NO_ROOM_TO_CHANGE = (
    "Matching with another model starts again from nothing, and no restore point could be saved "
    "before that. Free some disk space, then try again."
)


def local_embeddings_installed() -> bool:
    """Whether the in-process provider can run here.

    fastembed is a hard dependency except on Pythons that onnxruntime publishes
    no wheels for (see the marker in pyproject.toml). There the app installs
    and runs without it, and "local" behaves like "none".
    """
    import importlib.util

    return importlib.util.find_spec("fastembed") is not None


def ollama_models() -> list[str] | None:
    """What Ollama has, None when it does not answer."""
    try:
        answer = httpx.get(f"{settings.ollama_url}/api/tags", timeout=3.0)
        answer.raise_for_status()
        return [str(m.get("name", "")) for m in answer.json().get("models", [])]
    except Exception:
        return None


def has_matching_model(models: list[str] | None) -> bool:
    """Whether Ollama's model for matching is among `models`. Without a tag, Ollama takes
    a name to mean its latest."""
    name = settings.ollama_embedding_model
    return name in (models or []) or (":" not in name and f"{name}:latest" in (models or []))


def _ollama_lacks_it() -> str:
    way_out = ", or switch to Built-in under Advanced" if local_embeddings_installed() else ""
    return (
        "Ollama does not have the model that matches similar transactions. "
        f"Get it with: ollama pull {settings.ollama_embedding_model}{way_out}."
    )


_ASK = object()


def matching_unavailable_reason(models: list[str] | None = _ASK) -> str | None:
    """Why similar transactions cannot be matched right now, in words a person can act on,
    or None when they can. `models` is what Ollama has (None when it does not answer), for a
    caller that knows; else it is asked, when matching uses it. What only another try can
    settle is not decided here (matching_problem)."""
    provider = settings.embedding_provider
    if provider == "none":
        return OFF
    if provider == "local":
        return None if local_embeddings_installed() else NO_BUILT_IN
    if models is _ASK:
        models = ollama_models()
    if models is None:
        return "Matching similar transactions uses Ollama, which can't be reached right now."
    return None if has_matching_model(models) else _ollama_lacks_it()


def matching_problem(models: list[str] | None) -> str | None:
    """matching_unavailable_reason, or what went wrong when it was last tried."""
    return (matching_unavailable_reason(models) or table_problem
            or (_load_failed if settings.embedding_provider == "local" else None))


def build_embed_text(txn: TxnRow) -> str:
    """Canonical embedding text: '{debit_credit} {description}', lowercased.

    Understood UPI lines embed as '{dc} upi/{payee}[/{note}]', where payee is the
    stored, resolved counterparty_key when present, so truncation variants of one
    payee ('SUNRISEC TUCKSH' / 'SUNRISEC TUCKS') embed identically. Boilerplate
    notes ('UPI', 'NO REMARKS', ...) are dropped and the note appears once.

    Other rows keep the previous format: '{dc} {raw description} {upi note}'.

    The amount is deliberately excluded: it is per-transaction noise that dilutes
    the merchant/counterparty signal the retriever depends on.

    The result is lowercased: nomic-embed-text tokenizes ALL-CAPS bank-statement
    text into near-meaningless fragments, so distinct uppercase personal-name
    payees (e.g. 'M S HARTFORD PR' vs 'IMRAN ALI SO NA') collapse to *identical*
    embeddings (cosine 1.0). Lowercasing recovers normal subword tokens and the
    names separate cleanly (~0.7).

    Each vector records a hash of this text (embedding_meta.text_hash), so a
    change to the output is picked up row by row by refresh_embeddings.
    """
    dc = txn.get("debit_credit", "")
    raw = txn.get("raw_description", "") or ""
    parsed = parse_description(raw, settings.upi_noise_keywords)
    if is_known_shape(parsed) and parsed.counterparty:
        head = "upi" if parsed.rail == "upi" else "rev-upi"
        payee = txn["counterparty_key"] if parsed.rail == "upi" else parsed.counterparty
        desc = f"{head}/{payee}/{parsed.note}" if parsed.note else f"{head}/{payee}"
        return " ".join(p for p in (dc, desc) if p).strip().lower()

    upi_note = json.loads(txn["upi_meta"])["note"] if txn.get("upi_meta") else None
    return " ".join(p for p in (dc, raw, upi_note) if p).strip().lower()


def embed_text_hash(text: str) -> str:
    return hashlib.sha1(text.encode()).hexdigest()[:16]


# The built-in model once it is loaded, with its name: a settings change mid-process
# must not serve stale vectors.
_loaded: tuple[str, Any] | None = None
_loading = threading.Lock()  # one download, whichever run asks first
_load_failed: str | None = None  # why the last download failed, until one succeeds
_not_here: str | None = None  # the model whose files were looked for and not found: a run brings them
# Why the stored vectors, of another model, could not make way for the active one's
# (db/lifecycle.py, fit_vector_table).
table_problem: str | None = None


def load_matcher(*, download: bool = True) -> None:
    """Load the built-in model, which takes about a second once its files are on this
    computer. Only a run may download them, as that can take minutes. Anything else
    (download=False) asks no network, does not wait for a load under way, and goes on
    without the model where it is not here."""
    global _loaded, _load_failed, _not_here
    if not local_embeddings_installed():
        raise EmbeddingsUnavailable(NO_BUILT_IN)
    name = settings.local_embedding_model
    if (not download and _not_here == name) or not _loading.acquire(blocking=download):
        raise EmbeddingsUnavailable(_load_failed or NOT_READY)
    try:
        if _loaded is not None and _loaded[0] == name:
            return
        from fastembed import TextEmbedding  # deferred: pulls onnxruntime

        cache_dir = Path(settings.data_dir) / "models" / "embeddings"
        cache_dir.mkdir(parents=True, exist_ok=True)
        logger.info("loading local embedding model %s (first use downloads ~100MB into %s)", name, cache_dir)
        _loaded = name, TextEmbedding(model_name=name, cache_dir=str(cache_dir), local_files_only=not download)
        _load_failed = None
    except Exception as e:  # offline, a full disk, a blocked address, a file cut short
        if download:
            logger.warning("the built-in matcher could not be loaded | %s: %s", type(e).__name__, e)
            _load_failed = NOT_DOWNLOADED
        else:
            _not_here = name
        raise EmbeddingsUnavailable(_load_failed or NOT_READY) from e
    finally:
        _loading.release()


def _get_local_embedder():
    loaded = _loaded
    if loaded is None or loaded[0] != settings.local_embedding_model:
        load_matcher(download=False)
        loaded = _loaded
    return loaded[1]


def _ollama_embeddings_batch(texts: list[str], timeout: float) -> list[list[float]]:
    url = f"{settings.ollama_url}/api/embed"
    payload = {
        "model": settings.ollama_embedding_model,
        "input": texts,
    }
    # Short connect: a stopped or unreachable Ollama should fail in seconds,
    # not hold a run for the whole read timeout.
    response = httpx.post(url, json=payload, timeout=httpx.Timeout(timeout, connect=min(5.0, timeout)))
    if response.status_code == 404:  # how Ollama says that it does not have the model
        raise EmbeddingsUnavailable(_ollama_lacks_it())
    response.raise_for_status()
    return response.json()["embeddings"]


def get_embeddings_batch(
    texts: list[str],
    timeout: float = 120.0,
) -> list[list[float]]:
    """Embed a batch of texts with the configured provider. Returns vectors."""
    provider = settings.embedding_provider
    if provider == "none":
        raise EmbeddingsUnavailable(OFF)
    if provider == "local":
        if not local_embeddings_installed():
            raise EmbeddingsUnavailable(NO_BUILT_IN)
        return [vec.tolist() for vec in _get_local_embedder().embed(texts)]
    return _ollama_embeddings_batch(texts, timeout)


def get_embedding_single(text: str, timeout: float = 60.0) -> list[float]:
    """Get embedding for a single text."""
    return get_embeddings_batch([text], timeout=timeout)[0]


def embed_transaction(conn: sqlite3.Connection, transaction_id: str) -> bool:
    """Embed one transaction so it can serve as a RAG donor immediately.

    Best-effort: returns False instead of raising when the transaction is missing
    or the embedding service is down (the bulk /embeddings/generate endpoint
    backfills gaps), so annotation writes never fail because of Ollama.
    """
    try:
        if not conn.execute("SELECT 1 FROM transactions WHERE id = ?", (transaction_id,)).fetchone():
            return False
        stale = _stale_rows(conn, "t.id = ?", [transaction_id])
        if not stale:
            return True
        [(_txn, text)] = stale
        upsert_embedding(conn, transaction_id, get_embedding_single(text), current_embedding_model(), embed_text_hash(text))
        conn.commit()
        return True
    except Exception as e:
        logger.warning("embed on write failed | txn=%s  error=%s", transaction_id, e)
        return False


def embed_transactions(
    conn: sqlite3.Connection,
    transaction_ids: list[str],
    batch_size: int = 32,
) -> int:
    """Embed those of a known set of transactions whose vector is not current, in batches;
    returns how many landed. With none to do the model is not asked for, which for the
    built-in one is seconds the first time.

    Best-effort like embed_transaction: missing ids are skipped, a dead
    provider stops the run, and a failed batch is logged and skipped (the bulk
    /embeddings/generate endpoint backfills gaps). A failed embedding call never
    raises; a database write that fails does.
    """
    if vec_dimension_changed(conn):
        return 0  # the store still holds another model's vectors: prepare_matching replaces them
    rows = _stale_rows(conn, "t.id IN (SELECT value FROM json_each(?))", [json.dumps(transaction_ids)])

    model_version = current_embedding_model()
    embedded = 0
    for i in range(0, len(rows), batch_size):
        batch = rows[i : i + batch_size]
        try:
            vectors = get_embeddings_batch([text for _txn, text in batch])
        except EmbeddingsUnavailable:
            break
        except Exception:
            logger.warning("embedding batch failed; skipping %d texts", len(batch), exc_info=True)
            continue
        embedded += _store_vectors(conn, batch, vectors, model_version)
    return embedded


def _store_vectors(
    conn: sqlite3.Connection, batch: list[tuple[dict, str]], vectors: list[list[float]], model: str
) -> int:
    """Write one batch of (payment, text) with its vectors, and commit. A payment deleted
    while the model was working is skipped: its vector has nothing to belong to. Looked up
    under the write lock, so no delete can land in between. Returns how many were written."""
    if not conn.in_transaction:
        conn.execute("BEGIN IMMEDIATE")
    ids = [txn["id"] for txn, _ in batch]
    present = {
        r[0] for r in conn.execute(f"SELECT id FROM transactions WHERE id IN ({','.join('?' * len(ids))})", ids)
    }
    for (txn, text), vec in zip(batch, vectors, strict=True):
        if txn["id"] in present:
            upsert_embedding(conn, txn["id"], vec, model, embed_text_hash(text))
    conn.commit()
    return len(present)


def stale_embedding_rows(conn: sqlite3.Connection, statement_id: str | None = None) -> list[tuple[dict, str]]:
    """Annotated transactions whose vector is not current. They are the RAG donor pool."""
    annotated = "EXISTS (SELECT 1 FROM annotations a WHERE a.transaction_id = t.id)"
    if statement_id:
        return _stale_rows(conn, f"{annotated} AND t.statement_id = ?", [statement_id])
    return _stale_rows(conn, annotated, [])


def _stale_rows(conn: sqlite3.Connection, where: str, params: list) -> list[tuple[dict, str]]:
    """Transactions whose vector is missing, from another model, or built from text other
    than what build_embed_text produces now; each with its current text."""
    query = f"""
        SELECT t.*, em.model_version AS _model, em.text_hash AS _hash
        FROM transactions t
        LEFT JOIN embedding_meta em ON em.transaction_id = t.id
        WHERE {where} ORDER BY t.id
    """
    model = current_embedding_model()
    stale = []
    for row in conn.execute(query, params):
        txn = dict(row)
        text = build_embed_text(txn)
        if txn.pop("_model") != model or txn.pop("_hash") != embed_text_hash(text):
            stale.append((txn, text))
    return stale


def refresh_embeddings(
    conn: sqlite3.Connection,
    statement_id: str | None = None,
    batch_size: int = 32,
    progress_cb=None,
    *,
    saved: bool = False,
    first_wait: float = 120.0,
) -> dict:
    """Embed every stale annotated transaction (see stale_embedding_rows). Vectors of another
    model's size make way first, held by a restore point (`saved`: one has them already).

    Incremental and resumable: rows already current are skipped, and a run cut
    short leaves the rest stale for the next one. Raises on a dead provider: a
    rebuild that silently produces nothing would strand RAG with no
    explanation. `first_wait` is how long the first batch may take, in seconds.
    """
    from finance_copilot.db.lifecycle import fit_vector_table

    model = current_embedding_model()
    stale = stale_embedding_rows(conn, statement_id)
    if stale:
        if settings.embedding_provider == "local":
            load_matcher()  # before anything makes way for it
        fit_vector_table(conn, saved=saved)
        if vec_dimension_changed(conn):
            raise EmbeddingsUnavailable(NO_ROOM_TO_CHANGE)
    done = 0
    for i in range(0, len(stale), batch_size):
        batch = stale[i : i + batch_size]
        vectors = get_embeddings_batch([text for _txn, text in batch], timeout=120.0 if i else first_wait)
        done += _store_vectors(conn, batch, vectors, model)
        if progress_cb:
            progress_cb(done, len(stale))
    return {"embedded": done, "model": model}


def prepare_matching(conn: sqlite3.Connection) -> bool:
    """Before a statement is categorised: make what is already categorised ready to be
    matched with, where it is not (matching was turned on or moved since, or its model could
    not be downloaded). For the matching that is chosen now, whatever this runs in was given
    (config.trying). No label changes. Never raises: categorising goes on without it.
    Returns whether the built-in model could not be downloaded."""
    if settings.embedding_provider == "none":
        return False  # this run matches nothing
    with trying({}):
        if settings.embedding_provider == "none":
            return False
        try:
            if settings.embedding_provider == "local":
                load_matcher()  # with nothing stale too: this run matches with it
            refresh_embeddings(conn, first_wait=20.0)  # an Ollama that hangs does not hold the run
        except Exception as e:
            conn.rollback()
            logger.warning("similar transactions may not be matched in this run | %s", e)
        return settings.embedding_provider == "local" and _load_failed is not None
