from app.signature import tive_signature, valid_tive_signature

BODY = b'{"DeviceId":"1"}'
T = "2026-12-06 10:00:00Z"


def header(secret: str, body: bytes = BODY) -> str:
    return f"t={T},v1={tive_signature(secret, T, body)}"


def test_accepts_a_signature_from_any_current_secret():
    assert valid_tive_signature(header("new"), BODY, ["old", "new"])


def test_refuses_a_missing_wrong_or_tampered_signature():
    assert not valid_tive_signature(None, BODY, ["s"])
    assert not valid_tive_signature(header("other"), BODY, ["s"])
    assert not valid_tive_signature(header("s"), BODY + b" ", ["s"])
    assert not valid_tive_signature(f"t={T}", BODY, ["s"])
