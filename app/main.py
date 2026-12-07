import json
import math
import re
import time
import uuid
from collections import Counter
from collections.abc import Iterator
from datetime import UTC, datetime
from typing import Annotated, Any

from fastapi import Depends, FastAPI, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse, RedirectResponse, Response
from starlette.requests import ClientDisconnect

from .auth import ApiClient, authenticate
from .db import Conn, get_pool, where
from .ingest import IngestContext, IngestStatus, http_status_for, ingest_payload, record_unparseable_body
from .log import Level, error_fields, log
from .migrate import schema_version
from .providers import ADAPTERS, ProviderAdapter, adapter_for_slug
from .signature import tive_secrets, valid_tive_signature

MAX_BODY_BYTES = 256 * 1024
MAX_BATCH_SIZE = 100
MAX_JSON_DEPTH = 32
REQUEST_ID = re.compile(r"[\w.-]{1,100}", re.ASCII)
JSON_CONTENT_TYPE = re.compile(r"application/(.+\+)?json\b", re.IGNORECASE)
SECURITY_HEADERS = {
    "x-content-type-options": "nosniff",
    "content-security-policy": "frame-ancestors 'none'",
    "referrer-policy": "no-referrer",
}

app = FastAPI(
    title="PAXAFE Device Integration API",
    description="Receives tracker data from device providers, validates it, and stores PAXAFE sensor and "
    "location records. Every endpoint except /api/health needs an X-API-Key scoped to the provider.",
    version="2.0.0",
)


class ApiError(Exception):
    def __init__(self, status: int, error: str, message: str, extra: dict | None = None, headers: dict | None = None):
        self.status = status
        self.error = error
        self.message = message
        self.extra = extra or {}
        self.headers = headers or {}


def problem(
    request: Request, status: int, error: str, message: str, extra: dict | None = None, headers: dict | None = None
):
    body = {"request_id": request.state.request_id, "error": error, "message": message}
    if extra:
        body.update(extra)
    return JSONResponse(body, status, headers=headers)


@app.exception_handler(ApiError)
def api_error(request: Request, err: ApiError) -> JSONResponse:
    return problem(request, err.status, err.error, err.message, err.extra, err.headers)


@app.exception_handler(RequestValidationError)
def invalid_parameter(request: Request, err: RequestValidationError) -> JSONResponse:
    details = []
    for e in err.errors():
        field = ".".join(str(part) for part in e["loc"][1:])
        details.append(f"{field}: {e['msg']}")
    return problem(request, 400, "invalid_parameter", "; ".join(details))


def log_level(status: int) -> Level:
    if status >= 500:
        return "error"
    if status >= 400:
        return "warn"
    return "info"


@app.middleware("http")
async def request_scope(request: Request, call_next) -> Response:
    started = time.monotonic()
    incoming = request.headers.get("x-request-id", "")
    if REQUEST_ID.fullmatch(incoming):
        request.state.request_id = incoming
    else:
        request.state.request_id = str(uuid.uuid4())
    request.state.log_fields = {"client": None}
    try:
        response = await call_next(request)
    except ClientDisconnect:
        response = problem(
            request, 499, "client_closed_request", "The client disconnected before sending the whole body"
        )
    except Exception as err:
        log("error", "request failed", request_id=request.state.request_id, **error_fields(err))
        response = problem(
            request,
            503,
            "service_unavailable",
            "Temporarily unable to process; retry later",
            headers={"retry-after": "5"},
        )
    response.headers["x-request-id"] = request.state.request_id
    response.headers["cache-control"] = "no-store"
    response.headers.update(SECURITY_HEADERS)

    path = request.url.path
    if path.startswith("/api/") and path != "/api/health":
        route = request.scope.get("route")
        name = route.name if route else "request"
        log(
            log_level(response.status_code),
            name,
            request_id=request.state.request_id,
            method=request.method,
            path=path,
            status=response.status_code,
            ms=round((time.monotonic() - started) * 1000),
            **request.state.log_fields,
        )
    return response


def get_conn() -> Iterator[Conn]:
    with get_pool().connection() as conn:
        yield conn


DB = Annotated[Conn, Depends(get_conn)]


def require_client(request: Request) -> ApiClient:
    with get_pool().connection() as conn:
        client = authenticate(conn, request.headers)
    if not client:
        raise ApiError(
            401,
            "unauthorized",
            "Missing or invalid API key (send X-API-Key)",
            headers={"www-authenticate": 'Bearer realm="paxafe"'},
        )
    request.state.log_fields["client"] = client.name
    return client


Client = Annotated[ApiClient, Depends(require_client)]
Filter = Annotated[str | None, Query(min_length=1, max_length=200, pattern=r"^[^\x00]+$")]


def scoped_adapter(provider: str, request: Request, client: Client) -> ProviderAdapter:
    adapter = adapter_for_slug(provider)
    if not adapter:
        raise ApiError(
            404, "unknown_provider", f'No adapter for "{provider}"', {"providers": [a.slug for a in ADAPTERS]}
        )
    request.state.log_fields["provider"] = adapter.provider
    if adapter.provider not in client.allowed_providers:
        raise ApiError(403, "forbidden", f"This API key may not post {adapter.provider} data")
    return adapter


Adapter = Annotated[ProviderAdapter, Depends(scoped_adapter)]


# Depends on Adapter so that 401, 404 and 403 are decided before 415 and 413.
async def json_body(request: Request, adapter: Adapter) -> bytes:
    content_type = request.headers.get("content-type", "")
    if content_type and not JSON_CONTENT_TYPE.match(content_type):
        raise ApiError(415, "unsupported_media_type", "Content-Type must be application/json")
    too_large = ApiError(413, "payload_too_large", f"Body exceeds {MAX_BODY_BYTES} bytes")
    declared = request.headers.get("content-length") or "0"
    if not declared.isdigit():
        raise ApiError(400, "invalid_content_length", "Content-Length must be a number")
    if int(declared) > MAX_BODY_BYTES:
        raise too_large
    body = bytearray()
    async for chunk in request.stream():
        body += chunk
        if len(body) > MAX_BODY_BYTES:
            raise too_large
    if adapter.provider == "Tive":
        secrets = tive_secrets()
        signature = request.headers.get("x-tive-signature")
        if secrets and not valid_tive_signature(signature, bytes(body), secrets):
            raise ApiError(401, "invalid_signature", "Missing or invalid X-Tive-Signature")
    return bytes(body)


def jsonb_safe_text(text: str) -> bool:
    try:
        text.encode("utf-8")
    except UnicodeEncodeError:
        return False
    return "\0" not in text


def jsonb_problem(value: Any, depth: int = 0) -> str | None:
    if depth > MAX_JSON_DEPTH:
        return f"JSON is nested deeper than {MAX_JSON_DEPTH} levels"
    if isinstance(value, str) and not jsonb_safe_text(value):
        return "Strings may not contain U+0000 or unpaired surrogates"
    if isinstance(value, dict):
        for key, child in value.items():
            if not jsonb_safe_text(key):
                return "Keys may not contain U+0000 or unpaired surrogates"
            found = jsonb_problem(child, depth + 1)
            if found:
                return found
    if isinstance(value, list):
        for child in value:
            found = jsonb_problem(child, depth + 1)
            if found:
                return found
    return None


def reject_constant(name: str) -> None:
    raise ValueError(f"{name} is not valid JSON")


def finite_float(text: str) -> float:
    value = float(text)
    if not math.isfinite(value):
        raise ValueError(f"{text} is too large for a JSON number")
    return value


def parse_body(body: bytes) -> tuple[Any, str | None]:
    try:
        text = body.decode("utf-8")
    except UnicodeDecodeError as err:
        return None, f"Body is not valid UTF-8: {err}"
    try:
        value = json.loads(text, parse_constant=reject_constant, parse_float=finite_float)
    except (ValueError, RecursionError) as err:
        return None, f"Body is not valid JSON: {err}"
    return value, jsonb_problem(value)


def rejected_body(
    conn: Conn,
    adapter: ProviderAdapter,
    body: bytes,
    ctx: IngestContext,
    fields: dict[str, Any],
    code: str,
    message: str,
) -> ApiError:
    text = body.decode("utf-8", errors="replace")
    extra = {}
    try:
        event_id = record_unparseable_body(conn, adapter.provider, text, ctx, message)
        fields["event_id"] = event_id
        extra["event_id"] = event_id
    except Exception as err:
        log("error", "failed to record unparseable body", request_id=ctx.request_id, **error_fields(err))
    return ApiError(400, code, message, extra)


@app.get("/", include_in_schema=False)
def index() -> RedirectResponse:
    return RedirectResponse("/docs")


@app.post("/api/webhook/{provider}", name="webhook", summary="Ingest one delivery, or a batch of up to 100")
def webhook(
    request: Request, client: Client, adapter: Adapter, body: Annotated[bytes, Depends(json_body)], conn: DB
) -> JSONResponse:
    ctx = IngestContext(request.state.request_id, client.id)
    fields = request.state.log_fields
    value, error = parse_body(body)
    if error:
        raise rejected_body(conn, adapter, body, ctx, fields, "invalid_json", error)

    if not isinstance(value, list):
        result = ingest_payload(conn, adapter, value, ctx)
        issue_codes: list[str] = []
        for issue in result.issues:
            if issue.code not in issue_codes:
                issue_codes.append(issue.code)
        fields["event_id"] = result.event_id
        fields["ingest_status"] = result.status
        fields["readings"] = len(result.readings)
        fields["issue_codes"] = issue_codes
        return JSONResponse(result.to_dict(), http_status_for(result.status))

    if not 1 <= len(value) <= MAX_BATCH_SIZE:
        message = f"A batch must contain 1-{MAX_BATCH_SIZE} payloads"
        raise rejected_body(conn, adapter, body, ctx, fields, "invalid_batch", message)
    results = []
    for i, item in enumerate(value):
        item_ctx = IngestContext(f"{ctx.request_id}:{i}", client.id)
        try:
            results.append(ingest_payload(conn, adapter, item, item_ctx).to_dict())
        except Exception as err:
            log("error", "batch item failed", request_id=item_ctx.request_id, **error_fields(err))
            failed = {
                "request_id": item_ctx.request_id,
                "status": "error",
                "error": "service_unavailable",
                "retry": True,
            }
            results.append(failed)

    summary = Counter(r["status"] for r in results)
    fields["batch"] = len(results)
    fields["summary"] = summary
    batch = {"request_id": ctx.request_id, "count": len(results), "summary": summary, "results": results}
    return JSONResponse(batch, 207)


def parse_cursor(cursor: str) -> tuple[datetime, uuid.UUID]:
    received_at, _, event_id = cursor.partition("|")
    try:
        return datetime.fromisoformat(received_at), uuid.UUID(event_id)
    except ValueError:
        raise ApiError(400, "invalid_parameter", "cursor must be a next_cursor value from a previous page") from None


@app.get("/api/events", name="events query", summary="Ingestion log, newest first, with cursor paging")
def list_events(
    request: Request,
    client: Client,
    conn: DB,
    status: IngestStatus | None = None,
    provider: Filter = None,
    device_imei: Filter = None,
    request_id: Filter = None,
    cursor: Filter = None,
    limit: Annotated[int, Query(ge=1, le=200)] = 50,
) -> dict:
    before = None
    if cursor:
        before = parse_cursor(cursor)
    filters, params = where(
        ("status = %s", status),
        ("device_imei = %s", device_imei),
        ("provider = %s", provider),
        ("request_id = %s", request_id),
        ("(received_at, id) < (%s, %s)", before),
    )
    rows = conn.execute(
        "select id::text, received_at, received_at::text || '|' || id as cursor, request_id, provider, status, device_imei,"
        " device_name, shipment_id, reading_at, issues, duplicate_of::text, processing_ms from ingest_events"
        f" where provider = any(%s) and {filters} order by received_at desc, id desc limit %s",
        [client.allowed_providers, *params, limit],
    ).fetchall()
    next_cursor = None
    if len(rows) == limit:
        next_cursor = rows[-1]["cursor"]
    return {"request_id": request.state.request_id, "events": rows, "next_cursor": next_cursor}


@app.get("/api/events/{event_id}", name="event query", summary="One delivery with its raw payload and records")
def get_event(request: Request, client: Client, conn: DB, event_id: uuid.UUID) -> dict:
    event = conn.execute(
        "select id::text, received_at, request_id, provider, status, device_imei, device_name, account_id, shipment_id,"
        " reading_at, issues, duplicate_of::text, processing_ms, transform_version, reprocessed_at, raw_payload, raw_body"
        " from ingest_events where id = %s and provider = any(%s)",
        [event_id, client.allowed_providers],
    ).fetchone()
    if not event:
        raise ApiError(404, "not_found", "No such event")
    sensor_rows = conn.execute(
        "select px_payload, quality_flags, probe_temperature_c, extras, transform_version from sensor_readings"
        " where event_id = %s order by recorded_at",
        [event_id],
    ).fetchall()
    location_rows = conn.execute(
        "select px_payload, quality_flags, transform_version from location_readings"
        " where event_id = %s order by recorded_at",
        [event_id],
    ).fetchall()

    sensor = []
    for row in sensor_rows:
        record = dict(row["px_payload"])
        record["_quality_flags"] = row["quality_flags"]
        record["_probe_temperature"] = None
        if row["probe_temperature_c"] is not None:
            record["_probe_temperature"] = float(row["probe_temperature_c"])
        record["_extras"] = row["extras"]
        record["_transform_version"] = row["transform_version"]
        sensor.append(record)

    location = []
    for row in location_rows:
        record = dict(row["px_payload"])
        record["_quality_flags"] = row["quality_flags"]
        record["_transform_version"] = row["transform_version"]
        location.append(record)

    return {"request_id": request.state.request_id, "event": event, "sensor": sensor, "location": location}


def parse_time(value: str | None, name: str) -> datetime | None:
    if not value:
        return None
    try:
        if value.isdigit():
            return datetime.fromtimestamp(int(value) / 1000, UTC)
        return datetime.fromisoformat(value.replace("Z", "+00:00"))
    except (ValueError, OverflowError, OSError):
        raise ApiError(400, "invalid_parameter", f"{name} must be epoch ms or an ISO timestamp") from None


@app.get("/api/readings", name="readings query", summary="Stored PAXAFE records for a device or shipment")
def list_readings(
    request: Request,
    client: Client,
    conn: DB,
    device_imei: Filter = None,
    device_id: Filter = None,
    shipment_id: Filter = None,
    provider: Filter = None,
    start: Annotated[str | None, Query(alias="from")] = None,
    to: str | None = None,
    limit: Annotated[int, Query(ge=1, le=500)] = 100,
) -> dict:
    if not (device_imei or device_id or shipment_id):
        raise ApiError(400, "invalid_parameter", "Filter by device_imei, device_id or shipment_id")
    filters, params = where(
        ("device_imei = %s", device_imei),
        ("device_id = %s", device_id),
        ("shipment_id = %s", shipment_id),
        ("provider = %s", provider),
        ("recorded_at >= %s", parse_time(start, "from")),
        ("recorded_at <= %s", parse_time(to, "to")),
    )

    def query(table: str) -> list[dict]:
        rows = conn.execute(
            f"select px_payload, quality_flags from {table}"
            f" where provider = any(%s) and {filters} order by recorded_at desc limit %s",
            [client.allowed_providers, *params, limit],
        ).fetchall()
        records = []
        for row in rows:
            record = dict(row["px_payload"])
            record["_quality_flags"] = row["quality_flags"]
            records.append(record)
        return records

    return {
        "request_id": request.state.request_id,
        "sensor": query("sensor_readings"),
        "location": query("location_readings"),
    }


@app.get("/api/health", summary="Liveness and database readiness; no API key needed")
def health() -> JSONResponse:
    try:
        with get_pool().connection() as conn:
            schema = schema_version(conn)
        return JSONResponse({"status": "ok", "database": "ok", "schema": schema})
    except Exception as err:
        log("error", "health check failed", **error_fields(err))
        return JSONResponse({"status": "degraded", "database": "unreachable"}, 503)
