import pytest

from app.providers.base import AdapterContext
from app.providers.elpro import transform_elpro
from app.transform.common import iso
from app.transform.contract import contract_errors
from tests.fixtures import ELPRO_START_MS, NOW, elpro_upload

MISSING = object()


def run(**overrides):
    payload = {k: v for k, v in elpro_upload(**overrides).items() if v is not MISSING}
    return transform_elpro(payload, AdapterContext(NOW))


def series(values, **extra):
    return {"series": {"start": "2025-02-10T08:00:00+01:00", "intervalSeconds": 900, "values": values} | extra}


def codes(result):
    return [i.code for i in result.issues]


def first_issue(result, code):
    return next(i for i in result.issues if i.code == code)


class TestUpload:
    result = run()

    def test_one_reading_per_row_honouring_the_offset(self):
        assert self.result.status == "accepted"
        assert [r.timestamp for r in self.result.readings] == [ELPRO_START_MS + i * 900_000 for i in range(5)]

    def test_identity(self):
        assert (self.result.device.hardware_id, self.result.device.device_id) == ("EP4F2A91C7", "Pallet-7")
        s = self.result.readings[0].sensor
        assert (s["device_imei"], s["device_id"], s["provider"], s["type"]) == (
            "EP4F2A91C7",
            "Pallet-7",
            "Elpro",
            "Passive",
        )

    def test_fahrenheit_conversion_and_rounding(self):
        readings = self.result.readings
        assert [r.sensor["temperature"] for r in readings] == [5, 5.25, 6, 5.5, 5.2]
        assert (readings[0].sensor["humidity"], readings[2].sensor["humidity"]) == (45.2, None)
        assert [r.probe_temperature for r in readings] == [4.9, 5, 5.6, 5.2, 5.1]

    def test_upload_fix_attaches_to_the_reading_at_the_same_instant(self):
        loc = self.result.readings[4].location
        assert loc["latitude"] == 50.1109 and loc["longitude"] == 8.6821
        assert (loc["location_source"], loc["location_accuracy"], loc["location_accuracy_category"]) == (
            "Gateway",
            35,
            "High",
        )
        assert (loc["battery_level"], loc["timestamp"]) == (87, ELPRO_START_MS + 4 * 900_000)
        assert all(r.location is None for r in self.result.readings[:4])

    def test_records_satisfy_the_paxafe_schemas(self):
        for r in self.result.readings:
            if r.sensor:
                assert contract_errors("sensor", r.sensor) == []
            if r.location:
                assert contract_errors("location", r.location) == []

    def test_shipment_reference(self):
        assert self.result.shipment.shipment_id == "CL-13686/PHARMA-SHIP/COLD-LOGISTICS"


def test_location_only_reading_when_upload_time_matches_no_row():
    result = run(uploadedAt="2025-02-10T09:07:00+01:00")
    assert len(result.readings) == 6
    assert (result.readings[5].sensor, result.readings[5].extras) == (None, {"kind": "upload_fix"})


@pytest.mark.parametrize(
    ("override", "code"),
    [
        ({"loggerSerial": MISSING}, "MISSING_DEVICE_IMEI"),
        ({"loggerSerial": "ab"}, "INVALID_DEVICE_IMEI"),
        (series([[41]], start="2025-02-10T08:00:00"), "INVALID_TIMESTAMP"),
        (series([[41]], start="2025-02-30T08:00:00Z"), "INVALID_TIMESTAMP"),
        (series([[41]], intervalSeconds=0), "INVALID_SERIES"),
        (series([]), "INVALID_SERIES"),
        (series([[41, 45, 5]] * 2001), "INVALID_SERIES"),
        ({"series": MISSING}, "INVALID_SERIES"),
        ({"channels": "temperature"}, "INVALID_SERIES"),
    ],
)
def test_rejects(override, code):
    result = run(**override)
    assert (result.status, result.readings) == ("rejected", [])
    assert code in codes(result)


def test_drops_only_the_malformed_row():
    result = run(**series([[41, 45, 5], [41, 45], [42, 44, 5.1]]))
    assert result.status == "partial"
    assert len([r for r in result.readings if r.sensor]) == 2
    issue = first_issue(result, "INVALID_SERIES")
    assert (issue.reading_index, issue.severity) == (1, "error")


def test_sentinel_cell_is_no_reading_before_unit_conversion():
    result = run(**series([[-32768, 45, 5]]))
    assert result.readings[0].sensor["temperature"] is None
    assert first_issue(result, "SENSOR_SENTINEL_VALUE").reading_index == 0


def test_drops_rows_more_than_24h_in_the_future_individually():
    start = iso(NOW + 23 * 3_600_000)
    result = run(uploadLocation=None, **series([[41, 45, 5]] * 7, start=start, intervalSeconds=3600))
    assert result.status == "partial"
    assert [r.timestamp - NOW for r in result.readings] == [23 * 3_600_000, 24 * 3_600_000]


def test_ignores_unknown_channels_and_units():
    channels = [
        {"id": 1, "measurand": "temperature", "unit": "K"},
        {"id": 2, "measurand": "pressure", "unit": "hPa"},
        {"id": 3, "measurand": "humidity", "unit": "furlongs"},
    ]
    result = run(channels=channels, **series([[278.15, 1013, 40]]))
    assert (result.readings[0].sensor["temperature"], result.readings[0].sensor["humidity"]) == (5, None)
    assert codes(result).count("UNKNOWN_CHANNEL") == 2


def test_issues_carry_their_source_row_after_earlier_rows_were_dropped():
    result = run(uploadLocation=None, **series([[41, 45], [5], [41, 45, 5], [327.67, 45, 5]]))
    assert [r.index for r in result.readings] == [2, 3]
    assert [i.reading_index for i in result.issues if i.code == "INVALID_SERIES"] == [0, 1]
    assert first_issue(result, "SENSOR_SENTINEL_VALUE").reading_index == 3


def test_future_upload_fix_is_dropped_without_touching_readings():
    result = run(uploadedAt="2099-01-01T00:00:00Z")
    assert result.status == "partial"
    assert all(r.location is None for r in result.readings)
    assert "TIMESTAMP_IN_FUTURE" in codes(result)


def test_invalid_upload_fix_keeps_every_sensor_reading():
    result = run(uploadLocation={"lat": 95, "lon": 8})
    assert (result.status, len(result.readings)) == ("partial", 5)
    assert all(r.location is None for r in result.readings)
    assert "INVALID_COORDINATES" in codes(result)


def test_rows_at_times_python_cannot_represent_are_dropped_not_crashed_on():
    assert run(uploadLocation=None, **series([[41, 45, 5]] * 2, intervalSeconds=10**12)).status == "partial"
    assert run(uploadLocation=None, **series([[41, 45, 5]], start="9999-12-31T23:59:00-01:00")).status == "rejected"
