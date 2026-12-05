from dataclasses import dataclass
from typing import Any, Literal, TypedDict

Json = dict[str, Any]
Severity = Literal["error", "warning"]
Scope = Literal["payload", "sensor", "location"]
IssueCode = Literal[
    "INVALID_PAYLOAD",
    "MISSING_DEVICE_NAME",
    "MISSING_DEVICE_IMEI",
    "INVALID_DEVICE_IMEI",
    "DEVICE_IMEI_RESOLVED",
    "DEVICE_IMEI_COERCED",
    "MISSING_TIMESTAMP",
    "INVALID_TIMESTAMP",
    "TIMESTAMP_UNIT_NORMALIZED",
    "TIMESTAMP_FROM_UTC_STRING",
    "TIMESTAMP_MISMATCH",
    "TIMESTAMP_IN_FUTURE",
    "TIMESTAMP_TOO_OLD",
    "NUMERIC_STRING_COERCED",
    "INVALID_TYPE",
    "SENSOR_SENTINEL_VALUE",
    "VALUE_OUT_OF_RANGE",
    "TEMPERATURE_DERIVED_FROM_FAHRENHEIT",
    "TEMPERATURE_UNIT_MISMATCH",
    "MISSING_TEMPERATURE",
    "MISSING_LOCATION",
    "INVALID_COORDINATES",
    "NULL_ISLAND_COORDINATES",
    "UNKNOWN_LOCATION_METHOD",
    "UNKNOWN_CHANNEL",
    "SHIPMENT_DEVICE_MISMATCH",
    "IMPLAUSIBLE_MOVEMENT",
    "READING_ALREADY_EXISTS",
    "CONTRACT_VIOLATION",
    "UNSTORABLE_VALUE",
    "INVALID_SERIES",
]


@dataclass
class Issue:
    code: IssueCode
    severity: Severity
    scope: Scope
    field: str
    message: str
    value: Any = None
    reading_index: int | None = None

    def to_dict(self) -> Json:
        d: Json = {
            "code": self.code,
            "severity": self.severity,
            "scope": self.scope,
            "field": self.field,
            "message": self.message,
        }
        if self.value is not None:
            d["value"] = self.value
        if self.reading_index is not None:
            d["reading_index"] = self.reading_index
        return d


class PxAccelerometer(TypedDict):
    x: float | None
    y: float | None
    z: float | None
    magnitude: float | None


class PxSensor(TypedDict):
    device_id: str
    device_imei: str
    timestamp: int
    provider: str
    type: str
    temperature: float | None
    humidity: float | None
    light_level: float | None
    accelerometer: PxAccelerometer | None
    tilt: None
    box_open: bool | None


class PxAddress(TypedDict):
    street: str | None
    locality: str | None
    state: str | None
    country: str | None
    postal_code: str | None
    full_address: str | None


class PxLocation(TypedDict):
    device_id: str
    device_imei: str
    timestamp: int
    provider: str
    type: str
    latitude: float
    longitude: float
    altitude: float | None
    location_accuracy: int | None
    location_accuracy_category: str | None
    location_source: str | None
    address: PxAddress | None
    battery_level: int | None
    cellular_dbm: float | None
    cellular_network_type: str | None
    cellular_operator: str | None
    wifi_access_points: int | None
