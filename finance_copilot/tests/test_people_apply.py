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
from finance_copilot.db.queries import people
from finance_copilot.db.queries.app_settings import set_you
from finance_copilot.db.queries.people import matched_transaction_ids, person_token_matches
from finance_copilot.models.annotation import AnnotationCreate, ReasoningTrace
from finance_copilot.pipeline import annotate
from finance_copilot.pipeline.annotate import auto_annotate
from finance_copilot.pipeline.pairing import pair_transfers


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


@pytest.mark.parametrize("again", ["deleted", "cleared", "older release"])
def test_what_a_person_gave_earlier_follows_even_when_nobody_in_the_list_would_give_it_now(app, again):
    client, conn = app
    _pay(conn, "p", "TARINI KULKARNI")
    conn.commit()
    first = _post(client, name="Tarini", upi="tarini kulk", relationship="self")
    assert _labels(conn)["p"][0] == "Self Transfers"
    if again == "deleted":
        client.delete(f"/api/people/{first['id']}")
        now = _post(client, name="Tarini K", upi="tarini kulk", relationship="friend")
    elif again == "cleared":
        _patch(client, first, upi=None, relationship="friend")
        now = _patch(client, first, upi="tarini")
    else:  # a release that changed the person and nothing else
        conn.execute("UPDATE people SET relationship = 'colleague'")
        conn.commit()
        now = _patch(client, first, relationship="friend")
    assert now["updated"] == 1
    assert _labels(conn)["p"] == ("Transfers", "Peer Transfer", "rule")


@pytest.mark.parametrize("line", [
    "NEFT-N123450001234-TARINI KULKARNI-RENT", "IMPS/123450001234/TARINI KULKARNI", "RTGS TARINI KULKARNI"])
def test_a_bank_transfer_already_there_follows_the_person(app, line):
    client, conn = app
    _pay(conn, "p", None, raw=line)
    _pay(conn, "shop", None, raw="NEFT SWIGGY TARINI KULKARNI")
    conn.commit()
    auto_annotate(conn)
    assert _labels(conn)["p"] == ("Transfers", "Peer Transfer", "rule")
    shop = _labels(conn)["shop"]
    assert shop[0] == "Food & Dining"
    made = _post(client, name="Tarini", upi="tarini kulk", relationship="sister")
    assert made["updated"] == 1
    assert _labels(conn) == {"p": ("Transfers", "Family", "rule"), "shop": shop}


def test_the_change_says_when_the_month_no_longer_counts_it(app):
    client, conn = app
    for n in range(3):
        _pay(conn, f"p{n}", "TARINI KULKARNI")
        _label(conn, f"p{n}", "Shopping")
    conn.commit()
    friend = _post(client, name="Tarini", upi="tarini", relationship="friend")
    assert friend["updated"] == 3 and friend["consequence"] is None
    asked = changes.propose_or_apply(
        conn, "update_person", {"person_id": friend["id"], "relationship": "self"}, actor="chat")
    told = "These 3 transactions will no longer count as spending or income."
    assert client.get(f"/api/changes/{asked.change_id}").json()["consequence"] == told
    assert _patch(client, friend, relationship="self")["consequence"] == told
    assert _patch(client, friend, relationship="friend")["consequence"] == (
        "These 3 transactions will count as spending or income again.")
    _pay(conn, "one", "OMKAR DESHPANDE")
    conn.commit()
    assert _post(client, name="Me", upi="omkar", relationship="self")["consequence"] == (
        "This transaction will no longer count as spending or income.")


LINES = {
    # The sender, and then the account holder: money in from someone else.
    "client": ("NEFT CR-HDFC0001234-LUMEN DESIGNS-VIHAAN PRAKASH SATHE-N12345", "credit", "Transfers"),
    "salary": ("NEFT CR-HDFC0001234-LUMEN DESIGNS-VIHAAN PRAKASH SATHE-SALARY OCT", "credit", "Income"),
    "pay": ("NEFT CR-VIHAAN PRAKASH SATHE-SALARY OCT", "credit", "Income"),
    "rent": ("IMPS/P2A/123450001234/VIHAAN PRAKASH SATHE/OMKAR DESHPANDE/RENT", "debit", "Transfers"),
    "own": ("NEFT-HDFC0001234-VIHAAN PRAKASH SATHE", "debit", "Self Transfers"),
    "upi": (None, "debit", "Self Transfers"),
}


def _seed_lines(conn):
    for tid, (raw, direction, _) in LINES.items():
        _pay(conn, tid, None if raw else "VIHAAN PRAKASH SATHE", raw=raw, direction=direction)
    conn.commit()


@pytest.mark.parametrize("first", ["person", "transactions"])
def test_the_users_own_entry_hides_no_money_from_someone_else(app, monkeypatch, first):
    client, conn = app
    monkeypatch.setattr(settings, "llm_provider", "none")
    monkeypatch.setattr(settings, "embedding_provider", "none")
    me = {"name": "Me", "upi": "vihaan prakash", "relationship": "self"}
    if first == "person":
        _post(client, **me)
        _seed_lines(conn)
        auto_annotate(conn)
    else:
        _seed_lines(conn)
        auto_annotate(conn)
        assert _post(client, **me)["updated"] == 2
    assert {tid: label[0] for tid, label in _labels(conn).items()} == {tid: want for tid, (_, _, want) in LINES.items()}


NAME_REASON, ENTRY_REASON = "This looks like your own name", "This matches your own entry in People"


@pytest.mark.parametrize("match, line, direction, reason", [
    ("vihaan prakash", "NEFT CR-UTIB0000004-AXIS BANK LTD-VIHAAN PRAKASH SATHE", "credit", NAME_REASON),
    ("vihaan prakash", "NEFT-HDFC BANK-VIHAAN PRAKASH SATHE", "debit", NAME_REASON),
    ("vihaan prakash", "IMPS/P2A/123450001234/VIHAAN PRAKASH SATHE/OMKAR/HDFC", "debit", NAME_REASON),
    ("vihaan prakash", "NEFT-VIHAAN PRAKASH SATHE-RENT", "debit", NAME_REASON),
    ("vihaan prakash", "NEFT-HDFC0001234-VIHAAN PRAKASH SATHE", "debit", None),
    ("vihaan prakash", "NEFT-KKBK-VIHAAN PRAKASH SATHE-SAVINGS ACCOUNT", "debit", None),
    ("xx4321", "NEFT CR-HDFC0001234-LUMEN DESIGNS-A/C XX4321", "credit", ENTRY_REASON),
    ("xx4321", "NEFT TO A/C XX4321 HDFC0001234", "debit", None),
    ("xx4321", "NEFT-VIHAAN PRAKASH SATHE-A/C XX4321", "debit", None),
])
def test_the_users_own_entry_settles_only_a_line_that_says_nothing_else(app, match, line, direction, reason):
    client, conn = app
    conn.execute("INSERT INTO accounts (id, bank_name) VALUES ('a1', 'kotak'), ('a2', 'sbi')")
    conn.execute("UPDATE statements SET account_id = 'a1'")
    conn.execute("INSERT INTO statements (id, bank_name, parser_version, statement_month, account_id) "
                 "VALUES ('s2', 'sbi', '1', '2026-10', 'a2')")
    _pay(conn, "a", None, raw=line, direction=direction)
    _pay(conn, "b", "OMKAR DESHPANDE", direction="debit" if direction == "credit" else "credit")
    conn.execute("UPDATE transactions SET statement_id = 's2' WHERE id = 'b'")
    set_you(conn, bank_name="Vihaan Prakash Sathe" if match == "xx4321" else None)
    conn.commit()
    made = _post(client, name="Me", upi=match, relationship="self")
    assert made["updated"] == 1 and (made["consequence"] is None) is (reason is not None)
    row = client.get("/api/transactions/a").json()
    assert (row["category"], row["waiting_reason"]) == ("Self Transfers", reason)
    queued = {i["transaction_id"]: i for i in client.get("/api/annotations/review-queue").json()}
    assert ("a" in queued) is (reason is not None)
    if reason:
        assert reason in [s["reason"] for s in queued["a"]["suggestions"]]
    assert len(pair_transfers(conn)) == (reason is None)


def test_another_person_who_surely_matches_goes_before_a_guess_about_the_user(app):
    client, conn = app
    _pay(conn, "a", None, raw="IMPS/P2A/123450001234/VIHAAN PRAKASH SATHE/OMKAR/HDFC")
    conn.commit()
    _post(client, name="Me", upi="vihaan prakash", relationship="self")
    assert _post(client, name="Omkar", upi="omkar", relationship="friend")["updated"] == 1
    assert _labels(conn)["a"] == ("Transfers", "Peer Transfer", "rule")


def test_someone_who_becomes_the_user_lets_go_of_money_from_others(app):
    client, conn = app
    _seed_lines(conn)
    person = _post(client, name="Me", upi="vihaan prakash", relationship="friend")
    _patch(client, person, relationship="self")
    assert {tid: label[0] for tid, label in _labels(conn).items()} == {tid: want for tid, (_, _, want) in LINES.items()}


def test_the_users_own_entry_is_no_sign_of_a_pair_on_money_from_someone_else(app):
    client, conn = app
    conn.execute("INSERT INTO accounts (id, bank_name) VALUES ('a1', 'kotak'), ('a2', 'sbi')")
    conn.execute("UPDATE statements SET account_id = 'a1'")
    conn.execute("INSERT INTO statements (id, bank_name, parser_version, statement_month, account_id) "
                 "VALUES ('s2', 'sbi', '1', '2026-10', 'a2')")
    _pay(conn, "in", None, raw=LINES["client"][0], direction="credit")
    _pay(conn, "out", "OMKAR DESHPANDE")
    conn.execute("UPDATE transactions SET statement_id = 's2' WHERE id = 'out'")
    conn.commit()
    _post(client, name="Me", upi="vihaan prakash", relationship="self")
    assert pair_transfers(conn) == []


def test_a_label_the_user_wrote_on_still_follows_and_keeps_what_they_wrote(app):
    client, conn = app
    for tid in ("tagged", "named"):
        _pay(conn, tid, "TARINI KULKARNI")
    _pay(conn, "line", None, raw="NEFT-TARINI KULKARNI")
    conn.commit()
    auto_annotate(conn)
    person = _post(client, name="Tarini", upi="tarini kulk", relationship="self")
    conn.execute("UPDATE annotations SET tags = '[\"transfer\", \"self\", \"goa trip\"]' "
                 "WHERE transaction_id IN ('tagged', 'line')")
    conn.execute("UPDATE annotations SET merchant = 'Taru from school' WHERE transaction_id = 'named'")
    conn.commit()
    assert _patch(client, person, relationship="sister")["updated"] == 3
    rows = {r["transaction_id"]: dict(r) for r in conn.execute("SELECT * FROM annotations")}
    assert {r["subcategory"] for r in rows.values()} == {"Family"}
    assert json.loads(rows["tagged"]["tags"]) == json.loads(rows["line"]["tags"]) == ["transfer", "family", "goa trip"]
    assert rows["named"]["merchant"] == "Taru from school" and rows["tagged"]["merchant"] == "Tarini"
    # Renaming the person changes the name the app wrote, not the one the user did.
    assert _patch(client, person, name="Tarini K")["updated"] == 2


def test_what_the_user_wrote_stays_when_a_match_lets_go(app):
    client, conn = app
    _pay(conn, "wrong", "TARINI TEXTILES")
    conn.commit()
    person = _post(client, name="Tarini", upi="tarini")
    conn.execute("UPDATE annotations SET tags = '[\"transfer\", \"peer\", \"diwali\"]', merchant = 'Saree shop'")
    conn.commit()
    _patch(client, person, upi="tarini kulk")
    row = conn.execute("SELECT * FROM annotations").fetchone()
    assert (row["category"], row["merchant"], json.loads(row["tags"])) == ("Uncategorized", "Saree shop", ["diwali"])
    assert [i["transaction_id"] for i in client.get("/api/annotations/review-queue").json()] == ["wrong"]


def test_a_cash_withdrawal_is_no_persons_label(app):
    client, conn = app
    _pay(conn, "atm", None, raw="ATM WITHDRAWAL TARINI NAGAR")
    conn.commit()
    auto_annotate(conn)
    before = _labels(conn)
    assert before["atm"] == ("Transfers", "ATM Withdrawal", "rule")
    assert _post(client, name="Tarini", upi="tarini", relationship="sister")["updated"] == 0
    assert _labels(conn) == before


# --- while a job runs ------------------------------------------------------------------


def test_a_person_added_while_the_model_is_asked_is_not_overwritten(app, monkeypatch):
    """The job read People before the person was there and answers after."""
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


def _elsewhere(name, data):
    """Make a change as another request would, on a connection of its own."""
    other = get_connection(settings.db_path)
    try:
        return changes.apply_now(other, name, data)[0]
    finally:
        other.close()


def test_deciding_again_does_not_overwrite_a_person_added_meanwhile(app, monkeypatch):
    client, conn = app
    _pay(conn, "p", "TARINI KULKARNI")
    _label(conn, "p", "Shopping", "llm", 0.5)
    conn.commit()
    decide = annotate.rule_annotation

    def slow(own, txn, *args, **kwargs):
        if own is conn and not conn.in_transaction:  # the person arrives after this one was decided
            _elsewhere("add_person", {"name": "Tarini", "upi": "tarini", "relationship": "sister"})
            return (AnnotationCreate(transaction_id=txn["id"], category="Travel", confidence=0.95, source="learned_rule"),
                    ReasoningTrace(stage="learned_rule", final_confidence=0.95))
        return decide(own, txn, *args, **kwargs)

    monkeypatch.setattr(annotate, "rule_annotation", slow)
    assert annotate.reevaluate_machine_labels(conn, ["p"], reason="rescore") == []
    assert _labels(conn) == {"p": ("Transfers", "Family", "rule")}


@pytest.mark.parametrize("change", ["deleted", "changed"])
@pytest.mark.parametrize("guess", [True, False])
def test_deciding_again_hears_of_a_person_who_left_meanwhile(app, monkeypatch, change, guess):
    client, conn = app
    for tid, payee in (("p", "TARINI KULKARNI"), ("q", "OMKAR DESHPANDE")):
        _pay(conn, tid, payee)
        if guess:
            _label(conn, tid, "Shopping", "llm", 0.5)
    conn.commit()
    for pid, upi in (("t", "tarini"), ("o", "omkar")):
        conn.execute("INSERT INTO people (id, name, upi, relationship) VALUES (?, ?, ?, 'self')", (pid, upi, upi))
    conn.commit()
    look, seen = annotate.ids_touching_closed, []

    def slow(own, ids):
        if own is conn:
            seen.append(ids)
        if own is conn and len(seen) == 1:  # the first look is before anything is decided
            real = annotate.rule_annotation

            def decide(c, txn, *args, **kwargs):
                out = real(c, txn, *args, **kwargs)
                if c is conn and txn["id"] == "q" and not conn.in_transaction:
                    monkeypatch.setattr(annotate, "rule_annotation", real)
                    if change == "deleted":
                        _elsewhere("delete_person", {"person_id": "t"})
                    else:
                        _elsewhere("update_person", {"person_id": "t", "upi": "tarini desh"})
                return out

            monkeypatch.setattr(annotate, "rule_annotation", decide)
        return look(own, ids)

    monkeypatch.setattr(annotate, "ids_touching_closed", slow)
    changed = annotate.reevaluate_machine_labels(conn, ["p", "q"], reason="rescore")
    assert [c["transaction_id"] for c in changed] == ["q"]
    labels = _labels(conn)
    assert labels["q"][0] == "Self Transfers"
    assert labels.get("p", ("none",))[0] == ("Shopping" if guess else "none")


def test_a_remembered_label_whose_answer_is_gone_is_asked_again_when_people_changed_too(app, monkeypatch):
    client, conn = app
    _pay(conn, "p", "TARINI KULKARNI")
    _label(conn, "p", "Shopping", "learned_rule", 0.95)
    conn.execute("INSERT INTO people (id, name, upi, relationship) VALUES ('t', 'Tarini', 'tarini', 'self')")
    conn.commit()
    real = annotate.rule_annotation

    def decide(c, txn, *args, **kwargs):
        out = real(c, txn, *args, **kwargs)
        if c is conn and not conn.in_transaction:
            _elsewhere("delete_person", {"person_id": "t"})
        return out

    monkeypatch.setattr(annotate, "rule_annotation", decide)
    [changed] = annotate.reevaluate_machine_labels(conn, ["p"], reason="rescore")
    assert (changed["category"], changed["resolved"]) == ("Shopping", False)


def _job(monkeypatch, conn, after_deciding, times=1, **kwargs):
    """Run a sorting job with no model, and `after_deciding` after each of the first `times`
    decisions made outside the write lock."""
    monkeypatch.setattr(settings, "llm_provider", "none")
    monkeypatch.setattr(settings, "embedding_provider", "none")
    real, made = annotate.rule_annotation, []

    def decide(c, txn, *args, **kw):
        out = real(c, txn, *args, **kw)
        if c is conn:
            made.append(conn.in_transaction)
            if not conn.in_transaction and made.count(False) <= times:
                after_deciding()
        return out

    monkeypatch.setattr(annotate, "rule_annotation", decide)
    auto_annotate(conn, **kwargs)
    return made


def test_a_job_hears_of_an_answer_undone_while_it_runs(app, monkeypatch):
    client, conn = app
    for tid in ("answered", "new"):
        _pay(conn, tid, "MEERA JOSHI")
    conn.commit()
    other = get_connection(settings.db_path)
    change = changes.apply_now(other, "set_category", {"transaction_ids": ["answered"], "values": {
        "category": "Self Transfers", "subcategory": "Self Transfer"}})[1]
    conn.execute("DELETE FROM annotations WHERE transaction_id = 'new'")
    conn.commit()
    _job(monkeypatch, conn, lambda: changes.undo(other, change), transaction_ids=["new"])
    other.close()
    assert _labels(conn) == {}


def test_a_job_decides_once_when_only_it_writes_and_ends_when_others_always_do(app, monkeypatch):
    client, conn = app
    for n in range(25):
        _pay(conn, f"p{n:02}", "TARINI KULKARNI")
    conn.execute("INSERT INTO people (id, name, upi) VALUES ('t', 'Tarini', 'tarini')")
    conn.commit()

    def progress(done, total):  # the job's own writes
        conn.execute("UPDATE statements SET parser_version = hex(randomblob(8))")
        conn.commit()

    with monkeypatch.context() as patch:
        assert _job(patch, conn, lambda: None, progress_cb=progress) == [False] * 25
    assert len(_labels(conn)) == 25
    conn.execute("DELETE FROM annotations")
    conn.commit()
    other = get_connection(settings.db_path)

    def busy():
        other.execute("UPDATE statements SET parser_version = hex(randomblob(8))")
        other.commit()

    made = _job(monkeypatch, conn, busy, times=10**6)
    other.close()
    assert len(_labels(conn)) == 25 and made.count(True) == 25 and made.count(False) <= 75


@pytest.mark.parametrize("stage", ["rules", "model"])
def test_a_month_closed_while_a_job_runs_is_left_out_of_it(app, monkeypatch, stage):
    from finance_copilot.pipeline.llm import AnnotationResponse

    client, conn = app
    payee = "TARINI KULKARNI" if stage == "rules" else "ZQX VENDOR"
    _pay(conn, "a", payee)
    _pay(conn, "b", payee + " TWO", day="2026-11-05")
    conn.execute("INSERT INTO people (id, name, upi) VALUES ('t', 'Tarini', 'tarini')")
    conn.commit()
    other = get_connection(settings.db_path)

    def close():
        other.execute(*label("a", "Gifts", "manual", 1.0))
        other.commit()
        other.execute("INSERT INTO month_closes (month, summary) VALUES ('2026-10', '{}')")
        other.commit()

    if stage == "rules":
        _job(monkeypatch, conn, close)
    else:
        asked = []
        monkeypatch.setattr(settings, "llm_provider", "ollama")
        monkeypatch.setattr(settings, "embedding_provider", "none")

        def model(txn, categories):
            if not asked:
                close()
            asked.append(txn["id"])
            return AnnotationResponse(category="Shopping", confidence=0.9)

        monkeypatch.setattr(annotate, "annotate_transaction_llm", model)
        assert auto_annotate(conn).llm_annotated == 1
    other.close()
    labels = _labels(conn)
    assert labels["a"][::2] == ("Gifts", "manual") and labels["b"][0] in ("Transfers", "Shopping")


def test_a_job_hears_of_a_person_deleted_while_it_runs(app, monkeypatch):
    client, conn = app
    monkeypatch.setattr(settings, "llm_provider", "none")
    monkeypatch.setattr(settings, "embedding_provider", "none")
    for n in range(25):
        _pay(conn, f"p{n:02}", "TARINI KULKARNI")
    conn.commit()
    conn.execute("INSERT INTO people (id, name, upi, relationship) VALUES ('t', 'Tarini', 'tarini', 'self')")
    conn.commit()
    seen = []

    def progress(done, total):
        if not seen:
            _elsewhere("delete_person", {"person_id": "t"})  # refused if the job still held the lock
        seen.append(done)

    auto_annotate(conn, progress_cb=progress)
    assert 0 < len(_labels(conn)) < 25
    assert seen[-1] == 25


def test_the_numbers_of_a_person_ask_about_each_payee_once(app, monkeypatch):
    client, conn = app
    for n in range(30):
        _pay(conn, f"p{n}", "TARINI KULKARNI" if n % 2 else "OMKAR DESHPANDE")
    _pay(conn, "line", None, raw="NEFT-TARINI KULKARNI")
    conn.commit()
    _post(client, name="Tarini", upi="tarini kulk")
    asked = []
    real = people.person_token_matches
    monkeypatch.setattr(people, "person_token_matches", lambda *a: asked.append(a) or real(*a))
    [stats] = people.people_transaction_stats(conn).values()
    assert stats["matched"] == 16 and len(asked) == 3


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
    assert _suggest(client, "a") == {"name": "Tarini Kulk", "match": "tarini kulk", "existing": None, "matches": 2, "namesake": None}


def test_a_one_word_payee_is_matched_by_its_address_when_there_is_one(app):
    client, conn = app
    _pay(conn, "a", "TARINI", vpa="tarini.k@okaxis")
    _pay(conn, "b", "TARINI DESHPANDE")
    _pay(conn, "c", "OMKAR")
    conn.commit()
    assert _suggest(client, "a") == {
        "name": "Tarini", "match": "tarini.k@okaxis", "existing": None, "matches": 1, "namesake": None}
    assert _suggest(client, "c")["match"] == "omkar"


def test_a_payee_that_is_an_address_gives_a_name_only_when_it_holds_one(app):
    client, conn = app
    _pay(conn, "a", "tarini.kulkarni7@okaxis", vpa="tarini.kulkarni7@okaxis")
    _pay(conn, "b", "9000000001@ybl", vpa="9000000001@ybl")
    conn.commit()
    assert _suggest(client, "a") == {
        "name": "Tarini Kulkarni", "match": "tarini.kulkarni7@okaxis", "existing": None, "matches": 1, "namesake": None}
    assert _suggest(client, "b") == {"name": "", "match": "9000000001@ybl", "existing": None, "matches": 1, "namesake": None}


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


@pytest.mark.parametrize("line, name, match", [
    ("NEFT-N123450001234-TARINI KULKARNI-RENT", "Tarini Kulkarni", "tarini kulkarni"),
    ("IMPS/123450001234/TARINI KULKARNI/Flat Rent", "Tarini Kulkarni", "tarini kulkarni"),
    ("IMPS-TARINI-RENT SHARE", "Tarini", "tarini"),
    ("NEFT-HDFC-TARINI KULKARNI-RENT", "Tarini Kulkarni", "tarini kulkarni"),
    ("NEFT DR-HDFC BANK-TO MS TARINI KULKARNI", "Tarini Kulkarni", "tarini kulkarni"),
])
def test_the_suggested_match_holds_no_note_and_no_bank(app, line, name, match):
    client, conn = app
    _pay(conn, "a", None, raw=line)
    conn.commit()
    found = _suggest(client, "a")
    assert (found["name"], found["match"], found["matches"]) == (name, match, 1)


def test_a_line_that_names_nobody_suggests_nothing(app):
    client, conn = app
    _pay(conn, "a", None, raw="ATM WDL 123456")
    conn.commit()
    assert _suggest(client, "a") == {"name": "", "match": "", "existing": None, "matches": 0, "namesake": None}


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


# --- someone of that name is in People already -------------------------------------------


def _namesake(client, tid, name=None) -> tuple | None:
    found = client.get("/api/people/suggest", params={"transaction_id": tid, **({"name": name} if name else {})}).json()
    same = found["namesake"]
    return same and (same["id"], same["can_take_match"])


def test_a_person_of_that_name_without_a_match_can_be_linked(app):
    client, conn = app
    _pay(conn, "a", "TARINI KULKARNI")
    conn.commit()
    assert _namesake(client, "a") is None
    made = _post(client, name="tarini kulkarni", relationship="friend")
    assert _namesake(client, "a") == (made["id"], True)
    assert _namesake(client, "a", "Taru") is None
    other = _post(client, name="Taru")
    assert _namesake(client, "a", " taru ") == (other["id"], True)


def test_a_namesake_is_linked_only_when_they_keep_every_transaction_they_have(app):
    client, conn = app
    _pay(conn, "a", "TARINI KULKARNI", vpa="tarini@okaxis")
    _pay(conn, "b", "TARINI KULKARNI", vpa="tk@ybl")
    _pay(conn, "c", "OMKAR DESAI")
    conn.commit()
    made = _post(client, name="Tarini Kulkarni", upi="tk@ybl")
    assert _namesake(client, "a") == (made["id"], True)
    _patch(client, made, upi="omkar")
    assert _namesake(client, "a") == (made["id"], False)


def test_neither_the_user_nor_who_matches_already_is_a_namesake(app):
    client, conn = app
    _pay(conn, "a", "TARINI KULKARNI")
    conn.commit()
    _post(client, name="Tarini Kulkarni", relationship="self")
    assert _namesake(client, "a") is None
    _post(client, name="Tarini Kulkarni", upi="tarini kulkarni")
    assert _namesake(client, "a") is None


# --- "Who is this?", as the screens ask it: the category first, then the person ------------


@pytest.mark.parametrize("relationship, subcategory", [
    ("friend", "Peer Transfer"), ("family", "Family"), ("colleague", "Peer Transfer"),
    ("landlord", "Peer Transfer"), ("other", "Peer Transfer"),
])
@pytest.mark.parametrize("picked", ["Peer Transfer", "Family"])
def test_the_picked_transaction_and_the_payees_others_follow_and_go_back(app, picked, relationship, subcategory):
    client, conn = app
    for n, day in enumerate(("2026-08-03", "2026-09-04", "2026-10-05")):
        _pay(conn, f"p{n}", "TARINI KULKARNI", day=day)
    _label(conn, "p0", "Food & Dining")
    _label(conn, "p2", "Shopping")
    conn.commit()
    before = dump(conn)

    def answer(subcategory, seen):
        response = client.post("/api/annotations/bulk-label", json={
            "transaction_ids": ["p2"], "label": {"category": "Transfers", "subcategory": subcategory}, "seen": [seen]})
        assert response.status_code == 200, response.text
        return response.json()["change_id"]

    changes_made = [answer(picked, {
        "transaction_id": "p2", "category": "Shopping", "subcategory": None, "source": "llm"})]
    found = _suggest(client, "p2")
    person = _post(client, name=found["name"], upi=found["match"], relationship=relationship)
    changes_made.append(person["change_id"])
    assert person["label"] == {"category": "Transfers", "subcategory": subcategory}
    if person["label"]["subcategory"] != picked:
        changes_made.append(answer(subcategory, {
            "transaction_id": "p2", "category": "Transfers", "subcategory": picked, "source": "manual"}))
    assert {c[:2] for c in _labels(conn).values()} == {("Transfers", subcategory)} and len(_labels(conn)) == 3
    assert person["updated"] == 2

    for change in reversed(changes_made):
        assert _undo(client, change)["left"] == []
    assert dump(conn) == before
