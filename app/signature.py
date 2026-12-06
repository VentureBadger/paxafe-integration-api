import base64
import hashlib
import hmac
import os


def tive_secrets() -> list[str]:
    return [s.strip() for s in os.environ.get("TIVE_WEBHOOK_SECRETS", "").split(",") if s.strip()]


def tive_signature(secret: str, timestamp: str, body: bytes) -> str:
    digest = hmac.new(secret.encode(), timestamp.encode() + b"." + body, hashlib.sha256).digest()
    return base64.b64encode(digest).decode()


def valid_tive_signature(header: str | None, body: bytes, secrets: list[str]) -> bool:
    parts = dict(p.strip().split("=", 1) for p in (header or "").split(",") if "=" in p)
    timestamp, signature = parts.get("t"), parts.get("v1")
    if not timestamp or not signature:
        return False
    return any(hmac.compare_digest(tive_signature(s, timestamp, body), signature) for s in secrets)
