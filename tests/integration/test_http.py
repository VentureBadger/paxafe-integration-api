import asyncio
import json
import secrets
import uuid
from dataclasses import replace
from urllib.parse import quote

import pytest
from fastapi.testclient import TestClient

from app.auth import hash_api_key
from app.db import get_pool
from app.main import app
from app.providers import tive_adapter
from app.signature import tive_signature
from tests.fixtures import SAMPLES, sample
from tests.integration.conftest import TEST_DATABASE_URL, count

KEY = "pxf_test_key_0123456789"


@pytest.fixture
def api(conn, monkeypatch):
    monkeypatch.setenv("DATABASE_URL", TEST_DATABASE_URL)
    get_pool.cache_clear()
    conn.execute(
        "insert into api_clients (name, key_prefix, key_hash, allowed_providers) values ('test', %s, %s, '{Tive}')",
        [KEY[:8], hash_api_key(KEY)],
    )
    with TestClient(app) as client:
        yield client
    get_pool().close()
    get_pool.cache_clear()


def post(api, body, headers=None, provider="tive"):
    content = body
    if not isinstance(body, (str, bytes)):
        content = json.dumps(body)
    return api.post(
        f"/api/webhook/{provider}",
        content=content,
        headers={"content-type": "application/json", "x-api-key": KEY} | (headers or {}),
    )


def get(api, path, key=KEY):
    return api.get(path, headers={"x-api-key": key})


class TestWebhook:
    def test_accepts_a_valid_payload_and_returns_the_paxafe_records(self, api):
        res = post(api, sample("Standard Temperature Shipment"))
        assert res.status_code == 200 and res.headers["x-request-id"]
        body = res.json()
        assert (body["status"], body["provider"]) == ("accepted", "Tive")
        reading = body["readings"][0]
        assert reading["timestamp"] == 1739215646000
        assert (reading["sensor"]["outcome"], reading["sensor"]["data"]["temperature"]) == ("inserted", 10.08)
        assert reading["location"]["data"]["location_source"] == "WiFi"

    def test_propagates_a_caller_supplied_request_id(self, api):
        assert (
            post(api, sample("GPS Location Shipment"), {"x-request-id": "tive-delivery-42"}).headers["x-request-id"]
            == "tive-delivery-42"
        )

    def test_accepts_a_bearer_token(self, api):
        assert (
            post(api, sample("GPS Location Shipment"), {"x-api-key": "", "authorization": f"Bearer {KEY}"}).status_code
            == 200
        )

    @pytest.mark.parametrize("headers", [{"x-api-key": ""}, {"x-api-key": "pxf_nope"}], ids=["missing", "wrong"])
    def test_rejects_a_bad_key_and_stores_nothing(self, api, conn, headers):
        assert post(api, sample("GPS Location Shipment"), headers).status_code == 401
        assert count(conn, "ingest_events") == 0

    def test_rejects_a_revoked_key(self, api, conn):
        conn.execute("update api_clients set revoked_at = now()")
        assert post(api, sample("GPS Location Shipment")).status_code == 401

    def test_422_for_an_unusable_payload_which_is_still_recorded(self, api, conn):
        res = post(api, sample("Entity and Device Name"))
        assert (res.status_code, res.json()["status"]) == (422, "rejected")
        event = conn.execute(
            "select status, raw_payload from ingest_events where id = %s", [res.json()["event_id"]]
        ).fetchone()
        assert (event["status"], event["raw_payload"]["DeviceName"]) == ("rejected", "Ship33CABOL")

    def test_400_for_invalid_json_and_the_raw_body_is_kept(self, api, conn):
        res = post(api, '{"DeviceId": "8632')
        assert (res.status_code, res.json()["error"]) == (400, "invalid_json")
        event = conn.execute(
            "select raw_body, status from ingest_events where id = %s", [res.json()["event_id"]]
        ).fetchone()
        assert event == {"raw_body": '{"DeviceId": "8632', "status": "rejected"}

    @pytest.mark.parametrize(
        "body",
        [
            "[" * 5000 + "]" * 5000,
            json.dumps(sample("Minimal Data Payload") | {"Note": "a\u0000b"}),
            '{"Temperature": NaN}',
        ],
        ids=["too-deep", "nul", "nan"],
    )
    def test_400_for_json_the_database_cannot_hold(self, api, body):
        assert post(api, body).status_code == 400

    @pytest.mark.parametrize(
        "body",
        ['{"Temperature": {"Celsius": 1e400}}', '{"DeviceName": "A\\ud800"}'],
        ids=["infinite-number", "lone-surrogate"],
    )
    def test_400_for_values_postgres_cannot_store_and_the_body_is_kept(self, api, conn, body):
        res = post(api, body)
        assert (res.status_code, res.json()["error"]) == (400, "invalid_json")
        assert conn.execute("select status from ingest_events").fetchone()["status"] == "rejected"

    def test_400_for_a_non_numeric_content_length(self, api):
        res = api.post(
            "/api/webhook/tive",
            content="{}",
            headers={"content-type": "application/json", "x-api-key": KEY, "content-length": "abc"},
        )
        assert res.status_code == 400

    def test_415_for_a_non_json_content_type(self, api):
        assert post(api, "a=b", {"content-type": "application/x-www-form-urlencoded"}).status_code == 415

    def test_413_for_an_oversized_body(self, api):
        assert post(api, sample("GPS Location Shipment") | {"Padding": "x" * 300_000}).status_code == 413

    def test_batch_has_independent_per_item_results(self, api):
        res = post(api, [s["payload"] for s in SAMPLES])
        assert res.status_code == 207
        body = res.json()
        assert (body["count"], body["summary"]) == (13, {"accepted": 9, "conflict": 3, "rejected": 1})
        assert [r["request_id"] for r in body["results"][:2]] == [f"{body['request_id']}:0", f"{body['request_id']}:1"]

    def test_400_for_an_empty_or_oversized_batch(self, api):
        assert post(api, []).status_code == 400
        assert post(api, [sample("Minimal Data Payload")] * 101).status_code == 400

    def test_a_rejected_batch_is_recorded(self, api, conn):
        res = post(api, [])
        assert (res.status_code, res.json()["error"]) == (400, "invalid_batch")
        event = conn.execute("select raw_body, status from ingest_events where id = %s", [res.json()["event_id"]])
        assert event.fetchone() == {"raw_body": "[]", "status": "rejected"}

    def test_400_for_a_body_that_is_not_utf8_and_the_body_is_kept(self, api, conn):
        first = post(api, b'{"DeviceName": "DEV\xff"}')
        second = post(api, b'{"DeviceName": "DEV\xfe"}')
        assert (first.status_code, first.json()["error"]) == (400, "invalid_json")
        assert second.json()["event_id"] != first.json()["event_id"]
        event = conn.execute("select raw_body, status from ingest_events where id = %s", [first.json()["event_id"]])
        assert event.fetchone() == {"raw_body": '{"DeviceName": "DEV\ufffd"}', "status": "rejected"}


class TestProviderRouting:
    def test_401_before_404_so_the_provider_list_is_not_public(self, api):
        assert post(api, sample("Minimal Data Payload"), {"x-api-key": "nope"}, "acme").status_code == 401

    def test_404_for_an_unknown_provider_lists_the_known_ones(self, api):
        res = post(api, sample("GPS Location Shipment"), provider="acme")
        assert (res.status_code, res.json()["providers"]) == (404, ["tive"])

    def test_403_when_the_key_is_not_scoped_to_the_provider(self, api, conn):
        conn.execute("update api_clients set allowed_providers = '{TagnTrac}'")
        assert post(api, sample("Minimal Data Payload")).status_code == 403
        assert count(conn, "ingest_events") == 0

    def test_a_new_provider_only_needs_its_adapter_registered(self, api, conn, monkeypatch):
        def relabelled(raw, ctx):
            result = tive_adapter.transform(raw, ctx)
            for r in result.readings:
                r.sensor = r.sensor and r.sensor | {"provider": "TagnTrac"}
                r.location = r.location and r.location | {"provider": "TagnTrac"}
            return result

        acme = replace(tive_adapter, slug="acme", provider="TagnTrac", transform_version="acme@1", transform=relabelled)
        monkeypatch.setattr("app.providers.ADAPTERS", (tive_adapter, acme))
        conn.execute("update api_clients set allowed_providers = '{Tive,TagnTrac}'")
        payload = sample("Minimal Data Payload")
        statuses = [post(api, payload, provider=p).json()["status"] for p in ("tive", "acme")]
        devices = conn.execute("select provider from devices order by provider").fetchall()
        assert (statuses, [d["provider"] for d in devices]) == (["accepted", "accepted"], ["TagnTrac", "Tive"])


class TestReads:
    def test_events_list_filter_and_detail(self, api):
        post(api, sample("Standard Temperature Shipment"))
        post(api, sample("Entity and Device Name"))
        events = get(api, "/api/events").json()["events"]
        assert len(events) == 2
        assert len(get(api, "/api/events?status=rejected").json()["events"]) == 1
        post(api, sample("GPS Location Shipment"), headers={"x-request-id": "edge-123"})
        [found] = get(api, "/api/events?request_id=edge-123").json()["events"]
        assert (found["request_id"], found["status"]) == ("edge-123", "accepted")

        accepted = next(e for e in events if e["status"] == "accepted")
        detail = get(api, f"/api/events/{accepted['id']}").json()
        sensor = detail["sensor"][0]
        assert (sensor["device_id"], sensor["_probe_temperature"], sensor["_transform_version"]) == (
            "A571992",
            9.94,
            "tive@3",
        )
        assert sensor["_extras"]["cellular_signal_strength"] == "Poor"
        assert detail["location"][0]["address"]["locality"] == "Bronx"
        assert detail["event"]["raw_payload"]["DeviceName"] == "A571992"

    @pytest.mark.parametrize(
        "path",
        [
            "/api/events?status=bogus",
            "/api/events/nope",
            "/api/readings?device_imei=x&from=tomorrow",
            "/api/readings?device_imei=x&from=99999999999999999999",
            "/api/events?limit=0",
            "/api/events?cursor=2026-13-01 00:00:00%2B00|" + "0" * 36,
            "/api/events?cursor=2026-01-01 00:00:00%2B00|" + "-" * 36,
            "/api/events?cursor=٢٠٢٦-01-01 00:00:00%2B00|00000000-0000-0000-0000-000000000000",
        ],
    )
    def test_validates_query_parameters(self, api, path):
        res = get(api, path)
        assert (res.status_code, res.json()["error"]) == (400, "invalid_parameter")

    def test_reads_require_auth(self, api):
        assert get(api, "/api/events", "bad").status_code == 401

    def test_readings_require_a_device_or_shipment_filter(self, api):
        assert get(api, "/api/readings?provider=Tive").status_code == 400

    def test_only_data_from_providers_the_key_is_scoped_to(self, api, conn):
        event_id = post(api, sample("Minimal Data Payload")).json()["event_id"]
        conn.execute("update api_clients set allowed_providers = '{TagnTrac}'")
        assert get(api, "/api/events").json()["events"] == []
        assert get(api, f"/api/events/{event_id}").status_code == 404
        assert get(api, "/api/readings?device_imei=866088073468442").json()["sensor"] == []

    def test_pages_through_events_with_an_exact_cursor(self, api):
        for s in SAMPLES[:5]:
            post(api, s["payload"])
        seen, cursor = [], ""
        while cursor is not None:
            page = get(api, f"/api/events?limit=2{'&cursor=' + quote(cursor) if cursor else ''}").json()
            seen += [e["id"] for e in page["events"]]
            cursor = page["next_cursor"]
        assert len(set(seen)) == 5
        assert get(api, "/api/events?cursor=yesterday").status_code == 400

    def test_readings_by_device_and_time_window(self, api):
        for name in ("GPS Location Shipment", "Vaccine Shipment Checkpoint", "Vaccine Shipment Southbound"):
            post(api, sample(name))
        everything = get(api, "/api/readings?device_imei=866088073468440").json()
        assert [s["timestamp"] for s in everything["sensor"]] == [1739647646000, 1739305646000, 1739302046000]
        windowed = get(api, "/api/readings?device_id=B234567&from=1739305646000&to=2025-02-12T00:00:00Z").json()
        assert len(windowed["location"]) == 1
        assert "IMPLAUSIBLE_MOVEMENT" in windowed["location"][0]["_quality_flags"]


def test_health_reports_the_database_and_schema_version(api):
    body = api.get("/api/health").json()
    assert (body["status"], body["database"]) == ("ok", "ok")
    assert body["schema"].startswith("2026")


class TestLogging:
    def lines(self, capsys):
        out, err = capsys.readouterr()
        return [json.loads(line) for line in (out + err).splitlines() if line.startswith("{")]

    def test_exactly_one_access_line_per_webhook_with_the_ingest_result(self, api, capsys):
        capsys.readouterr()
        post(api, sample("Standard Temperature Shipment"), {"x-request-id": "log-test-1"})
        [line] = self.lines(capsys)
        expected = {
            "level": "info", "msg": "webhook", "request_id": "log-test-1", "method": "POST", "path": "/api/webhook/tive",
            "status": 200, "client": "test", "provider": "Tive", "ingest_status": "accepted", "readings": 1,
        }  # fmt: skip
        assert {k: line[k] for k in expected} == expected
        assert isinstance(line["ms"], int)

    def test_rejected_keys_are_warnings_and_the_key_is_never_logged(self, api, capsys):
        capsys.readouterr()
        post(api, {}, {"x-api-key": "pxf_wrong_key_that_should_not_appear"})
        [line] = self.lines(capsys)
        assert (line["level"], line["status"], line["client"]) == ("warn", 401, None)
        assert "pxf_wrong_key" not in json.dumps(line)


def test_a_read_needs_only_one_pooled_connection_at_a_time(api, monkeypatch):
    monkeypatch.setenv("DB_POOL_MAX", "1")
    get_pool.cache_clear()
    for path in ("/api/events", "/api/readings?device_imei=1", f"/api/events/{uuid.uuid4()}"):
        assert api.get(path, headers={"x-api-key": KEY}).status_code in (200, 404)


@pytest.mark.parametrize("query", ["request_id=%00", "device_imei=", "provider=x%00y"])
def test_a_bad_filter_is_a_400(api, query):
    assert get(api, f"/api/events?{query}").status_code == 400


def test_a_value_too_large_to_index_is_rejected_not_retried(api):
    res = post(api, sample("Standard Temperature Shipment") | {"DeviceName": secrets.token_urlsafe(4000)})
    assert (res.status_code, res.json()["issues"][0]["code"]) == (422, "UNSTORABLE_VALUE")


def test_tive_deliveries_must_be_signed_once_a_secret_is_set(api, monkeypatch):
    monkeypatch.setenv("TIVE_WEBHOOK_SECRETS", "s3cret")
    body = json.dumps(sample("Standard Temperature Shipment"))
    t = "2026-12-06 10:00:00Z"
    assert post(api, body).json()["error"] == "invalid_signature"
    signed = post(api, body, {"x-tive-signature": f"t={t},v1={tive_signature('s3cret', t, body.encode())}"})
    assert signed.status_code == 200


def test_a_client_that_disconnects_mid_body_is_not_a_server_error(api, caplog):
    sent = []

    async def receive():
        return {"type": "http.disconnect"}

    async def send(message):
        sent.append(message)

    headers = [(b"x-api-key", KEY.encode()), (b"content-type", b"application/json"), (b"content-length", b"10")]
    scope = {"type": "http", "method": "POST", "path": "/api/webhook/tive", "headers": headers, "query_string": b""}
    asyncio.run(
        app(
            scope
            | {
                "asgi": {"version": "3.0"},
                "http_version": "1.1",
                "scheme": "http",
                "server": ("t", 80),
                "client": ("c", 1),
                "root_path": "",
            },
            receive,
            send,
        )
    )
    assert sent[0]["status"] == 499
