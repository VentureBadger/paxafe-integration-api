import itertools
import os

import pytest

from app.db import Conn, connect
from app.ingest import IngestContext
from app.migrate import migrate, read_migrations
from tests.fixtures import NOW

TEST_DATABASE_URL = os.environ.get("TEST_DATABASE_URL", "postgresql://postgres:postgres@localhost:54329/paxafe_test")
_request_ids = itertools.count(1)


def reset_database(conn: Conn) -> None:
    conn.execute("drop schema if exists public cascade; create schema public")
    migrate(conn, read_migrations())


@pytest.fixture
def conn():
    with connect(TEST_DATABASE_URL) as c:
        reset_database(c)
        yield c


def ctx() -> IngestContext:
    return IngestContext(f"test-{next(_request_ids)}", None, NOW)


def count(conn: Conn, table: str) -> int:
    return conn.execute(f"select count(*)::int as n from {table}").fetchone()["n"]
