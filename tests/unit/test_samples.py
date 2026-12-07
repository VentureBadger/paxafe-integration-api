import json

import pytest

from app.providers.base import AdapterContext
from app.providers.tive import transform_tive
from app.transform.contract import CONTRACTS, contract_errors
from tests.fixtures import NOW, SAMPLES, sample

SENSOR_EXAMPLE = json.loads((CONTRACTS / "px-sensor-schema.json").read_text())["examples"][0]
LOCATION_EXAMPLE = json.loads((CONTRACTS / "px-location-schema.json").read_text())["examples"][0]


def tive(raw, resolved=None):
    return transform_tive(raw, AdapterContext(NOW, resolved))


def first(result):
    return result.reading


def codes(result):
    return sorted(f"{i.severity}:{i.code}" for i in result.issues)


@pytest.mark.parametrize("payload", [s["payload"] for s in SAMPLES], ids=[s["name"] for s in SAMPLES])
def test_records_satisfy_the_paxafe_schemas(payload):
    reading = first(tive(payload))
    if reading and reading.sensor:
        assert contract_errors("sensor", reading.sensor) == []
    if reading and reading.location:
        assert contract_errors("location", reading.location) == []


STRINGS = ["warning:NUMERIC_STRING_COERCED"] * 3


@pytest.mark.parametrize(
    ("name", "status", "expected", "reason"),
    [
        (
            "Standard Temperature Shipment",
            "accepted",
            ["warning:SHIPMENT_DEVICE_MISMATCH"],
            "Shipment.DeviceId names another tracker",
        ),
        ("Device A571992 Reading", "partial", ["error:INVALID_COORDINATES"], "latitude 95"),
        ("GPS Location Shipment", "accepted", [], "clean"),
        ("Vaccine Shipment Checkpoint", "accepted", ["warning:SENSOR_SENTINEL_VALUE"], "probe 327.67"),
        ("Device Name Only", "rejected", ["error:MISSING_DEVICE_IMEI"], "no IMEI until the registry resolves the name"),
        ("Biologics Replenishment Shipment", "accepted", ["warning:TIMESTAMP_UNIT_NORMALIZED"], "epoch in seconds"),
        ("Cellular Location Only", "accepted", ["warning:SENSOR_SENTINEL_VALUE"], "probe -32768"),
        (
            "Standard Temperature Shipment Update",
            "accepted",
            [*STRINGS, "warning:SHIPMENT_DEVICE_MISMATCH"],
            "numbers as strings",
        ),
        ("Device A571992 Follow-up Reading", "partial", ["error:INVALID_COORDINATES"], "longitude -200"),
        ("Clinical Supply Shipment", "accepted", [], "clean"),
        ("Minimal Data Payload", "accepted", [], "core fields only"),
        ("Vaccine Shipment Southbound", "accepted", ["warning:TIMESTAMP_MISMATCH"], "EntryTimeUtc is exactly 5h off"),
        ("Entity and Device Name", "rejected", ["error:MISSING_DEVICE_IMEI"], "unknown DeviceName, no IMEI"),
    ],
    ids=lambda v: v if isinstance(v, str) else None,
)
def test_each_sample_has_a_pinned_outcome(name, status, expected, reason):
    result = tive(sample(name))
    assert result.status == status
    assert codes(result) == sorted(expected)


class TestReferenceExample:
    result = tive(sample("Standard Temperature Shipment"))

    def test_sensor_record_equals_the_schema_example_exactly(self):
        assert first(self.result).sensor == SENSOR_EXAMPLE

    def test_location_record_equals_the_schema_example_except_address_parts(self):
        address = LOCATION_EXAMPLE["address"]
        unparsed = {"street": None, "locality": None, "state": None, "country": None, "postal_code": None}
        expected = LOCATION_EXAMPLE | {"address": address | unparsed}
        assert first(self.result).location == expected

    def test_integer_fields_are_ints_not_floats(self):
        loc = first(self.result).location
        assert first(self.result).sensor["timestamp"].__class__ is int
        assert [type(loc[k]) for k in ("timestamp", "battery_level", "location_accuracy")] == [int, int, int]

    def test_keeps_telemetry_paxafe_has_no_field_for(self):
        reading = first(self.result)
        assert reading.probe_temperature == 9.94
        assert (self.result.device.account_id, self.result.device.entity_name) == (478, "A571992")
        assert reading.extras == {
            "battery_estimation": "N/A",
            "battery_is_charging": False,
            "cellular_signal_strength": "Poor",
            "geolocation_source_name": "skyhook",
            "cell_tower_count": 1,
        }
        shipment = self.result.shipment
        assert shipment.shipment_id == "CL-13686/PHARMA-SHIP/COLD-LOGISTICS"
        assert (shipment.public_shipment_id, shipment.description, shipment.carrier) == (
            "40X614N4WC",
            None,
            "EXCALIBUR",
        )
        assert shipment.ship_from.address == "1460 E Hi Line Rd, Pharr, TX 78577, USA"
        assert (shipment.ship_to.latitude, shipment.ship_to.longitude) == (40.815468, -73.8805)


def test_epoch_in_seconds_becomes_milliseconds():
    assert first(tive(sample("Biologics Replenishment Shipment"))).timestamp == 1739561246000


def test_numeric_strings_are_parsed():
    reading = first(tive(sample("Standard Temperature Shipment Update")))
    assert reading.sensor["temperature"] == 10.5
    assert reading.location["cellular_dbm"] == -100


def test_sentinel_probe_dropped_but_primary_temperature_kept():
    checkpoint = first(tive(sample("Vaccine Shipment Checkpoint")))
    assert (checkpoint.sensor["temperature"], checkpoint.probe_temperature) == (4.63, None)
    cell = first(tive(sample("Cellular Location Only")))
    assert (cell.sensor["temperature"], cell.probe_temperature) == (-18.5, None)


def test_invalid_coordinates_keep_the_sensor_record():
    reading = first(tive(sample("Device A571992 Reading")))
    assert reading.location is None
    assert (reading.sensor["device_id"], reading.sensor["device_imei"], reading.sensor["temperature"]) == (
        "A571992",
        "863257063350583",
        10,
    )


def test_cell_triangulation_is_cellular_medium():
    location = first(tive(sample("Cellular Location Only"))).location
    assert (location["location_source"], location["location_accuracy"], location["location_accuracy_category"]) == (
        "Cellular",
        500,
        "Medium",
    )


def test_core_fields_only():
    reading = first(tive(sample("Minimal Data Payload")))
    assert reading.sensor == {
        "device_id": "D456789",
        "device_imei": "866088073468442",
        "timestamp": 1739474846000,
        "provider": "Tive",
        "type": "Active",
        "temperature": 22,
        "humidity": None,
        "light_level": None,
        "accelerometer": None,
        "tilt": None,
        "box_open": None,
    }
    assert (reading.location["latitude"], reading.location["address"], reading.location["location_accuracy"]) == (
        35.6762,
        None,
        None,
    )


def test_device_name_not_entity_name_is_device_id():
    result = tive(sample("Entity and Device Name"), "866088073468499")
    assert first(result).sensor["device_id"] == "Ship33CABOL"
    assert result.device.entity_name == "A571992"


def test_name_only_payload_accepted_once_registry_resolves_imei():
    result = tive(sample("Device Name Only"), "863257063350583")
    assert result.status == "accepted"
    assert first(result).sensor["device_imei"] == "863257063350583"
    assert codes(result) == ["warning:DEVICE_IMEI_RESOLVED"]
