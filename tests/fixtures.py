import copy
import json
from datetime import UTC, datetime
from pathlib import Path

SAMPLES = json.loads((Path(__file__).parent / "sample-tive-payloads.json").read_text())["payloads"]
NOW = int(datetime(2026, 1, 1, tzinfo=UTC).timestamp() * 1000)


def sample(name: str) -> dict:
    return copy.deepcopy(next(s["payload"] for s in SAMPLES if s["name"] == name))
