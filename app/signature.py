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
    parts = [p.strip().split("=", 1) for p in (header or "").split(",") if "=" in p]
    timestamp = next((v for k, v in parts if k == "t"), None)
    signatures = [v.encode() for k, v in parts if k == "v1" and v]
    if not timestamp or not signatures:
        return False
    expected = [tive_signature(s, timestamp, body).encode() for s in secrets]
    return any(hmac.compare_digest(e, sig) for e in expected for sig in signatures)
