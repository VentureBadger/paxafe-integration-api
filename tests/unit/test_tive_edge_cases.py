import math
from datetime import UTC, datetime

import pytest

from app.providers.base import AdapterContext
from app.providers.tive import device_name_needing_imei_lookup, transform_tive
from app.transform.common import accuracy_category
from tests.fixtures import NOW

MISSING = object()


def base(**overrides):
    payload = {
        "DeviceId": "863257063350583",
        "DeviceName": "A571992",
        "EntryTimeEpoch": 1739215646000,
        "Temperature": {"Celsius": 5.5, "Fahrenheit": 41.9},
        "Location": {"Latitude": 40.81, "Longitude": -73.88},
    } | overrides
    return {k: v for k, v in payload.items() if v is not MISSING}


def tive(raw, resolved=None):
    return transform_tive(raw, AdapterContext(NOW, resolved))


def run(**overrides):
    return tive(base(**overrides))


def sensor(result):
    if result.reading is None:
        return None
    return result.reading.sensor


def location(result):
    if result.reading is None:
        return None
    return result.reading.location


def codes(result):
    return [i.code for i in result.issues]


def ms(*args):
    return int(datetime(*args, tzinfo=UTC).timestamp() * 1000)


class TestPayloadValidation:
    @pytest.mark.parametrize("raw", [None, [], "string", 42])
    def test_rejects_a_non_object(self, raw):
        result = tive(raw)
        assert (result.status, codes(result)) == ("rejected", ["INVALID_PAYLOAD"])

    def test_rejects_a_missing_device_name(self):
        result = run(DeviceName=MISSING)
        assert result.status == "rejected"
        assert "MISSING_DEVICE_NAME" in codes(result)

    @pytest.mark.parametrize("device_id", ["12345", "86325706335058X", "8632570633505831"])
    def test_rejects_a_malformed_imei(self, device_id):
        assert "INVALID_DEVICE_IMEI" in codes(run(DeviceId=device_id))

    def test_a_resolved_imei_does_not_override_a_malformed_device_id(self):
        assert tive(base(DeviceId="123"), "863257063350583").status == "rejected"

    def test_accepts_a_numeric_imei_with_a_warning(self):
        result = run(DeviceId=863257063350583)
        assert sensor(result)["device_imei"] == "863257063350583"
        assert codes(result) == ["DEVICE_IMEI_COERCED"]

    def test_asks_for_an_imei_lookup_only_when_device_id_is_absent(self):
        assert device_name_needing_imei_lookup(base()) is None
        assert device_name_needing_imei_lookup(base(DeviceId=MISSING)) == "A571992"
        assert device_name_needing_imei_lookup(base(DeviceId=None)) == "A571992"
        assert device_name_needing_imei_lookup(base(DeviceId=MISSING, DeviceName=MISSING)) is None
        assert device_name_needing_imei_lookup("nope") is None


class TestTimestamps:
    def test_millisecond_epochs_are_kept(self):
        assert sensor(run())["timestamp"] == 1739215646000

    def test_seconds_and_microseconds_are_converted(self):
        assert sensor(run(EntryTimeEpoch=1739215646))["timestamp"] == 1739215646000
        assert sensor(run(EntryTimeEpoch=1739215646000123))["timestamp"] == 1739215646000

    def test_numeric_string_epoch(self):
        result = run(EntryTimeEpoch="1739215646000")
        assert sensor(result)["timestamp"] == 1739215646000
        assert "NUMERIC_STRING_COERCED" in codes(result)

    def test_falls_back_to_entry_time_utc(self):
        result = run(EntryTimeEpoch=MISSING, EntryTimeUtc="2025-02-10T19:27:26Z")
        assert sensor(result)["timestamp"] == 1739215646000
        assert codes(result) == ["TIMESTAMP_FROM_UTC_STRING"]

    def test_flags_epoch_utc_disagreement_and_keeps_the_epoch(self):
        result = run(EntryTimeUtc="2025-02-10T14:27:26Z")
        assert sensor(result)["timestamp"] == 1739215646000
        issue = result.issues[0]
        assert (issue.code, issue.value) == ("TIMESTAMP_MISMATCH", {"diff_ms": 5 * 3_600_000})
        assert "exactly 5h" in issue.message

    def test_tolerates_sub_second_differences(self):
        assert codes(run(EntryTimeUtc="2025-02-10T19:27:26.500Z")) == []

    @pytest.mark.parametrize(
        ("override", "code"),
        [
            ({"EntryTimeEpoch": MISSING}, "MISSING_TIMESTAMP"),
            ({"EntryTimeEpoch": "yesterday"}, "MISSING_TIMESTAMP"),
            ({"EntryTimeEpoch": -5}, "INVALID_TIMESTAMP"),
            ({"EntryTimeEpoch": 1739215646000.5}, "INVALID_TIMESTAMP"),
            ({"EntryTimeEpoch": ms(2005, 1, 1)}, "TIMESTAMP_TOO_OLD"),
            ({"EntryTimeEpoch": NOW + 2 * 86_400_000}, "TIMESTAMP_IN_FUTURE"),
        ],
    )
    def test_rejects_unusable_times(self, override, code):
        result = run(**override)
        assert result.status == "rejected"
        assert code in codes(result)

    def test_allows_small_clock_skew_into_the_future(self):
        assert run(EntryTimeEpoch=NOW + 3_600_000).status == "accepted"

    def test_ignores_a_utc_string_without_an_offset(self):
        result = run(EntryTimeEpoch=MISSING, EntryTimeUtc="2025-02-10T19:27:26")
        assert (result.status, codes(result)) == ("rejected", ["INVALID_TIMESTAMP", "MISSING_TIMESTAMP"])

    def test_rejects_an_impossible_calendar_date(self):
        assert run(EntryTimeEpoch=MISSING, EntryTimeUtc="2025-02-30T08:00:00Z").status == "rejected"


class TestTemperature:
    @pytest.mark.parametrize("value", [-32768, 32767, 327.67, -327.68])
    def test_sentinels_mean_no_reading(self, value):
        result = run(Temperature={"Celsius": value})
        assert sensor(result)["temperature"] is None
        assert codes(result) == ["SENSOR_SENTINEL_VALUE"]

    def test_nulls_implausible_values(self):
        result = run(Temperature={"Celsius": 250})
        assert (sensor(result)["temperature"], codes(result)) == (None, ["VALUE_OUT_OF_RANGE"])

    def test_accepts_cryogenic_shipments(self):
        assert sensor(run(Temperature={"Celsius": -190.4}))["temperature"] == -190.4

    def test_derives_celsius_from_fahrenheit(self):
        result = run(Temperature={"Celsius": None, "Fahrenheit": 41})
        assert (sensor(result)["temperature"], codes(result)) == (5, ["TEMPERATURE_DERIVED_FROM_FAHRENHEIT"])

    def test_does_not_derive_when_celsius_was_a_sentinel(self):
        assert sensor(run(Temperature={"Celsius": -32768, "Fahrenheit": 41}))["temperature"] is None

    def test_flags_unit_disagreement_but_keeps_celsius(self):
        result = run(Temperature={"Celsius": 5, "Fahrenheit": 80})
        assert (sensor(result)["temperature"], codes(result)) == (5, ["TEMPERATURE_UNIT_MISMATCH"])

    def test_missing_block_still_produces_a_sensor_record(self):
        result = run(Temperature=MISSING)
        assert (sensor(result)["temperature"], codes(result)) == (None, ["MISSING_TEMPERATURE"])

    def test_drops_non_numeric_garbage(self):
        result = run(Temperature={"Celsius": "warm"})
        assert (sensor(result)["temperature"], codes(result)) == (None, ["INVALID_TYPE"])


class TestOtherSensorFields:
    def test_rounds_per_the_paxafe_precision_rules(self):
        s = sensor(
            run(
                Humidity={"Percentage": 55.25},
                Light={"Lux": 125.55},
                Accelerometer={"G": 1.0125, "X": 0.0625, "Y": -0.0005, "Z": 0.9995},
            )
        )
        assert (s["humidity"], s["light_level"]) == (55.3, 125.6)
        assert s["accelerometer"] == {"x": 0.063, "y": -0.001, "z": 1, "magnitude": 1.013}

    def test_nulls_out_of_range_humidity_and_negative_lux(self):
        result = run(Humidity={"Percentage": 140}, Light={"Lux": -3})
        assert (sensor(result)["humidity"], sensor(result)["light_level"]) == (None, None)
        assert codes(result) == ["VALUE_OUT_OF_RANGE", "VALUE_OUT_OF_RANGE"]

    def test_accelerometer_is_null_when_every_axis_is(self):
        assert sensor(run(Accelerometer={"G": None, "X": None, "Y": None, "Z": None}))["accelerometer"] is None

    def test_wrongly_typed_block_is_reported(self):
        result = run(Humidity="55%")
        assert (sensor(result)["humidity"], codes(result)) == (None, ["INVALID_TYPE"])

    def test_booleans_are_not_numbers(self):
        result = run(Humidity={"Percentage": True})
        assert (sensor(result)["humidity"], codes(result)) == (None, ["INVALID_TYPE"])


class TestLocation:
    @pytest.mark.parametrize(
        ("loc", "code"),
        [
            ({"Latitude": 95, "Longitude": 0}, "INVALID_COORDINATES"),
            ({"Latitude": 40, "Longitude": -200}, "INVALID_COORDINATES"),
            ({"Latitude": 0, "Longitude": 0}, "NULL_ISLAND_COORDINATES"),
            ({"Latitude": None, "Longitude": -73}, "MISSING_LOCATION"),
            ({"Latitude": "north", "Longitude": -73}, "MISSING_LOCATION"),
        ],
    )
    def test_drops_bad_location_but_keeps_the_sensor_record(self, loc, code):
        result = run(Location=loc)
        assert (result.status, location(result)) == ("partial", None)
        assert sensor(result) is not None
        assert code in codes(result)

    def test_missing_block(self):
        result = run(Location=MISSING)
        assert (result.status, codes(result)) == ("partial", ["MISSING_LOCATION"])

    def test_boundary_coordinates(self):
        loc = location(run(Location={"Latitude": -90, "Longitude": 180}))
        assert (loc["latitude"], loc["longitude"]) == (-90, 180)

    def test_accuracy_falls_back_to_kilometers_and_miles(self):
        def accuracy(acc):
            return location(run(Location={"Latitude": 1, "Longitude": 1, "Accuracy": acc}))["location_accuracy"]

        assert accuracy({"Kilometers": 1.2345}) == 1235
        assert accuracy({"Miles": 0.014}) == 23
        assert accuracy({"Meters": 22.6}) == 23

    @pytest.mark.parametrize(
        ("meters", "category"),
        [(None, None), (5, "High"), (100, "High"), (101, "Medium"), (1000, "Medium"), (5000, "Low")],
    )
    def test_accuracy_category(self, meters, category):
        assert accuracy_category(meters) == category

    @pytest.mark.parametrize(
        ("method", "source"), [("gps", "GPS"), ("GPS", "GPS"), ("wifi", "WiFi"), ("cell", "Cellular")]
    )
    def test_location_method(self, method, source):
        assert (
            location(run(Location={"Latitude": 1, "Longitude": 1, "LocationMethod": method}))["location_source"]
            == source
        )

    def test_unknown_location_method_passes_through(self):
        result = run(Location={"Latitude": 1, "Longitude": 1, "LocationMethod": "bluetooth"})
        assert (location(result)["location_source"], codes(result)) == ("bluetooth", ["UNKNOWN_LOCATION_METHOD"])

    def test_battery_signal_and_wifi(self):
        ok = location(
            run(
                Battery={"Percentage": 65},
                Cellular={"Dbm": -100.456},
                Location={"Latitude": 1, "Longitude": 1, "WifiAccessPointUsedCount": 5},
            )
        )
        assert (ok["battery_level"], ok["cellular_dbm"], ok["wifi_access_points"]) == (65, -100.46, 5)
        bad = location(run(Battery={"Percentage": 140}, Cellular={"Dbm": 10}))
        assert (bad["battery_level"], bad["cellular_dbm"]) == (None, None)


class TestValuesTheDatabaseCouldNotStore:
    @pytest.mark.parametrize(
        ("override", "code"),
        [
            ({"Accelerometer": {"X": 1500, "Y": 0, "Z": 1, "G": 1}}, "VALUE_OUT_OF_RANGE"),
            ({"Accelerometer": {"X": -32768, "Y": 0, "Z": 1, "G": 1}}, "SENSOR_SENTINEL_VALUE"),
            ({"Accelerometer": {"X": 0, "Y": 0, "Z": 1, "G": 5000}}, "VALUE_OUT_OF_RANGE"),
            ({"Light": {"Lux": 1e10}}, "VALUE_OUT_OF_RANGE"),
            ({"Light": {"Lux": 32767}}, "SENSOR_SENTINEL_VALUE"),
            ({"Light": {"Lux": "1e400"}}, "INVALID_TYPE"),
            ({"Light": {"Lux": 10**400}}, "INVALID_TYPE"),
            ({"Humidity": {"Percentage": 327.67}}, "SENSOR_SENTINEL_VALUE"),
        ],
    )
    def test_nulls_instead_of_storing(self, override, code):
        result = run(**override)
        assert result.status == "accepted"
        assert code in codes(result)

    @pytest.mark.parametrize(
        ("loc", "field"),
        [
            ({"Latitude": 1, "Longitude": 1, "Accuracy": {"Meters": 3e9}}, "location_accuracy"),
            ({"Latitude": 1, "Longitude": 1, "WifiAccessPointUsedCount": 1e12}, "wifi_access_points"),
        ],
    )
    def test_nulls_impossible_location_fields(self, loc, field):
        result = run(Location=loc)
        assert location(result)[field] is None
        assert "VALUE_OUT_OF_RANGE" in codes(result)

    def test_keeps_a_strong_but_real_cellular_signal(self):
        assert location(run(Cellular={"Dbm": -45}))["cellular_dbm"] == -45


class TestShipment:
    def test_prefers_top_level_shipment_id(self):
        assert run(ShipmentId="S-1", Shipment={"Id": "S-2"}).shipment.shipment_id == "S-1"
        assert run(Shipment={"Id": "S-2"}).shipment.shipment_id == "S-2"
        assert run(Shipment=None).shipment is None

    def test_warns_when_shipment_names_a_different_tracker(self):
        assert codes(run(Shipment={"Id": "S", "DeviceId": "866088073468439"})) == ["SHIPMENT_DEVICE_MISMATCH"]
        assert codes(run(Shipment={"Id": "S", "DeviceId": "863257063350583"})) == []


class TestValuesPythonCannotRepresent:
    @pytest.mark.parametrize(
        "override",
        [
            {"EntryTimeEpoch": 10**18},
            {"EntryTimeEpoch": MISSING, "EntryTimeUtc": "0001-01-01T00:00:00+01:00"},
            {"EntryTimeEpoch": MISSING, "EntryTimeUtc": "9999-12-31T23:59:00-01:00"},
            {"DeviceId": 10**400},
        ],
    )
    def test_rejected_instead_of_crashing(self, override):
        assert run(**override).status == "rejected"

    @pytest.mark.parametrize("value", [-327.67, -3276.7])
    def test_scaled_minus_32767_is_a_sentinel(self, value):
        assert codes(run(Temperature={"Celsius": value})) == ["SENSOR_SENTINEL_VALUE"]


class TestLenientInputs:
    @pytest.mark.parametrize(
        ("override", "field"),
        [
            ({"Temperature": {"Fahrenheit": 1e308}}, "Temperature.Fahrenheit"),
            (
                {"Location": {"Latitude": 1, "Longitude": 1, "Accuracy": {"Kilometers": 1e306}}},
                "Location.Accuracy.Kilometers",
            ),
        ],
    )
    def test_a_huge_value_is_nulled_with_a_storable_warning(self, override, field):
        result = run(**override)
        issue = next(i for i in result.issues if i.code == "VALUE_OUT_OF_RANGE")
        assert issue.field == field
        assert math.isfinite(issue.value)
        assert result.status == "accepted"

    @pytest.mark.parametrize("epoch", [0, -1, 1739215646.5, 10**18])
    def test_an_unusable_epoch_falls_back_to_entry_time_utc(self, epoch):
        result = run(EntryTimeEpoch=epoch, EntryTimeUtc="2025-02-10T19:27:26Z")
        assert result.status == "accepted"
        assert sensor(result)["timestamp"] == 1739215646000
        assert "TIMESTAMP_FROM_UTC_STRING" in codes(result)

    @pytest.mark.parametrize(("lux", "stored"), [(3276.7, 3276.7), (327.67, 327.7)])
    def test_a_bright_reading_is_not_a_sentinel(self, lux, stored):
        assert sensor(run(Light={"Lux": lux}))["light_level"] == stored

    def test_a_blank_device_id_counts_as_missing(self):
        result = run(DeviceId="   ")
        assert codes(result) == ["MISSING_DEVICE_IMEI"]
        assert run(DeviceId="   ").status == tive(base(DeviceId=MISSING)).status
        assert tive(base(DeviceId="   "), resolved="863257063350583").status == "accepted"

    def test_offset_minutes_over_59_are_invalid(self):
        result = run(EntryTimeEpoch=MISSING, EntryTimeUtc="2025-02-10T19:27:26+05:99")
        assert result.status == "rejected"

    def test_a_temperature_that_is_not_an_object_gets_one_warning(self):
        assert codes(run(Temperature=10.08)) == ["INVALID_TYPE"]

    def test_a_fractional_account_id_is_dropped_with_a_warning(self):
        result = run(AccountId=478.5)
        assert result.device.account_id is None
        assert "INVALID_TYPE" in codes(result)
