"""What counts as a job in flight."""
from __future__ import annotations

import sqlite3

from finance_copilot.db.queries.app_settings import model_chosen

CHOOSE_FIRST = "Nothing is categorised until you choose which AI to use, or none. Unomic asks when you open it."


def in_flight_sql(conn: sqlite3.Connection) -> str:
    """The condition on annotation_jobs for the jobs that hold up others. Categorising that
    waits for the person to choose a model is not under way, and must not stand in the way
    of a download, a restore or anything else they do before choosing."""
    if model_chosen(conn):
        return "status IN ('queued','running')"
    return "(status = 'running' OR (status = 'queued' AND kind != 'annotate'))"
