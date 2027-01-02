"""What waits until the person has chosen which AI to use, or none, and what counts as a job
in flight."""
from __future__ import annotations

import sqlite3
from collections.abc import Collection

from finance_copilot.db.queries.app_settings import model_chosen

CHOOSE_FIRST = "Nothing is categorised until you choose which AI to use, or none. Unomic asks when you open it."


def in_flight_sql(conn: sqlite3.Connection) -> str:
    """The condition on annotation_jobs for the jobs that hold up others. Categorising that
    waits for the person to choose a model is not under way, and must not stand in the way
    of a download, a restore or anything else they do before choosing."""
    if model_chosen(conn):
        return "status IN ('queued','running')"
    return "(status = 'running' OR (status = 'queued' AND kind != 'annotate'))"


def held_until_choice(conn: sqlite3.Connection, transaction_ids: Collection[str]) -> set[str]:
    """Those of `transaction_ids` nothing may categorise yet, rules included: all of them until
    a model, or none, is chosen, but for the sample data, which is there to try things on.

    Whatever categorises on the app's own account leaves these out. What the person labels
    one by one is theirs to label."""
    if model_chosen(conn):
        return set()
    from finance_copilot.demo_seed import DEMO_TRANSACTIONS

    return set(transaction_ids) - {r[0] for r in conn.execute(DEMO_TRANSACTIONS)}
