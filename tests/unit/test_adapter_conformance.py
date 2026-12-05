import copy
import re
from dataclasses import replace

import pytest

from app.ingest import enforce_contract
from app.providers import ADAPTERS, tive_adapter
from app.providers.base import AdapterContext
from app.transform.contract import contract_errors
from tests.fixtures import NOW, SAMPLES, elpro_upload

PX_PROVIDERS = ["Paxafe", "Tive", "TagnTrac", "Others", "Elpro", "kn", "peli", "tempmate"]
CTX = AdapterContext(NOW)

FIXTURES = {
    "tive": [s["payload"] for s in SAMPLES],
    "elpro": [
        elpro_upload(),
        elpro_upload(uploadLocation=None),
        {k: v for k, v in elpro_upload().items() if k != "loggerName"},
        elpro_upload(
            series={"start": "2025-02-10T08:00:00Z", "intervalSeconds": 60, "values": [[40, 50, 4], [40, 50]]}
        ),
    ],
}

JUNK = [
    None, 0, "", "x", True, [], {}, [{}], {"a": {"b": {"c": []}}},
    {"DeviceId": {}, "DeviceName": [], "EntryTimeEpoch": "NaN", "Location": "here"},
    {"loggerSerial": 12345678, "channels": [None, 1, "x"], "series": {"values": [[{}], None]}},
    {"Temperature": {"Celsius": {"nested": True}}, "Location": {"Latitude": [], "Longitude": {}}},
    {"DeviceId": True, "DeviceName": "X", "EntryTimeEpoch": True, "AccountId": 10**400},
]  # fmt: skip

adapters = pytest.mark.parametrize("adapter", ADAPTERS, ids=lambda a: a.slug)


@adapters
def test_registered_with_a_paxafe_provider_and_versioned_transform(adapter):
    assert adapter.provider in PX_PROVIDERS
    assert re.fullmatch(r"[a-z0-9-]+", adapter.slug)
    assert re.fullmatch(rf"{adapter.slug}@\d+", adapter.transform_version)
    assert FIXTURES.get(adapter.slug), f"add fixtures for {adapter.slug}"


@adapters
def test_only_contract_valid_records_stamped_with_its_own_provider(adapter):
    for raw in FIXTURES[adapter.slug]:
        result = adapter.transform(raw, CTX)
        assert [i for i in enforce_contract(adapter, result).issues if i.code == "CONTRACT_VIOLATION"] == []
        for r in result.readings:
            assert r.sensor or r.location
            for kind, record in (("sensor", r.sensor), ("location", r.location)):
                if record:
                    assert contract_errors(kind, record) == []
                    assert (record["provider"], record["type"]) == (adapter.provider, adapter.device_type)
                    assert (record["timestamp"], record["device_imei"]) == (r.timestamp, result.device.hardware_id)


@adapters
def test_rejected_exactly_when_there_are_no_readings(adapter):
    for raw in FIXTURES[adapter.slug] + JUNK:
        result = adapter.transform(raw, CTX)
        assert (result.status == "rejected") == (not result.readings)
        if result.status == "rejected":
            assert any(i.severity == "error" for i in result.issues)


@adapters
def test_deterministic(adapter):
    for raw in FIXTURES[adapter.slug]:
        assert adapter.transform(copy.deepcopy(raw), CTX) == adapter.transform(copy.deepcopy(raw), CTX)


def test_enforce_contract_drops_a_record_claiming_another_provider():
    result = tive_adapter.transform(SAMPLES[0]["payload"], CTX)
    result.readings[0].sensor = result.readings[0].sensor | {"provider": "Elpro"}
    checked = enforce_contract(tive_adapter, result)
    assert (checked.status, checked.readings[0].sensor) == ("partial", None)
    assert (checked.issues[-1].code, checked.issues[-1].scope) == ("CONTRACT_VIOLATION", "sensor")


def test_enforce_contract_rejects_when_every_record_fails():
    result = tive_adapter.transform(SAMPLES[2]["payload"], CTX)
    reading = result.readings[0]
    result.readings[0] = replace(
        reading, sensor=reading.sensor | {"timestamp": -1}, location=reading.location | {"latitude": 999}
    )
    assert enforce_contract(tive_adapter, result).status == "rejected"
