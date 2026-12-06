import json

from app.ingest import ingest_payload
from app.providers import elpro_adapter, tive_adapter
from app.reprocess import ReprocessOptions, reprocess_events
from tests.fixtures import SAMPLES, elpro_upload, sample
from tests.integration.conftest import count, ctx

BASE_ROWS = elpro_upload()["series"]["values"]


def series(values):
    return {"start": "2025-02-10T08:00:00+01:00", "intervalSeconds": 900, "values": values}


def logger(conn, upload):
    return ingest_payload(conn, elpro_adapter, upload, ctx())


def tive(conn, payload):
    return ingest_payload(conn, tive_adapter, payload, ctx())


class TestLoggerUploads:
    def test_one_sensor_reading_per_row_plus_the_upload_fix(self, conn):
        result = logger(conn, elpro_upload())
        assert (result.status, len(result.readings)) == ("accepted", 5)
        assert (count(conn, "sensor_readings"), count(conn, "location_readings")) == (5, 1)
        device = conn.execute("select device_imei, device_name from devices where provider = 'Elpro'").fetchone()
        assert device == {"device_imei": "EP4F2A91C7", "device_name": "Pallet-7"}
        event = conn.execute("select transform_version from ingest_events").fetchone()
        assert event["transform_version"] == elpro_adapter.transform_version

    def test_overlapping_uploads_are_deduplicated_row_by_row(self, conn):
        logger(conn, elpro_upload())
        second = elpro_upload(
            uploadedAt="2025-02-10T10:00:00+01:00",
            uploadLocation={"lat": 50.0379, "lon": 8.5622, "accuracyM": 20, "source": "gateway"},
            series=series(BASE_ROWS + [[41.2, 44, 5], [41.1, 44, 5], [41.0, 44, 5], [40.9, 44, 5]]),
        )
        result = logger(conn, second)
        assert result.status == "accepted"
        assert [r["sensor"]["outcome"] for r in result.readings] == ["duplicate"] * 5 + ["inserted"] * 4
        assert result.issues == []
        assert (count(conn, "sensor_readings"), count(conn, "location_readings")) == (9, 2)

    def test_a_changed_row_is_a_conflict_and_the_first_value_is_kept(self, conn):
        logger(conn, elpro_upload(uploadLocation=None))
        result = logger(conn, elpro_upload(uploadLocation=None, series=series([[99, 45.2, 4.9], *BASE_ROWS[1:]])))
        assert (result.status, result.readings[0]["sensor"]["outcome"]) == ("conflict", "conflict")
        assert [(i.code, i.reading_index) for i in result.issues] == [("READING_ALREADY_EXISTS", 0)]
        first = conn.execute("select temperature_c from sensor_readings order by recorded_at limit 1").fetchone()
        assert float(first["temperature_c"]) == 5

    def test_each_quality_flag_lands_on_its_own_row(self, conn):
        logger(conn, elpro_upload(uploadLocation=None, series=series([[41, 45], [41, 45, 5], [327.67, 45, 5]])))
        rows = conn.execute("select quality_flags from sensor_readings order by recorded_at").fetchall()
        assert [r["quality_flags"] for r in rows] == [[], ["SENSOR_SENTINEL_VALUE"]]

    def test_the_same_hardware_id_from_different_providers_stays_apart(self, conn):
        tive(conn, sample("Minimal Data Payload"))
        logger(conn, elpro_upload(loggerSerial="866088073468442"))
        rows = conn.execute(
            "select provider from devices where device_imei = '866088073468442' order by provider"
        ).fetchall()
        assert [r["provider"] for r in rows] == ["Elpro", "Tive"]

    def test_exact_replay_detection(self, conn):
        upload = elpro_upload()
        assert logger(conn, upload).status == "accepted"
        assert logger(conn, upload).status == "duplicate"


def ingest_all_samples(conn):
    for s in SAMPLES:
        tive(conn, s["payload"])
    logger(conn, elpro_upload())


class TestReprocessing:
    def test_a_no_op_when_nothing_changed(self, conn):
        ingest_all_samples(conn)
        summary = reprocess_events(conn, ReprocessOptions())
        assert (summary.events, summary.status_changes, summary.orphaned_readings) == (14, {}, 0)
        assert summary.sensor["updated"] == summary.location["updated"] == summary.sensor["inserted"] == 0

    def test_regenerates_rows_from_an_older_transform_version(self, conn):
        ingest_all_samples(conn)
        conn.execute(
            "update sensor_readings set px_payload = jsonb_set(px_payload, '{temperature}', '999'), temperature_c = 999,"
            " transform_version = 'tive@0' where device_imei = '866088073468440'"
        )
        conn.execute("update ingest_events set transform_version = 'tive@0' where device_imei = '866088073468440'")

        summary = reprocess_events(conn, ReprocessOptions(provider="Tive", stale_only=True))
        assert (summary.events, summary.sensor["updated"]) == (3, 3)
        rows = conn.execute(
            "select temperature_c, transform_version, px_payload from sensor_readings where device_imei = '866088073468440' order by recorded_at"
        ).fetchall()
        assert [float(r["temperature_c"]) for r in rows] == [4.5, 4.63, 4.75]
        assert all(
            r["transform_version"] == tive_adapter.transform_version and r["px_payload"]["temperature"] != 999
            for r in rows
        )
        assert reprocess_events(conn, ReprocessOptions(stale_only=True)).events == 0

    def test_stale_events_are_found_across_providers_whatever_the_limit(self, conn):
        ingest_all_samples(conn)
        conn.execute("update ingest_events set transform_version = 'tive@0' where device_imei = '866088073468440'")
        assert reprocess_events(conn, ReprocessOptions(stale_only=True, limit=3)).events == 3

    def test_recovers_a_payload_rejected_before_its_device_was_known(self, conn):
        first = tive(conn, sample("Device Name Only") | {"EntryTimeEpoch": 1739300000000})
        assert first.status == "rejected"
        tive(conn, sample("Standard Temperature Shipment"))

        summary = reprocess_events(conn, ReprocessOptions(event_ids=[first.event_id]))
        assert (summary.status_changes, summary.sensor["inserted"]) == ({"rejected->accepted": 1}, 1)
        event = conn.execute(
            "select status, device_imei, reprocessed_at from ingest_events where id = %s", [first.event_id]
        ).fetchone()
        assert (event["status"], event["device_imei"]) == ("accepted", "863257063350583")
        assert event["reprocessed_at"] is not None

    def test_never_overwrites_a_reading_another_event_owns(self, conn):
        ingest_all_samples(conn)
        query = "select event_id, px_payload from sensor_readings where device_imei = '863257063350583' order by recorded_at"
        before = conn.execute(query).fetchall()
        reprocess_events(conn, ReprocessOptions(provider="Tive"))
        assert conn.execute(query).fetchall() == before

    def test_reports_readings_a_new_mapping_no_longer_produces_without_deleting(self, conn):
        result = tive(conn, sample("GPS Location Shipment"))
        conn.execute(
            "update ingest_events set raw_payload = jsonb_set(raw_payload, '{Location,Latitude}', '95') where id = %s",
            [result.event_id],
        )
        summary = reprocess_events(conn, ReprocessOptions(event_ids=[result.event_id]))
        assert (summary.orphaned_readings, summary.status_changes) == (1, {"accepted->partial": 1})
        assert count(conn, "location_readings") == 1

    def test_dry_run_reports_the_same_summary_but_changes_nothing(self, conn):
        first = tive(conn, sample("Device Name Only") | {"EntryTimeEpoch": 1739300000000})
        tive(conn, sample("Standard Temperature Shipment"))
        dry = reprocess_events(conn, ReprocessOptions(dry_run=True))
        assert (dry.dry_run, dry.status_changes) == (True, {"rejected->accepted": 1})
        assert (
            conn.execute("select status from ingest_events where id = %s", [first.event_id]).fetchone()["status"]
            == "rejected"
        )
        assert count(conn, "sensor_readings") == 1

    def test_dry_run_sees_earlier_replays_in_the_same_run(self, conn):
        payload = sample("Device Name Only") | {"EntryTimeEpoch": 1739300000000}
        tive(conn, payload)
        tive(conn, payload)
        tive(conn, sample("Standard Temperature Shipment"))
        dry = reprocess_events(conn, ReprocessOptions(dry_run=True))
        assert dry.status_changes == reprocess_events(conn, ReprocessOptions()).status_changes

    def test_pages_through_more_events_than_one_page(self, conn, monkeypatch):
        monkeypatch.setattr("app.reprocess.PAGE_SIZE", 4)
        ingest_all_samples(conn)
        assert reprocess_events(conn, ReprocessOptions()).events == 14
        assert reprocess_events(conn, ReprocessOptions(limit=5)).events == 5


def test_cli_reprocess_prints_its_summary(conn, monkeypatch, capsys):
    from app.cli import main
    from tests.integration.conftest import TEST_DATABASE_URL

    ingest_all_samples(conn)
    monkeypatch.setenv("DATABASE_URL", TEST_DATABASE_URL)
    monkeypatch.delenv("MIGRATION_DATABASE_URL", raising=False)
    main(["reprocess", "--dry-run"])
    summary = json.loads(capsys.readouterr().out)
    assert (summary["dry_run"], summary["events"]) == (True, 14)
