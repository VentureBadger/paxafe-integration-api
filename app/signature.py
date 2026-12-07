import base64
import hashlib
import hmac
import os


def tive_secrets() -> list[str]:
    secrets = []
    for secret in os.environ.get("TIVE_WEBHOOK_SECRETS", "").split(","):
        secret = secret.strip()
        if secret:
            secrets.append(secret)
    return secrets


def tive_signature(secret: str, timestamp: str, body: bytes) -> str:
    digest = hmac.new(secret.encode(), timestamp.encode() + b"." + body, hashlib.sha256).digest()
    return base64.b64encode(digest).decode()


def valid_tive_signature(header: str | None, body: bytes, secrets: list[str]) -> bool:
    if not header:
        return False

    timestamp = None
    signatures = []
    for part in header.split(","):
        name, has_value, value = part.strip().partition("=")
        if not has_value:
            continue
        if name == "t" and timestamp is None:
            timestamp = value
        elif name == "v1" and value:
            signatures.append(value.encode())
    if not timestamp or not signatures:
        return False

    for secret in secrets:
        expected = tive_signature(secret, timestamp, body).encode()
        for signature in signatures:
            if hmac.compare_digest(expected, signature):
                return True
    return False
