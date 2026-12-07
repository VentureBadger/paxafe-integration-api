import re

from .types import PxAddress

REGION_POSTAL = re.compile(r"([A-Z]{2,3})(?:\s+([A-Z0-9][A-Z0-9 -]{1,9}))?", re.ASCII)
POSTAL_ONLY = re.compile(r"(?=.*\d)[A-Z0-9][A-Z0-9 -]{2,9}", re.ASCII)
STATE_ONLY = re.compile(r"[A-Z]{2,3}", re.ASCII)
HAS_DIGIT = re.compile(r"\d", re.ASCII)


def parse_formatted_address(formatted: str | None) -> PxAddress | None:
    if not isinstance(formatted, str):
        return None
    full = " ".join(formatted.split())
    if not full:
        return None

    address = PxAddress(street=None, locality=None, state=None, country=None, postal_code=None, full_address=full)
    parts = [p.strip() for p in full.split(",") if p.strip()]
    if len(parts) < 2:
        return address

    if not HAS_DIGIT.search(parts[-1]):
        address["country"] = parts.pop()

    region = REGION_POSTAL.fullmatch(parts[-1])
    if region and (region[2] is None or HAS_DIGIT.search(region[2])):
        address["state"] = region[1]
        address["postal_code"] = region[2]
        parts.pop()
    elif POSTAL_ONLY.fullmatch(parts[-1]):
        address["postal_code"] = parts.pop()
        if len(parts) > 1 and STATE_ONLY.fullmatch(parts[-1]):
            address["state"] = parts.pop()
    elif len(parts) > 1:
        return address

    if parts and not HAS_DIGIT.search(parts[-1]):
        address["locality"] = parts.pop()
    return address
