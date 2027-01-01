"""A person's match, and what adding or changing a person does to transactions already there."""
from __future__ import annotations

import json
import threading

import pytest
from changes_helpers import dump, label
from fastapi.testclient import TestClient

from finance_copilot import changes
from finance_copilot.actions import ActionError
from finance_copilot.config import settings
from finance_copilot.db.connection import get_connection, get_migrated_db
from finance_copilot.db.queries.people import matched_transaction_ids, person_token_matches


def _pay(conn, tid, payee, *, day="2026-10-05", direction="debit", vpa=None, amount=250.0, note="UPI", raw=None):
    conn.execute(
        "INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description, "
        "counterparty_key, upi_meta) VALUES (?, 's1', ?, ?, ?, ?, ?, ?)",
        (tid, day, amount, direction, raw or f"UPI/{payee}/123450000001/{note}", payee and payee.upper(),
         json.dumps({"vpa": vpa, "ref": None, "note": note}) if vpa else None))


def _label(conn, tid, category, source="llm", confidence=0.6, **more):
    conn.execute(*label(tid, category, source, confidence, **more))


def _labels(conn) -> dict:
    return {r["transaction_id"]: (r["category"], r["subcategory"], r["source"])
            for r in conn.execute("SELECT * FROM annotations")}


@pytest.fixture
def app(tmp_path, monkeypatch):
    from finance_copilot.api.deps import get_db
    from finance_copilot.main import app as fastapi_app

    path = str(tmp_path / "finance.db")
    monkeypatch.setattr(settings, "db_path", path)
    conn = get_migrated_db(path)
    conn.execute("INSERT INTO statements (id, bank_name, parser_version, statement_month) "
                 "VALUES ('s1', 'kotak', '1', '2026-10')")
    conn.commit()
    fastapi_app.dependency_overrides[get_db] = lambda: conn
    yield TestClient(fastapi_app), conn
    fastapi_app.dependency_overrides.pop(get_db, None)
    conn.close()


def _post(client, **body) -> dict:
    response = client.post("/api/people", json=body)
    assert response.status_code == 201, response.text
    return response.json()


def _patch(client, person, **body) -> dict:
    response = client.patch(f"/api/people/{person['id']}", json=body)
    assert response.status_code == 200, response.text
    return response.json()


def _undo(client, change_id):
    response = client.post(f"/api/changes/{change_id}/undo")
    assert response.status_code == 200, response.text
    return response.json()


# --- the match -------------------------------------------------------------------------


@pytest.mark.parametrize("token, payee, found", [
    ("tarini kulk", "TARINI KULKARNI", True),
    ("tarini kulkarni", "TARINI KULKARNI", True),
    ("tari kul", "TARINI KULKARNI", True),
    ("  tarini   kulk ", "TARINI KULKARNI", True),
    ("tarini kulk", "MS TARINI KULKARNI", True),
    ("tarini k", "TARINI K", True),
    ("tarini kulk", "TARINI DESHPANDE", False),  # another person with that first name
    ("tarini kulk", "OMKAR KULKARNI", False),  # and with that surname
    ("tarini kulk", "KULKARNI TARINI", False),  # the order counts
    ("tarini kulk", "TARINI S KULKARNI", False),  # the next word, not a later one
    ("tarini kulk", "TARINI", False),
    ("tarini kulk", "TARINIKULKARNI", False),
    ("   ", "TARINI KULKARNI", False),
])
def test_each_word_of_a_match_starts_the_next_word_of_the_payee(token, payee, found):
    assert person_token_matches(token, None, payee, "") is found


@pytest.mark.parametrize("line, found", [
    ("neft-n123450001-tarini kulkarni-rent", True),
    ("imps tarini  kulkarni", True),
    ("neft-tarini-deshpande", False),
    ("neft-vtarini kulkarni", False),
])
def test_a_line_with_no_payee_is_matched_by_the_same_words(line, found):
    assert person_token_matches("tarini kulk", None, None, line) is found


# --- adding a person -------------------------------------------------------------------


def _seed(conn):
    for n, (source, confidence) in enumerate((("llm", 0.9), ("llm", 0.4), ("rag_prompted", 0.95))):
        _pay(conn, f"g{n}", "TARINI KULKARNI")
        _label(conn, f"g{n}", "Shopping", source, confidence)
    _pay(conn, "none", "TARINI KULKARNI", direction="credit")
    _pay(conn, "other", "OMKAR KULKARNI")
    _label(conn, "other", "Shopping")
    conn.commit()


def test_adding_a_person_categorises_guesses_and_what_had_none_and_one_undo_takes_it_back(app):
    client, conn = app
    _seed(conn)
    before = dump(conn)
    made = _post(client, name="Tarini", upi="tarini kulk", relationship="sister")
    assert made["updated"] == 4 and made["change_id"]
    labels = _labels(conn)
    assert {labels[t] for t in ("g0", "g1", "g2", "none")} == {("Transfers", "Family", "rule")}
    assert labels["other"] == ("Shopping", None, "llm")
    _undo(client, made["change_id"])
    assert dump(conn) == before


def test_a_match_that_finds_nothing_updates_nothing(app):
    client, conn = app
    _seed(conn)
    assert _post(client, name="Nobody", upi="nobody here")["updated"] == 0
    assert _post(client, name="No match")["updated"] == 0


@pytest.mark.parametrize("source", ["manual", "imported", "user_rule", "pair"])
def test_the_users_own_answer_is_never_changed(app, source):
    client, conn = app
    _pay(conn, "mine", "TARINI KULKARNI")
    _label(conn, "mine", "Transfers", source, 0.3, subcategory="Peer Transfer")
    conn.commit()
    before = _labels(conn)
    assert _post(client, name="Tarini", upi="tarini", relationship="sister")["updated"] == 0
    assert _labels(conn) == before


def test_what_the_user_answered_for_the_payee_keeps_its_followers(app):
    """Household help paid every month was answered once; People must not make them transfers."""
    client, conn = app
    _pay(conn, "mine", "TARINI KULKARNI")
    _label(conn, "mine", "Household", "manual", 1.0)
    _pay(conn, "learned", "TARINI KULKARNI")
    _label(conn, "learned", "Household", "learned_rule", 0.95)
    _pay(conn, "none", "TARINI KULKARNI")
    conn.commit()
    assert _post(client, name="Tarini", upi="tarini")["updated"] == 0
    assert _labels(conn)["learned"] == ("Household", None, "learned_rule")


def test_a_rule_the_user_wrote_and_a_sure_built_in_rule_stand(app):
    client, conn = app
    client.post("/api/rules", json={"pattern": "tarini", "category": "Shopping"})
    _pay(conn, "ruled", "TARINI KULKARNI")
    _pay(conn, "sure", "OMKAR KULKARNI")
    _label(conn, "sure", "Entertainment", "rule", 0.95, merchant="Netflix")
    conn.commit()
    assert _post(client, name="Tarini", upi="tarini")["updated"] == 0
    assert _post(client, name="Omkar", upi="omkar")["updated"] == 0
    assert _labels(conn) == {"sure": ("Entertainment", None, "rule")}


def test_a_closed_month_is_left_as_it_is(app):
    client, conn = app
    _pay(conn, "old", "TARINI KULKARNI", day="2026-09-05")
    _label(conn, "old", "Shopping")
    _pay(conn, "new", "TARINI KULKARNI")
    conn.execute("INSERT INTO month_closes (month, summary) VALUES ('2026-09', '{}')")
    conn.commit()
    made = _post(client, name="Tarini", upi="tarini kulk")
    assert made["updated"] == 1
    assert _labels(conn) == {"old": ("Shopping", None, "llm"), "new": ("Transfers", "Peer Transfer", "rule")}
    assert _undo(client, made["change_id"])
    assert set(_labels(conn)) == {"old"}


# --- changing a person -----------------------------------------------------------------


def test_a_new_relationship_follows_to_what_the_person_was_given(app):
    client, conn = app
    for n in range(3):
        _pay(conn, f"p{n}", "TARINI KULKARNI")
    conn.commit()
    person = _post(client, name="Tarini", upi="tarini kulk", relationship="friend")
    before = dump(conn)
    # Three rows the app itself labelled Transfers say nothing against the person's word.
    now = _patch(client, person, relationship="self")
    assert now["updated"] == 3
    assert set(_labels(conn).values()) == {("Self Transfers", "Self Transfer", "rule")}
    _undo(client, now["change_id"])
    assert dump(conn) == before
    back = _patch(client, person, relationship="friend")
    assert back["updated"] == 0


def test_a_new_name_follows_too(app):
    client, conn = app
    _pay(conn, "p", "9000000001@ybl", vpa="9000000001@ybl")
    conn.commit()
    person = _post(client, name="Taru 9000001234", upi="9000000001@ybl")
    # The two names mask alike, so the request writes them whole, and still says the rest.
    asked = changes.propose_or_apply(
        conn, "update_person", {"person_id": person["id"], "name": "Taru 9111111234"}, actor="chat")
    request = client.get(f"/api/changes/{asked.change_id}").json()["request"]
    assert request == "Rename Taru 9000001234 to Taru 9111111234, with 1 transaction updated"
    assert _patch(client, person, name="Tarini")["updated"] == 1
    assert client.get("/api/transactions").json()[0]["payee"] == "Tarini"


def test_a_corrected_match_lets_go_of_what_it_had_wrong(app):
    client, conn = app
    _pay(conn, "right", "TARINI KULKARNI")
    _pay(conn, "wrong", "TARINI TEXTILES")
    conn.commit()
    person = _post(client, name="Tarini", upi="tarini")
    assert person["updated"] == 2
    before = dump(conn)
    now = _patch(client, person, upi="tarini kulk")
    assert now["updated"] == 1
    assert _labels(conn) == {"right": ("Transfers", "Peer Transfer", "rule")}
    _undo(client, now["change_id"])
    assert dump(conn) == before


def test_clearing_the_match_keeps_the_labels(app):
    client, conn = app
    _pay(conn, "p", "TARINI KULKARNI")
    conn.commit()
    person = _post(client, name="Tarini", upi="tarini")
    assert _patch(client, person, upi=None)["updated"] == 0
    assert set(_labels(conn)) == {"p"}


def test_the_longer_match_wins_over_the_shorter(app):
    client, conn = app
    _pay(conn, "p", "TARINI KULKARNI")
    conn.commit()
    _post(client, name="A friend", upi="tarini", relationship="friend")
    made = _post(client, name="Tarini", upi="tarini kulk", relationship="sister")
    assert made["updated"] == 1
    assert _labels(conn)["p"][1] == "Family"
    # Saving the friend again does not take it back.
    friend = next(p for p in client.get("/api/people").json() if p["name"] == "A friend")
    assert _patch(client, friend, relationship="colleague")["updated"] == 0
    assert _labels(conn)["p"][1] == "Family"


# --- an assistant asks -----------------------------------------------------------------


def test_a_request_shows_what_it_changes_and_approving_does_just_that(app):
    client, conn = app
    _seed(conn)
    before = dump(conn)
    asked = changes.propose_or_apply(
        conn, "add_person", {"name": "Tarini", "upi": "tarini kulk", "relationship": "sister"}, actor="chat")
    assert asked.status == "waiting" and "4 transactions" in asked.request
    assert dump(conn) == before
    shown = client.get(f"/api/changes/{asked.change_id}").json()
    assert {r["transaction_id"] for r in shown["rows"]} == {None, "g0", "g1", "g2", "none"}
    done = changes.decide(conn, asked.change_id, True)
    assert done.output.updated == 4
    _undo(client, asked.change_id)
    assert dump(conn) == before


def test_a_request_goes_stale_when_a_transaction_was_answered_meanwhile(app):
    _, conn = app
    _seed(conn)
    asked = changes.propose_or_apply(conn, "add_person", {"name": "Tarini", "upi": "tarini kulk"}, actor="chat")
    conn.execute("UPDATE annotations SET source = 'manual', category = 'Gifts' WHERE transaction_id = 'g0'")
    conn.commit()
    with pytest.raises(ActionError):
        changes.decide(conn, asked.change_id, True)
    assert conn.execute("SELECT COUNT(*) FROM people").fetchone()[0] == 0


# --- while a job runs ------------------------------------------------------------------


def test_a_person_added_while_the_model_is_asked_is_not_overwritten(app, monkeypatch):
    """The job read People before the person was there and answers after."""
    from finance_copilot.pipeline import annotate
    from finance_copilot.pipeline.llm import AnnotationResponse

    client, conn = app
    _pay(conn, "p", "TARINI KULKARNI")
    _pay(conn, "q", "ZQX VENDOR")
    conn.commit()
    asked, go_on = threading.Event(), threading.Event()

    def model(txn, categories):
        asked.set()
        assert go_on.wait(10)
        return AnnotationResponse(category="Shopping", confidence=0.9)

    monkeypatch.setattr(annotate, "annotate_transaction_llm", model)
    monkeypatch.setattr(settings, "llm_provider", "ollama")
    monkeypatch.setattr(settings, "embedding_provider", "none")
    failed = []

    def job():
        own = get_connection(settings.db_path)
        try:
            annotate.auto_annotate(own)
        except Exception as error:  # told to the test's own thread
            failed.append(error)
        finally:
            own.close()

    worker = threading.Thread(target=job)
    worker.start()
    try:
        assert asked.wait(10)
        made = _post(client, name="Tarini", upi="tarini kulk", relationship="sister")
    finally:
        go_on.set()
        worker.join(20)
    assert not failed and made["updated"] == 1
    assert _labels(conn) == {"p": ("Transfers", "Family", "rule"), "q": ("Shopping", None, "llm")}


# --- who a transaction is with ---------------------------------------------------------


def _suggest(client, tid) -> dict:
    response = client.get("/api/people/suggest", params={"transaction_id": tid})
    assert response.status_code == 200, response.text
    return response.json()


def test_a_name_and_a_match_are_suggested_from_the_payee(app):
    client, conn = app
    _pay(conn, "a", "MS TARINI  KULK")
    _pay(conn, "b", "TARINI KULKARNI", vpa="tarini@okaxis")
    _pay(conn, "c", "OMKAR KULKARNI")
    conn.execute("UPDATE transactions SET counterparty_key = 'MS TARINI KULK' WHERE id = 'a'")
    conn.commit()
    assert _suggest(client, "a") == {"name": "Tarini Kulk", "match": "tarini kulk", "existing": None, "matches": 2}


def test_a_one_word_payee_is_matched_by_its_address_when_there_is_one(app):
    client, conn = app
    _pay(conn, "a", "TARINI", vpa="tarini.k@okaxis")
    _pay(conn, "b", "TARINI DESHPANDE")
    _pay(conn, "c", "OMKAR")
    conn.commit()
    assert _suggest(client, "a") == {
        "name": "Tarini", "match": "tarini.k@okaxis", "existing": None, "matches": 1}
    assert _suggest(client, "c")["match"] == "omkar"


def test_a_payee_that_is_an_address_gives_a_name_only_when_it_holds_one(app):
    client, conn = app
    _pay(conn, "a", "tarini.kulkarni7@okaxis", vpa="tarini.kulkarni7@okaxis")
    _pay(conn, "b", "9000000001@ybl", vpa="9000000001@ybl")
    conn.commit()
    assert _suggest(client, "a") == {
        "name": "Tarini Kulkarni", "match": "tarini.kulkarni7@okaxis", "existing": None, "matches": 1}
    assert _suggest(client, "b") == {"name": "", "match": "9000000001@ybl", "existing": None, "matches": 1}


def test_the_name_the_user_gave_the_payee_is_the_one_suggested(app):
    client, conn = app
    _pay(conn, "a", "TARINI KULKARNI")
    conn.execute("INSERT INTO payee_names (counterparty_key, name) VALUES ('TARINI KULKARNI', 'Taru')")
    conn.commit()
    found = _suggest(client, "a")
    assert (found["name"], found["match"]) == ("Taru", "tarini kulkarni")


def test_a_bank_transfer_line_still_suggests_someone(app):
    client, conn = app
    _pay(conn, "a", None, raw="NEFT-N123450001234-TARINI KULKARNI")
    conn.commit()
    found = _suggest(client, "a")
    assert found["name"] == "Tarini Kulkarni"
    assert matched_transaction_ids(conn, found["match"]) == ["a"] and found["matches"] == 1


def test_a_line_that_names_nobody_suggests_nothing(app):
    client, conn = app
    _pay(conn, "a", None, raw="ATM WDL 123456")
    conn.commit()
    assert _suggest(client, "a") == {"name": "", "match": "", "existing": None, "matches": 0}


def test_the_person_who_already_matches_is_named(app):
    client, conn = app
    _pay(conn, "a", "TARINI KULKARNI")
    conn.commit()
    _post(client, name="Someone", upi="tarini")
    made = _post(client, name="Tarini", upi="tarini kulk", relationship="sister")
    assert _suggest(client, "a")["existing"] == {
        "id": made["id"], "name": "Tarini", "upi": "tarini kulk", "relationship": "sister"}


def test_an_unknown_transaction_is_not_found(app):
    client, _ = app
    assert client.get("/api/people/suggest", params={"transaction_id": "nope"}).status_code == 404


def test_what_is_suggested_can_be_saved_and_finds_the_transaction(app):
    client, conn = app
    for n, payee in enumerate(("TARINI KULKARNI", "MR OMKAR S K", "DR. TARINI KULK", "TA")):
        _pay(conn, f"p{n}", payee)
    conn.commit()
    for n in range(3):
        found = _suggest(client, f"p{n}")
        assert f"p{n}" in matched_transaction_ids(conn, found["match"])
        _post(client, name=f"{found['name']} {n}", upi=found["match"])
    assert _suggest(client, "p3")["match"] == ""  # too short to be one
