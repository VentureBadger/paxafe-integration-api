import json

from app.ingest import ingest_payload
from app.providers import tive_adapter
from app.reprocess import ReprocessOptions, reprocess_events
from tests.fixtures import SAMPLES, sample
from tests.integration.conftest import count, ctx


def tive(conn, payload):
    return ingest_payload(conn, tive_adapter, payload, ctx())


def ingest_all_samples(conn):
    for s in SAMPLES:
        tive(conn, s["payload"])


class TestReprocessing:
    def test_a_no_op_when_nothing_changed(self, conn):
        ingest_all_samples(conn)
        summary = reprocess_events(conn, ReprocessOptions())
        assert (summary.events, summary.status_changes, summary.orphaned_readings) == (13, {}, 0)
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

    def test_events_from_a_provider_without_an_adapter_are_left_alone(self, conn):
        conn.execute(
            "insert into ingest_events (request_id, provider, payload_sha256, status, raw_payload, transform_version, received_at)"
            " values ('old', 'Elpro', 'x', 'accepted', '{}', 'elpro@1', now() - interval '1 year')"
        )
        tive(conn, sample("GPS Location Shipment"))
        conn.execute("update ingest_events set transform_version = 'tive@0' where provider = 'Tive'")
        assert reprocess_events(conn, ReprocessOptions(stale_only=True, limit=1)).events == 1

    def test_stale_events_are_found_whatever_the_limit(self, conn):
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
        assert reprocess_events(conn, ReprocessOptions()).events == 13
        assert reprocess_events(conn, ReprocessOptions(limit=5)).events == 5


def test_cli_reprocess_prints_its_summary(conn, monkeypatch, capsys):
    from app.cli import main
    from tests.integration.conftest import TEST_DATABASE_URL

    ingest_all_samples(conn)
    monkeypatch.setenv("DATABASE_URL", TEST_DATABASE_URL)
    monkeypatch.delenv("MIGRATION_DATABASE_URL", raising=False)
    main(["reprocess", "--dry-run"])
    summary = json.loads(capsys.readouterr().out)
    assert (summary["dry_run"], summary["events"]) == (True, 13)


def test_one_failing_event_does_not_stop_the_run(conn):
    failing = tive(conn, sample("Minimal Data Payload") | {"EntryTimeEpoch": 1739474900000})
    ingest_all_samples(conn)
    conn.execute("delete from sensor_readings where event_id = %s", [failing.event_id])
    conn.execute("create function fail() returns trigger language plpgsql as $$ begin raise exception 'boom'; end $$")
    conn.execute(
        f"create trigger fail before insert on sensor_readings for each row"
        f" when (new.event_id = '{failing.event_id}') execute function fail()"
    )
    summary = reprocess_events(conn, ReprocessOptions())
    assert (summary.events, summary.failed) == (13, [failing.event_id])
