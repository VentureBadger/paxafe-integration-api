from concurrent.futures import ThreadPoolExecutor

import psycopg
import pytest

from app.db import connect
from app.ingest import ingest_payload, payload_hash
from app.providers import tive_adapter
from tests.fixtures import SAMPLES, sample
from tests.integration.conftest import TEST_DATABASE_URL, count, ctx


def ingest(conn, raw):
    return ingest_payload(conn, tive_adapter, raw, ctx())


def codes(result):
    return [i.code for i in result.issues]


def test_replaying_every_sample_in_file_order(conn):
    outcomes = {}
    for s in SAMPLES:
        result = ingest(conn, s["payload"])
        outcomes[s["name"]] = (result.status, codes(result))

    assert outcomes == {
        "Standard Temperature Shipment": ("accepted", ["SHIPMENT_DEVICE_MISMATCH"]),
        "Device A571992 Reading": ("conflict", ["INVALID_COORDINATES", "READING_ALREADY_EXISTS"]),
        "GPS Location Shipment": ("accepted", []),
        "Vaccine Shipment Checkpoint": ("accepted", ["SENSOR_SENTINEL_VALUE", "IMPLAUSIBLE_MOVEMENT"]),
        "Device Name Only": ("conflict", ["DEVICE_IMEI_RESOLVED", "READING_ALREADY_EXISTS", "READING_ALREADY_EXISTS"]),
        "Biologics Replenishment Shipment": ("accepted", ["TIMESTAMP_UNIT_NORMALIZED"]),
        "Cellular Location Only": ("accepted", ["SENSOR_SENTINEL_VALUE"]),
        "Standard Temperature Shipment Update": (
            "accepted",
            ["NUMERIC_STRING_COERCED"] * 3 + ["SHIPMENT_DEVICE_MISMATCH"],
        ),
        "Device A571992 Follow-up Reading": ("conflict", ["INVALID_COORDINATES", "READING_ALREADY_EXISTS"]),
        "Clinical Supply Shipment": ("accepted", []),
        "Minimal Data Payload": ("accepted", []),
        "Vaccine Shipment Southbound": ("accepted", ["TIMESTAMP_MISMATCH"]),
        "Entity and Device Name": ("rejected", ["MISSING_DEVICE_IMEI"]),
    }
    assert [count(conn, t) for t in ("sensor_readings", "location_readings", "ingest_events", "devices")] == [
        9,
        9,
        13,
        6,
    ]

    rejected = conn.execute("select raw_payload from ingest_events where status = 'rejected'").fetchone()
    assert rejected["raw_payload"]["DeviceName"] == "Ship33CABOL"
    flagged = conn.execute(
        "select px_payload from location_readings where 'IMPLAUSIBLE_MOVEMENT' = any(quality_flags)"
    ).fetchone()
    assert flagged["px_payload"]["address"]["locality"] == "Richmond"
    probe = conn.execute(
        "select probe_temperature_c, temperature_c from sensor_readings where device_imei = '863257063350583' order by recorded_at limit 1"
    ).fetchone()
    assert (float(probe["probe_temperature_c"]), float(probe["temperature_c"])) == (9.94, 10.08)
    ship = conn.execute(
        "select description, carrier from shipments where shipment_id = 'INV-45678/VACCINE-BATCH'"
    ).fetchone()
    assert ship["description"] == "COVID Vaccine Shipment" and ship["carrier"]


class TestIdempotency:
    def test_exact_replay_links_to_the_original_even_with_reordered_keys(self, conn):
        payload = sample("GPS Location Shipment")
        first = ingest(conn, payload)
        reordered = dict(reversed(payload.items()))
        replay = ingest(conn, reordered)
        assert payload_hash(reordered) == payload_hash(payload)
        assert (replay.status, replay.duplicate_of) == ("duplicate", first.event_id)
        assert count(conn, "sensor_readings") == 1

    def test_concurrent_identical_deliveries_are_serialized(self, conn):
        payload = sample("Clinical Supply Shipment")

        def deliver(_):
            with connect(TEST_DATABASE_URL) as own:
                return ingest(own, payload).status

        with ThreadPoolExecutor(5) as pool:
            statuses = list(pool.map(deliver, range(5)))
        assert sorted(statuses) == ["accepted"] + ["duplicate"] * 4

    def test_a_rejected_payload_is_processed_again(self, conn):
        name_only = sample("Device Name Only") | {"EntryTimeEpoch": 1739300000000}
        assert ingest(conn, name_only).status == "rejected"
        ingest(conn, sample("Standard Temperature Shipment"))
        retry = ingest(conn, name_only)
        assert retry.status == "accepted"
        assert retry.readings[0]["sensor"]["data"]["device_imei"] == "863257063350583"


class TestDeviceRegistry:
    def test_refuses_to_resolve_a_name_shared_by_two_imeis(self, conn):
        ingest(conn, sample("Minimal Data Payload"))
        ingest(conn, sample("Minimal Data Payload") | {"DeviceId": "866088073468999", "EntryTimeEpoch": 1739474847000})
        name_only = {
            "DeviceName": "D456789",
            "EntryTimeEpoch": 1739474900000,
            "Temperature": {"Celsius": 3},
            "Location": {"Latitude": 1, "Longitude": 1},
        }
        assert ingest(conn, name_only).status == "rejected"

    def test_only_a_newer_reading_renames_a_device(self, conn):
        ingest(conn, sample("Minimal Data Payload") | {"DeviceName": "RENAMED", "EntryTimeEpoch": 1739474900000})
        ingest(conn, sample("Minimal Data Payload") | {"DeviceName": "STALE", "EntryTimeEpoch": 1739474000000})
        device = conn.execute("select device_name from devices where device_imei = '866088073468442'").fetchone()
        assert device["device_name"] == "RENAMED"


class TestMetadataFromOlderDeliveries:
    def gps(self, epoch, **overrides):
        payload = sample("GPS Location Shipment") | {"EntryTimeEpoch": epoch} | overrides
        return payload

    def test_an_older_delivery_does_not_overwrite_newer_metadata(self, conn):
        newer = self.gps(1739302046000, EntityName="NEW-ENT", AccountId=2)
        newer["Shipment"] = newer["Shipment"] | {"Carrier": "UPS-NEW"}
        older = self.gps(1739298446000, EntityName="OLD-ENT", AccountId=1)
        older["Shipment"] = older["Shipment"] | {"Carrier": "FEDEX-OLD"}
        ingest(conn, newer)
        ingest(conn, older)
        device = conn.execute("select entity_name, account_id from devices where device_imei = '866088073468440'")
        assert device.fetchone() == {"entity_name": "NEW-ENT", "account_id": 2}
        shipment = conn.execute("select carrier from shipments").fetchone()
        assert shipment["carrier"] == "UPS-NEW"

    def test_a_conflicting_delivery_does_not_rename_the_device(self, conn):
        ingest(conn, sample("Minimal Data Payload"))
        result = ingest(conn, sample("Minimal Data Payload") | {"DeviceName": "EVIL", "Temperature": {"Celsius": 9}})
        assert result.status == "conflict"
        device = conn.execute("select device_name from devices where device_imei = '866088073468442'").fetchone()
        assert device["device_name"] == "D456789"

    def test_a_shipment_endpoint_is_replaced_as_a_unit(self, conn):
        ingest(conn, self.gps(1739302046000))
        later = self.gps(1739305646000)
        later["Shipment"] = later["Shipment"] | {"ShipTo": {"Latitude": 40.71, "Longitude": -74.0}}
        ingest(conn, later)
        shipment = conn.execute("select ship_to_lat, ship_to_lng, ship_to_address from shipments").fetchone()
        assert shipment == {"ship_to_lat": 40.71, "ship_to_lng": -74.0, "ship_to_address": None}


class TestTransactionalSafety:
    def test_everything_rolls_back_when_a_statement_fails(self, conn):
        conn.execute(
            "create function fail() returns trigger language plpgsql as $$ begin raise exception 'boom'; end $$;"
            " create trigger fail before insert on location_readings for each statement execute function fail();"
        )
        with pytest.raises(psycopg.Error, match="boom"):
            ingest(conn, sample("GPS Location Shipment"))
        assert (count(conn, "ingest_events"), count(conn, "sensor_readings")) == (0, 0)

    def test_a_value_the_database_refuses_is_recorded_as_rejected(self, conn):
        conn.execute("alter table location_readings add constraint test_fail check (latitude < 0)")
        result = ingest(conn, sample("GPS Location Shipment"))
        assert (result.status, codes(result)) == ("rejected", ["UNSTORABLE_VALUE"])
        event = conn.execute("select status, raw_payload from ingest_events").fetchone()
        assert event["status"] == "rejected" and event["raw_payload"] is not None
        assert count(conn, "sensor_readings") == 0
