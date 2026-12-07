import hashlib
import re
import secrets
from dataclasses import dataclass

from .db import Conn

MAX_KEY_LENGTH = 200
BEARER = re.compile(r"Bearer\s+(\S+)\s*", re.IGNORECASE)


@dataclass(frozen=True)
class ApiClient:
    id: str
    name: str
    allowed_providers: list[str]


def hash_api_key(key: str) -> str:
    return hashlib.sha256(key.encode()).hexdigest()


def generate_api_key() -> str:
    return "pxf_" + secrets.token_urlsafe(32)


def extract_api_key(headers) -> str | None:
    direct = headers.get("x-api-key", "").strip()
    if direct:
        return direct
    match = BEARER.fullmatch(headers.get("authorization", ""))
    if not match:
        return None
    return match[1]


def authenticate(conn: Conn, headers) -> ApiClient | None:
    key = extract_api_key(headers)
    if not key or len(key) > MAX_KEY_LENGTH:
        return None
    row = conn.execute(
        "select id::text, name, allowed_providers from api_clients"
        " where key_hash = %s and is_active and revoked_at is null",
        [hash_api_key(key)],
    ).fetchone()
    if not row:
        return None
    conn.execute(
        "update api_clients set last_used_at = now()"
        " where id = %s and (last_used_at is null or last_used_at < now() - interval '1 minute')",
        [row["id"]],
    )
    return ApiClient(**row)
