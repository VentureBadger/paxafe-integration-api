import os
import re
from functools import cache
from typing import Any

from psycopg import Connection
from psycopg.rows import DictRow, dict_row
from psycopg_pool import ConnectionPool

Conn = Connection[DictRow]

LOCAL_HOST = re.compile(r"@(localhost|127\.0\.0\.1|host\.docker\.internal|postgres)[:/]")


def connect_kwargs(url: str) -> dict:
    sslmode = "require"
    if LOCAL_HOST.search(url):
        sslmode = "disable"
    # Supabase's transaction pooler (port 6543) cannot hold prepared statements.
    return {
        "autocommit": True,
        "prepare_threshold": None,
        "row_factory": dict_row,
        "sslmode": sslmode,
        "connect_timeout": 10,
    }


def where(*conditions: tuple[str, Any]) -> tuple[str, list[Any]]:
    clauses: list[str] = []
    params: list[Any] = []
    for clause, value in conditions:
        if not value:
            continue
        clauses.append(clause)
        if isinstance(value, tuple):
            params += value
        else:
            params.append(value)
    if not clauses:
        return "true", params
    return " and ".join(clauses), params


def connect(url: str) -> Conn:
    return Connection.connect(url, **connect_kwargs(url))


@cache
def get_pool() -> ConnectionPool[Conn]:
    url = os.environ.get("DATABASE_URL")
    if not url:
        raise RuntimeError("DATABASE_URL is not set")
    return ConnectionPool(
        url,
        min_size=0,
        max_size=int(os.environ.get("DB_POOL_MAX", "5")),
        max_idle=20,
        max_lifetime=300,
        timeout=10,
        check=ConnectionPool.check_connection,
        kwargs=connect_kwargs(url),
        connection_class=Connection[DictRow],
        open=True,
    )
