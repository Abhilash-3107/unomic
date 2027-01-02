"""The question "Who is this?": whom it is asked about, and what its answer does."""
from __future__ import annotations

import pytest
from changes_helpers import dump
from test_people_apply import _label, _labels, _patch, _pay, _post, _undo, app  # noqa: F401

from finance_copilot.actions import agent, get_action
from finance_copilot.db.queries.people import matched_transaction_ids
from finance_copilot.pipeline.annotate import auto_annotate
from finance_copilot.pipeline.counterparty import resolve_counterparty_key

PEER, FAMILY = ("Transfers", "Peer Transfer"), ("Transfers", "Family")


def _suggest(client, tid) -> dict:
    response = client.get("/api/people/suggest", params={"transaction_id": tid})
    assert response.status_code == 200, response.text
    return response.json()


def _pick(client, tid, label=PEER) -> str:
    response = client.post("/api/annotations/bulk-label", json={
        "transaction_ids": [tid], "label": {"category": label[0], "subcategory": label[1]}})
    assert response.status_code == 200, response.text
    return response.json()["change_id"]


def _say(client, *tids, name="Kiran", relationship="friend", status=200) -> dict:
    response = client.post("/api/people/who", json={
        "transaction_ids": list(tids), "name": name, "relationship": relationship})
    assert response.status_code == status, response.text
    return response.json()


def _kinds(conn) -> dict:
    return {tid: label[:2] for tid, label in _labels(conn).items()}


# --- exactly this payee -------------------------------------------------------------------


@pytest.mark.parametrize("vpa", [None, "kiran7@okaxis"])
def test_one_answer_moves_that_payee_and_no_shop_that_starts_alike(app, vpa):  # noqa: F811
    client, conn = app
    for tid in ("k1", "k2", "k3"):
        _pay(conn, tid, "KIRAN", vpa=vpa)
    for tid, payee in (("s1", "KIRAN STORES"), ("s2", "KIRANA BAZAAR"), ("s3", "SHREE KIRAN")):
        _pay(conn, tid, payee)
    for tid in ("k1", "k2", "s1", "s2", "s3"):
        _label(conn, tid, "Shopping")
    conn.commit()
    picked = _pick(client, "k1")
    before = _kinds(conn)
    out = _say(client, "k1")
    assert sorted(out["moved"]) == ["k1", "k2", "k3"]
    assert {t: _kinds(conn).get(t) for t in ("k1", "k2", "k3")} == dict.fromkeys(("k1", "k2", "k3"), PEER)
    assert {t: _kinds(conn)[t] for t in ("s1", "s2", "s3")} == {t: before[t] for t in ("s1", "s2", "s3")}
    # And so for those that come later.
    _pay(conn, "k4", "KIRAN", vpa=vpa)
    _pay(conn, "s4", "KIRAN STORES")
    conn.commit()
    auto_annotate(conn)
    assert _kinds(conn)["k4"] == PEER and _kinds(conn).get("s4") != PEER
    [person] = client.get("/api/people").json()
    assert person["stats"]["matched"] == 4 and person["upi"] is None
    listed = client.get("/api/transactions", params={"person": person["id"]}).json()
    assert sorted(t["id"] for t in listed) == ["k1", "k2", "k3", "k4"]
    assert _undo(client, out["change_id"]) and _undo(client, picked)


def test_two_people_of_one_first_name_are_told_apart_by_their_address(app):  # noqa: F811
    client, conn = app
    _pay(conn, "a", "KIRAN", vpa="kiran7@okaxis")
    _pay(conn, "b", "KIRAN", vpa="kiran9@ybl")
    conn.commit()
    _pick(client, "a")
    assert _say(client, "a")["moved"] == ["a"]
    assert _suggest(client, "b")["existing"] is None


def test_a_bank_transfer_is_known_by_the_whole_name_it_prints(app):  # noqa: F811
    client, conn = app
    _pay(conn, "a", None, raw="NEFT-N123450001234-TARINI KULKARNI-RENT")
    _pay(conn, "b", None, raw="IMPS/123450001234/TARINI KULKARNI/Flat")
    _pay(conn, "c", None, raw="NEFT-N123450001235-TARINI KULKARNI TEXTILES")
    conn.commit()
    _pick(client, "a")
    assert sorted(_say(client, "a", name="Tarini")["moved"]) == ["a", "b"]


def test_a_person_added_by_hand_still_finds_by_the_words_typed(app):  # noqa: F811
    client, conn = app
    for tid, payee in (("a", "KIRAN"), ("b", "KIRAN RAO")):
        _pay(conn, tid, payee)
    conn.commit()
    assert _post(client, name="Kiran", upi="kiran")["updated"] == 2


def test_the_person_follows_the_payee_when_the_bank_prints_more_of_the_name(app):  # noqa: F811
    client, conn = app
    _pay(conn, "a", "TARINI KULKARN")
    conn.commit()
    _pick(client, "a")
    _say(client, "a", name="Tarini")
    assert resolve_counterparty_key(conn, "TARINI KULKARNI") == "TARINI KULKARNI"
    conn.commit()
    _pay(conn, "b", "TARINI KULKARNI")
    conn.commit()
    assert _suggest(client, "b")["existing"]["name"] == "Tarini"


# --- one change ---------------------------------------------------------------------------


@pytest.mark.parametrize("picked, relationship, now", [
    (PEER, "friend", PEER), (PEER, "colleague", PEER), (PEER, "landlord", PEER), (PEER, "other", PEER),
    (PEER, "family", FAMILY), (FAMILY, "family", FAMILY),
])
def test_an_answer_is_one_change_and_goes_back_exactly(app, picked, relationship, now):  # noqa: F811
    client, conn = app
    for n, day in enumerate(("2026-08-03", "2026-09-04", "2026-10-05")):
        _pay(conn, f"p{n}", "TARINI KULKARNI", day=day)
    _label(conn, "p0", "Food & Dining")
    _label(conn, "p2", "Shopping")
    conn.commit()
    before = dump(conn)
    first = _pick(client, "p2", picked)
    out = _say(client, "p2", name="Tarini Kulkarni", relationship=relationship)
    assert out["person"] | {"id": None} == {"id": None, "name": "Tarini Kulkarni", "relationship": relationship}
    assert out["label"] == {"category": now[0], "subcategory": now[1]}
    assert sorted(out["moved"]) == ["p0", "p1", "p2"] and out["stayed"] == []
    assert set(_kinds(conn).values()) == {now}
    for change in (out["change_id"], first):
        assert _undo(client, change)["left"] == []
    assert dump(conn) == before


def test_a_category_chosen_on_purpose_is_not_replaced(app):  # noqa: F811
    client, conn = app
    _pay(conn, "a", "TARINI KULKARNI")
    conn.commit()
    _pick(client, "a", FAMILY)
    out = _say(client, "a", relationship="friend")
    assert _kinds(conn) == {"a": FAMILY}
    assert out["moved"] == [] and out["stayed"] == [{"transaction_id": "a", "category": "Transfers", "subcategory": "Family"}]


@pytest.mark.parametrize("since", ["answered", "closed"])
def test_it_says_what_a_transaction_has_when_it_could_not_follow(app, since):  # noqa: F811
    client, conn = app
    _pay(conn, "a", "TARINI KULKARNI")
    conn.commit()
    _pick(client, "a")
    if since == "answered":
        _pick(client, "a", ("Shopping", None))
    else:
        conn.execute("INSERT INTO month_closes (month, summary) VALUES ('2026-10', '{}')")
        conn.commit()
    kept = {"answered": ("Shopping", None), "closed": PEER}[since]
    out = _say(client, "a", relationship="family")
    assert [(s["category"], s["subcategory"]) for s in out["stayed"]] == [kept] and out["moved"] == []
    assert _kinds(conn) == {"a": kept} and out["person"]["relationship"] == "family"


def test_the_payees_own_earlier_answers_stay_and_are_offered(app):  # noqa: F811
    client, conn = app
    for tid in ("new", "own", "guess"):
        _pay(conn, tid, "TARINI KULKARNI")
    conn.commit()
    _pick(client, "own", ("Shopping", None))
    _pick(client, "new")
    _say(client, "new")
    assert _kinds(conn)["own"] == ("Shopping", None)
    ann = client.get("/api/transactions/new").json()["annotation_id"]

    def others(**more):
        found = client.get(f"/api/annotations/{ann}/similar", params={"same_payee": True, **more}).json()
        return [(s["transaction_id"], s["own"]) for s in found if s["differs"]]

    assert others() == [] and others(own=True) == [("own", True)]
    target = {"transaction_ids": ["own"]}
    assert client.post(f"/api/annotations/{ann}/apply-to-similar", json=target).json()["applied"] == 0
    assert client.post(f"/api/annotations/{ann}/apply-to-similar", json={**target, "own": True}).json()["applied"] == 1
    assert _kinds(conn)["own"] == PEER


# --- someone who is there already ---------------------------------------------------------


def test_someone_of_that_name_is_linked_and_keeps_what_they_had(app):  # noqa: F811
    client, conn = app
    _pay(conn, "a", "TARINI KULKARNI")
    _pay(conn, "b", "T K DESIGN", vpa="tk@ybl")
    conn.commit()
    made = _post(client, name="Tarini Kulkarni", upi="tk@ybl", relationship="sister")
    found = _suggest(client, "a")
    assert found["existing"] is None and found["namesake"] == {
        "id": made["id"], "name": "Tarini Kulkarni", "relationship": "sister"}
    _pick(client, "a", FAMILY)
    out = _say(client, "a", name=" tarini kulkarni ", relationship="family")
    # Family already, and said more closely than by this answer.
    assert out["person"] == {"id": made["id"], "name": "Tarini Kulkarni", "relationship": "sister"}
    [person] = client.get("/api/people").json()
    assert (person["upi"], person["stats"]["matched"]) == ("tk@ybl", 2)


def test_who_matches_already_is_told_and_can_be_renamed(app):  # noqa: F811
    client, conn = app
    _pay(conn, "a", "TARINI KULKARNI")
    conn.commit()
    _post(client, name="Someone", upi="tarini")
    made = _post(client, name="Tarini", upi="tarini kulk")
    assert _suggest(client, "a")["existing"] == {"id": made["id"], "name": "Tarini", "relationship": None}
    _pick(client, "a")
    assert _say(client, "a", name="Taru")["person"] == {"id": made["id"], "name": "Taru", "relationship": "friend"}
    assert len(client.get("/api/people").json()) == 2


def test_the_user_is_nobodys_namesake(app):  # noqa: F811
    client, conn = app
    _pay(conn, "a", "TARINI KULKARNI")
    conn.commit()
    _post(client, name="Tarini Kulkarni", relationship="self")
    assert _suggest(client, "a")["namesake"] is None


def test_a_later_change_by_hand_keeps_the_payee(app):  # noqa: F811
    client, conn = app
    _pay(conn, "a", "TARINI KULKARNI")
    _pay(conn, "b", "TARINI KULKARNI")
    conn.commit()
    _pick(client, "a")
    person = _say(client, "a")["person"]
    _patch(client, person, relationship="sister")
    assert _kinds(conn)["b"] == FAMILY
    _patch(client, person, upi="omkar")
    assert _kinds(conn)["b"] == FAMILY


# --- whom it is asked about ---------------------------------------------------------------


def test_a_name_is_suggested_from_the_payee(app):  # noqa: F811
    client, conn = app
    _pay(conn, "a", "MS TARINI  KULK")
    _pay(conn, "b", "tarini.kulkarni7@okaxis", vpa="tarini.kulkarni7@okaxis")
    _pay(conn, "c", "9000000001@ybl", vpa="9000000001@ybl")
    _pay(conn, "d", "OMKAR DESAI")
    conn.execute("INSERT INTO payee_names (counterparty_key, name) VALUES ('OMKAR DESAI', 'Omi')")
    conn.commit()
    assert [_suggest(client, tid)["name"] for tid in "abcd"] == ["Tarini Kulk", "Tarini Kulkarni", "", "Omi"]
    assert all(_suggest(client, tid)["payee"] for tid in "abcd")


@pytest.mark.parametrize("line, name", [
    ("NEFT-N123450001234-TARINI KULKARNI-RENT", "Tarini Kulkarni"),
    ("IMPS-TARINI-RENT SHARE", "Tarini"),
    ("NEFT DR-HDFC BANK-TO MS TARINI KULKARNI", "Tarini Kulkarni"),
])
def test_a_bank_transfer_line_still_suggests_someone(app, line, name):  # noqa: F811
    client, conn = app
    _pay(conn, "a", None, raw=line)
    conn.commit()
    found = _suggest(client, "a")
    assert found["name"] == name and found["payee"]


@pytest.mark.parametrize("payee, raw", [
    (None, "ATM WDL 123456"), (None, "ATM WITHDRAWAL SBI KORAMANGALA"), (None, "CHQ PAID 000123 TARINI"),
    (None, "SMS CHARGES OCT"), (None, "ANNUAL MAINTENANCE CHARGES"), (None, "NEFT 123450001234"),
    (None, "NEFT-N123450001234-CLEARVIEW SERVICES LTD"),
    ("KIRAN STORES", None), ("KIRANA BAZAAR", None), ("CHARUL MEDICALS", None),
])
def test_it_is_not_asked_where_there_is_no_person(app, payee, raw):  # noqa: F811
    client, conn = app
    _pay(conn, "a", payee, raw=raw)
    conn.commit()
    assert _suggest(client, "a")["payee"] is None
    _pick(client, "a")
    _say(client, "a", status=422)


def test_a_rent_note_does_not_hide_the_landlord(app):  # noqa: F811
    client, conn = app
    _pay(conn, "a", "TARINI KULKARNI", note="house rent")
    conn.commit()
    assert _suggest(client, "a")["payee"]


def test_an_unknown_transaction_is_not_found(app):  # noqa: F811
    client, _ = app
    assert client.get("/api/people/suggest", params={"transaction_id": "nope"}).status_code == 404
    _say(client, "nope", status=404)


def test_no_assistant_has_it_as_a_tool():
    assert get_action("name_payee").app_only
    for origin in ("mcp", "chat"):
        assert "name_payee" not in {t.name for t in agent.tools(origin)}


def test_a_match_in_its_own_words_is_what_the_token_finder_takes(app):  # noqa: F811
    _, conn = app
    _pay(conn, "a", "KIRAN")
    _pay(conn, "b", "KIRAN RAO")
    conn.commit()
    assert matched_transaction_ids(conn, "=kiran") == ["a"] and matched_transaction_ids(conn, "kiran") == ["a", "b"]


def test_the_numbers_and_the_groups_of_money_know_them_by_payee(app):  # noqa: F811
    from finance_copilot.actions import run

    client, conn = app
    _pay(conn, "a", "KIRAN")
    _pay(conn, "b", "KIRAN RAO")
    conn.commit()
    _pick(client, "a")
    person = _say(client, "a")["person"]["id"]
    got = run(conn, "get_person", {"id": person})
    assert (got.facts.match, got.facts.payments) == ("kiran", 1) and got.link.endswith(f"person={person}")
    assert run(conn, "search_payments", {"filter": {"person": person}}).facts.count == 1
    [by] = [g for g in run(conn, "summarise_payments", {"group_by": "person"}).rows if g.id == person]
    assert by.count == 1


def test_the_history_names_the_payee(app):  # noqa: F811
    client, conn = app
    _pay(conn, "a", None, raw="NEFT-N123450001234-TARINI KULKARNI-RENT")
    conn.commit()
    _pick(client, "a")
    shown = client.get(f"/api/changes/{_say(client, 'a')['change_id']}").json()
    said = str(shown["rows"])
    assert "tarini kulkarni" in said and "line:" not in said and "=" not in said


def test_the_users_own_address_is_not_taken_for_the_person(app):  # noqa: F811
    client, conn = app
    _pay(conn, "a", "TARINI KULKARNI")
    conn.commit()
    me = _post(client, name="Me", upi="tarini", relationship="self")
    assert _suggest(client, "a")["existing"] is None
    _pick(client, "a")
    assert _say(client, "a")["person"]["id"] != me["id"]
