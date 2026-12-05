from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any, Literal

from app.transform.types import Issue, Json, PxLocation, PxSensor


@dataclass(frozen=True)
class AdapterContext:
    now: int
    resolved_hardware_id: str | None = None


@dataclass(frozen=True)
class DeviceIdentity:
    device_id: str | None = None
    hardware_id: str | None = None
    entity_name: str | None = None
    account_id: int | None = None


NO_DEVICE = DeviceIdentity()


@dataclass(frozen=True)
class ShipmentEndpoint:
    latitude: float | None
    longitude: float | None
    address: str | None


@dataclass(frozen=True)
class ShipmentInfo:
    shipment_id: str
    public_shipment_id: str | None = None
    description: str | None = None
    carrier: str | None = None
    ship_from: ShipmentEndpoint | None = None
    ship_to: ShipmentEndpoint | None = None


@dataclass
class NormalizedReading:
    index: int
    timestamp: int
    sensor: PxSensor | None
    location: PxLocation | None
    probe_temperature: float | None = None
    extras: Json = field(default_factory=dict)


@dataclass
class AdapterResult:
    status: Literal["accepted", "partial", "rejected"]
    device: DeviceIdentity
    shipment: ShipmentInfo | None
    readings: list[NormalizedReading]
    issues: list[Issue]


@dataclass(frozen=True)
class ProviderAdapter:
    """Pure: no I/O, time only from ctx.now, never raises."""

    slug: str
    provider: str
    device_type: str
    transform_version: str
    transform: Callable[[Any, AdapterContext], AdapterResult]
    device_name_to_resolve: Callable[[Any], str | None] | None = None
