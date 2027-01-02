"""The name given to someone in People is what the app calls their transactions."""
from __future__ import annotations

import pytest
from test_people_apply import _label, _patch, _pay, _post, _undo, app  # noqa: F401
from test_who_is_this import _pick, _say


def _rows(client, **params) -> dict:
    return {t["id"]: t for t in client.get("/api/transactions", params=params).json()}


def _names(client, **params) -> dict:
    return {tid: t["payee"] for tid, t in _rows(client, **params).items()}


@pytest.fixture
def asha(app):  # noqa: F811
    """Two payments to ASHA VERMA, who is in People, one to a shop that starts alike."""
    client, conn = app
    for tid, payee in (("a1", "ASHA VERMA"), ("a2", "ASHA VERMA"), ("s1", "ASHA VERMA STORES")):
        _pay(conn, tid, payee)
        _label(conn, tid, "Shopping")
    conn.commit()
    _pick(client, "a1")
    return client, conn, _say(client, "a1", name="Asha Verma")["person"]


def test_a_new_name_is_shown_and_the_line_stays(asha):
    client, conn, person = asha
    before = _rows(client)
    labels = {t: (x["category"], x["source"]) for t, x in _rows(client, include="annotation").items()}
    out = _patch(client, person, name="Ashu")
    after = _rows(client)
    # Nothing but the name: who they are found by, and every category, stay.
    payees = conn.execute("SELECT payees FROM people WHERE id = ?", (person["id"],)).fetchone()[0]
    assert payees == '["=asha verma"]'
    assert {t: (x["category"], x["source"]) for t, x in _rows(client, include="annotation").items()} == labels
    assert (after["a1"]["payee"], after["a2"]["payee"], after["a1"]["payee_all"]) == ("Ashu", "Ashu", "Ashu")
    assert after["s1"]["payee"] == before["s1"]["payee"]
    for tid, row in after.items():
        assert row["raw_description"] == before[tid]["raw_description"]
        assert row["counterparty_key"] == before[tid]["counterparty_key"]
    # Also on one that comes later.
    _pay(conn, "a3", "ASHA VERMA")
    conn.commit()
    assert _names(client)["a3"] == "Ashu"
    _undo(client, out["change_id"])
    assert _names(client)["a1"] == "Asha Verma"


def test_search_finds_the_new_name_and_the_printed_one(asha):
    client, _, person = asha
    _patch(client, person, name="Ashu")
    assert set(_names(client, q="ashu")) == {"a1", "a2"}
    assert {"a1", "a2"} <= set(_names(client, q="asha verma"))


def test_the_last_name_given_is_the_one_shown(asha):
    client, _, person = asha
    assert client.put("/api/transactions/a1/payee-name", json={"name": "From the list"}).status_code == 200
    assert _names(client)["a2"] == "From the list"
    out = _patch(client, person, name="Ashu")
    assert _names(client)["a2"] == "Ashu"
    _undo(client, out["change_id"])
    assert _names(client)["a2"] == "From the list"


def test_one_payments_own_name_is_kept(asha):
    client, _, person = asha
    assert client.put("/api/transactions/a1/name", json={"name": "Trip share"}).status_code == 200
    _patch(client, person, name="Ashu")
    assert (_names(client)["a1"], _names(client)["a2"]) == ("Trip share", "Ashu")


def test_the_printed_name_is_back_once_it_is_not_them(asha):
    client, _, person = asha
    _patch(client, person, name="Ashu")
    _patch(client, person, remove_payee="asha verma")
    assert "Ashu" not in _names(client).values()


def test_a_typed_match_names_the_whole_payee_or_address_and_no_one_who_starts_alike(app):  # noqa: F811
    client, conn = app
    for tid, payee, vpa in (("b1", "RAVI NAIR", None), ("b2", "RAVI NAIR STORES", None),
                            ("b3", "MEENA", "meena7@okaxis"), ("b4", "MEENA", "other@okaxis")):
        _pay(conn, tid, payee, vpa=vpa)
        _label(conn, tid, "Shopping", source="manual", confidence=1.0)  # the user's answers stay as they are
    conn.commit()
    _post(client, name="Ravi bhai", upi="ravi nair")
    _post(client, name="Mimi", upi="meena7@okaxis")
    assert _names(client) == {"b1": "Ravi bhai", "b2": "RAVI NAIR STORES", "b3": "Mimi", "b4": "MEENA"}


def test_a_bank_transfer_is_named_too(app):  # noqa: F811
    client, conn = app
    _pay(conn, "n1", None, raw="NEFT/HDFCN52026100512345678/LEELA MENON/HDFC BANK")
    _label(conn, "n1", "Shopping", source="manual", confidence=1.0)
    conn.commit()
    _pick(client, "n1")
    _say(client, "n1", name="Leela aunty")
    assert _names(client)["n1"] == "Leela aunty"


def test_a_new_name_decides_nothing_again(asha):
    """A guess the app would now decide another way waits for its answer, whatever they are called."""
    client, conn, person = asha
    _pay(conn, "a4", "ASHA VERMA")
    _label(conn, "a4", "Shopping", confidence=0.4)
    _pay(conn, "a5", "ASHA VERMA")
    conn.commit()
    labels = [tuple(r) for r in conn.execute("SELECT transaction_id, category, source, confidence FROM annotations ORDER BY 1")]
    _patch(client, person, name="Ashu")
    assert [tuple(r) for r in conn.execute(
        "SELECT transaction_id, category, source, confidence FROM annotations ORDER BY 1")] == labels
    assert {_names(client)[t] for t in ("a1", "a2", "a4", "a5")} == {"Ashu"}
