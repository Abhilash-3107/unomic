"""The model the app asks: what may be chosen, where it sends text, and where the saved
key may go. Settings > Categorising (api/routes/config.py) and the assistant's set_model
share these rules. So do categorising jobs, each of which asks the model it was given
(the last part of this file).

The saved key belongs to the address it was saved for: its scheme, host and port
(`origin`). An address is read with the same parser that sends the request, so what is
compared is what is connected to.
"""
from __future__ import annotations

import ipaddress
import json
import re
import sqlite3
from urllib.parse import quote, urlsplit

import httpx

from finance_copilot.config import live, settings, tried
from finance_copilot.db.queries.app_settings import get_llm_config

PROVIDERS = ("ollama", "openai", "local", "none")
EMBEDDING_PROVIDERS = ("ollama", "local", "none")

NOT_AN_ADDRESS = (
    "Give a web address such as https://host/v1 or http://127.0.0.1:11434, with no user name, "
    "password, question mark or spaces; its path holds only letters, digits and . _ ~ - /."
)


def parse_address(text: str) -> httpx.URL | None:
    """`text` as an address the app may be pointed at, None when it is not a plain one.
    No user name, query or fragment (each can carry a secret or hide the real host), ASCII
    only (a look-alike letter would read as another host) and no long run of digits in the
    host (summaries mask those, so the person could not tell two hosts apart)."""
    if not text.isascii() or re.search(r"[\s\x00-\x1f\x7f\\@?#]", text):
        return None
    try:
        url = httpx.URL(text)
        port = url.port
    except (httpx.InvalidURL, ValueError):
        return None
    host = url.host
    if url.scheme not in ("http", "https") or not host or url.userinfo or re.search(r"\d{9}", host):
        return None
    if port is not None and not 0 < port < 65536:
        return None
    return url


def plain_for_an_assistant(text: str) -> bool:
    """A narrower rule for an address an assistant writes, which the person reads inside a
    sentence: nothing encoded, and no character that could end it and start another."""
    if parse_address(text) is None or "%" in text:
        return False
    parts = urlsplit(text)
    return bool(
        re.fullmatch(r"[A-Za-z0-9._:\[\]-]+", parts.netloc) and re.fullmatch(r"[A-Za-z0-9._~/-]*", parts.path))


def origin(text: str) -> tuple:
    """(scheme, host, port) of an address. Two that differ in any are two places to send a
    key to. Text that is no address is only ever the same as itself."""
    try:
        url = httpx.URL(text)
        return url.scheme, url.raw_host, url.port
    except (httpx.InvalidURL, ValueError):
        return ("", text, None)


def shown_address(text: str, secret: str = "") -> str:
    """An address as it may be read back: without what can carry a password or a key, and
    with its path as it is sent, never decoded."""
    if not text:
        return ""
    try:
        url = httpx.URL(text)
        host = url.raw_host.decode("ascii")
        port = url.port
        path = url.raw_path.split(b"?")[0].decode("ascii")
    except (httpx.InvalidURL, ValueError, UnicodeDecodeError):
        return "(not a web address)"
    if not url.scheme or not host:
        return "(not a web address)"
    where = f"[{host}]" if ":" in host else host
    shown = f"{url.scheme}://{where}{f':{port}' if port else ''}{path.rstrip('/')}"
    if secret:
        shown = shown.replace(secret, "...").replace(quote(secret, safe=""), "...")
    return shown


def is_this_computer(text: str) -> bool:
    try:
        host = httpx.URL(text).host
    except (httpx.InvalidURL, ValueError):
        return False
    if host == "localhost":
        return True
    try:
        found = ipaddress.ip_address(host)
    except ValueError:
        return False
    return found.is_loopback or found.is_unspecified


def _elsewhere(text: str) -> str:
    """The host a request to `text` goes to, "" when it stays on this computer."""
    if is_this_computer(text):
        return ""
    try:
        return httpx.URL(text).raw_host.decode("ascii") or "an unknown host"
    except (httpx.InvalidURL, ValueError, UnicodeDecodeError):
        return "an unknown host"


def where_text_goes(cfg: dict) -> str:
    """Where categorising sends the text of transactions under this configuration."""
    provider = cfg["llm_provider"]
    hosts = []
    if provider == "openai" and (host := _elsewhere(cfg["llm_base_url"])):
        hosts.append(host)
    if "ollama" in (provider, cfg["embedding_provider"]) and (host := _elsewhere(cfg["ollama_url"])):
        hosts.append(host)
    if hosts:
        return f"The text of transactions is sent to {' and '.join(dict.fromkeys(hosts))}, outside this computer."
    if provider == "none":
        return "No AI model is set up, so only rules and remembered payees are used."
    return "The model runs on this computer, so nothing leaves it."


def current_where_text_goes(conn: sqlite3.Connection) -> str:
    return where_text_goes(get_llm_config(conn))


def choice_problem(values: dict) -> str | None:
    """Why this model choice cannot be saved, None when it can."""
    provider = values.get("llm_provider")
    if provider is not None and provider not in PROVIDERS:
        return f"Pick one of: {', '.join(sorted(PROVIDERS))}."
    # An address already stored by an older version keeps working: the form sends it back.
    for name in _ADDRESS.values():
        if (address := values.get(name)) and address != getattr(settings, name) and parse_address(address) is None:
            return NOT_AN_ADDRESS
    embed_provider = values.get("embedding_provider")
    if embed_provider is not None and embed_provider not in EMBEDDING_PROVIDERS:
        return f"Pick one of: {', '.join(sorted(EMBEDDING_PROVIDERS))}."
    # Only a switch to "local" is refused. A user who chose it on another Python
    # still has it stored, and the form re-sends every field, so refusing the
    # unchanged value would block saving any other setting.
    if embed_provider == "local" and settings.embedding_provider != "local":
        from finance_copilot.pipeline.embed import local_embeddings_installed

        if not local_embeddings_installed():
            return (
                "The built-in matcher isn't available on this Python version. "
                "Use Ollama, or run Unomic with Python 3.14: "
                "uvx --python 3.14 finance-copilot"
            )
    return None



# --- the model a job was given ---
#
# A statement is categorised by the model chosen when it was added, also when another is
# chosen before its job is done. One limit: a model that is not on this computer is asked
# only while it is where the person's choice sends text now. After a switch to another
# service, to a model here or to none, it gets nothing more, and what is left is the
# person's. A model on this computer finishes what it was given.

SWITCHED = "another choice was made since, so nothing more is sent to this model"
_KEY_GONE = "the API key it was used with is gone"
_ADDRESS = {"openai": "llm_base_url", "ollama": "ollama_url"}
_MODEL = {"openai": "llm_model", "ollama": "ollama_model"}


def for_job(stored: str) -> dict:
    """What a job reads in place of the settings (config.trying). Its key is service_key's."""
    return {**json.loads(stored), "llm_api_key": "", "for_job": True}


def _job() -> dict | None:
    """What the job this runs in was given, None outside one. A model that a person only
    tries is none (api/routes/config.py, test_llm)."""
    given = tried()
    return given if given and "for_job" in given else None


def service_key() -> str:
    """The key for the service asked here. A job's is looked up each time: the one saved now,
    when it is saved for the address the job asks."""
    if _job() is None:
        return settings.llm_api_key
    key = live("llm_api_key")  # before the address: a new address is stored before its key
    return key if origin(live("llm_base_url")) == origin(settings.llm_base_url) else ""


def _still_at(name: str) -> bool:
    """Whether the address a job was given is the one chosen now, its path included, however
    it is written."""
    def place(text: str) -> tuple:
        try:
            return *origin(text), httpx.URL(text).raw_path.rstrip(b"/")
        except (httpx.InvalidURL, ValueError):
            return origin(text)

    return place(live(name)) == place(getattr(settings, name))


def job_model_gone() -> str | None:
    """Why the model of the job this runs in may not be asked any more, None when it may.
    Looked at before every request, as the person can switch at any moment."""
    job, provider = _job(), settings.llm_provider
    if job is None or provider not in _ADDRESS:
        return None
    address, model = getattr(settings, _ADDRESS[provider]), getattr(settings, _MODEL[provider])
    same_place = live("llm_provider") == provider and _still_at(_ADDRESS[provider])
    # Ollama answers at one address for models that run here and elsewhere: the name tells.
    by_name = provider == "ollama" or is_this_computer(address)
    chosen = same_place and (not by_name or live(_MODEL[provider]) == model)
    if not chosen and _leaves(provider, address, model):
        return SWITCHED
    if provider == "openai" and job["llm_api_key_set"] and not service_key():
        return _KEY_GONE if same_place else SWITCHED
    return None


def _leaves(provider: str, address: str, model: str) -> bool:
    """Whether what this job's model is sent leaves this computer, or may."""
    from finance_copilot.chat.providers import common, ollama

    if not is_this_computer(address) or common.is_cloud(model):
        return True
    # Ollama can run a model elsewhere under any name, so it is asked.
    if provider == "ollama":
        return ollama.OllamaProvider(model).hosted
    # Ollama may be what answers at a service's address here, too.
    try:
        answer = httpx.post(httpx.URL(address).join("/api/show"), json={"model": model}, timeout=5.0)
        if answer.status_code != 200:
            return answer.status_code >= 500  # else it is no Ollama, or has no such model
        about = answer.json()
    except httpx.HTTPError:
        return True  # it cannot be told
    except ValueError:
        return False  # no Ollama: it answers with a page
    return isinstance(about, dict) and bool(about.get("remote_host") or about.get("remote_model"))


def choice_since(stopped_by: str | None) -> str | None:
    """What the person has chosen since, "other" for a model and "none" for none, when that
    is why the job this runs in left something. None when it is not."""
    if _job() is None:
        return None
    now = "none" if live("llm_provider") == "none" else "other"
    without = settings.llm_provider == "none" and now == "other"
    return now if without or stopped_by == SWITCHED else None


def settle_job_matching(conn: sqlite3.Connection) -> None:
    """Before a job matches a transaction. Matching that was off when the job was added stays
    off. Otherwise the job uses its own matcher, or the one there is now once the stored
    vectors are of that one: vectors of two models cannot be compared. Here too, nothing
    goes to an Ollama on another computer that is no longer the one chosen."""
    from finance_copilot.db.queries.embeddings import vec_dimension_changed

    job = _job()
    if job is None or settings.embedding_provider == "none":
        return
    now = live("embedding_provider")
    left = not is_this_computer(settings.ollama_url) and not (now == "ollama" and _still_at("ollama_url"))
    for matcher in (job["embedding_provider"], now):
        job["embedding_provider"] = matcher
        if matcher != "none" and not (matcher == "ollama" and left) and not vec_dimension_changed(conn):
            return
    job["embedding_provider"] = "none"
