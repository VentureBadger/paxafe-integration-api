import copy
import json
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

SAMPLES = json.loads((Path(__file__).parent / "sample-tive-payloads.json").read_text())["payloads"]
NOW = int(datetime(2026, 1, 1, tzinfo=UTC).timestamp() * 1000)
ELPRO_START_MS = int(datetime(2025, 2, 10, 7, tzinfo=UTC).timestamp() * 1000)


def sample(name: str) -> dict:
    return copy.deepcopy(next(s["payload"] for s in SAMPLES if s["name"] == name))


def elpro_upload(**overrides: Any) -> dict:
    return {
        "loggerSerial": "EP4F2A91C7",
        "loggerName": "Pallet-7",
        "shipmentRef": "CL-13686/PHARMA-SHIP/COLD-LOGISTICS",
        "battery": 87,
        "uploadedAt": "2025-02-10T09:00:00+01:00",
        "uploadLocation": {"lat": 50.1109, "lon": 8.6821, "accuracyM": 35, "source": "gateway"},
        "channels": [
            {"id": 1, "measurand": "temperature", "unit": "°F"},
            {"id": 2, "measurand": "humidity", "unit": "%RH"},
            {"id": 3, "measurand": "probe_temperature", "unit": "°C"},
        ],
        "series": {
            "start": "2025-02-10T08:00:00+01:00",
            "intervalSeconds": 900,
            "values": [[41.0, 45.2, 4.9], [41.45, 45.0, 5.0], [42.8, None, 5.6], [41.9, 44.1, 5.2], [41.36, 44.0, 5.1]],
        },
    } | overrides
