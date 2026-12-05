# PAXAFE · Device Integration API

Receives data from device providers, validates it, converts it to PAXAFE **sensor** and **location** records, and stores them in Postgres (Supabase).

The exercise asks for Tive. The PAXAFE schema's `provider` field lists eight vendors (Tive, TagnTrac, Elpro, tempmate, …), so I built this as an **integration platform with Tive as its first adapter**. A second, deliberately different adapter (a passive data logger) proves the abstraction works for more than one provider.

- **Stack:** TypeScript, Next.js 16 route handlers on Vercel, Postgres 17 on Supabase, `postgres` (postgres.js), Ajv, Vitest
- **Companion app:** [`tive-mock-sender`](../tive-mock-sender) generates payloads and sends them here.

```
                                    ┌──────────── shared pipeline (every provider) ────────────┐
Tive  ─POST /api/webhook/tive──┐    │ auth+scope ─▶ parse ─▶ replay dedupe ─▶ ADAPTER ─▶      │
Elpro ─POST /api/webhook/elpro─┼──▶ │ contract check ─▶ device registry ─▶ movement check ─▶  │──▶ Postgres
 …    ─POST /api/webhook/{slug}┘    │ guarded upsert (first write wins) ─ one transaction      │
                                    └──────────────────────────────────────────────────────────┘
                                         ▲ only this part is provider-specific (pure function)
```

---

## Quick start (local)

Requires Node ≥ 20 and Docker.

```bash
npm install
cp .env.example .env                 # DATABASE_URL -> local Postgres on :54329
npm run db:up                        # docker compose: Postgres 17 (+ a paxafe_test database)
npm run db:migrate                   # applies supabase/migrations/*.sql
npm run apikey:create -- "Local dev" --providers Tive,Elpro   # prints a new key once
npm run dev -- -p 3100

curl -X POST localhost:3100/api/webhook/tive \
  -H 'content-type: application/json' -H "x-api-key: $KEY" \
  -d '{"DeviceId":"863257063350583","DeviceName":"A571992","EntryTimeEpoch":1739215646000,
       "Temperature":{"Celsius":10.078125},"Location":{"Latitude":40.810562,"Longitude":-73.879285}}'
```

`supabase start` also works: it applies the same `supabase/migrations` folder.

### Tests

```bash
npm run test:unit   # pure transform tests, no database needed
npm test            # unit + integration (needs `npm run db:up`; uses the paxafe_test database)
npm run typecheck && npm run lint
```

| Suite | What it covers |
|---|---|
| `tests/unit/samples.test.ts` | Each of the 13 provided samples has a pinned outcome (status and issue codes). The reference sample must produce exactly the examples in `px-sensor-schema.json` / `px-location-schema.json`. Every output is validated against the PAXAFE schemas. |
| `tests/unit/transform-edge-cases.test.ts` | Timestamps (s/ms/µs, UTC fallback, timezone mismatch, future, too old), sentinels, ranges, unit fallback, coordinates, accuracy, IMEI handling, shipment |
| `tests/unit/numbers.test.ts`, `address.test.ts` | Rounding (half away from zero), numeric coercion, haversine, address parsing |
| `tests/integration/ingest.test.ts` | Real Postgres: all samples replayed in order, idempotent replays, **concurrent** identical deliveries, IMEI resolution, device rename ordering, transaction rollback |
| `tests/integration/http.test.ts` | Route handlers end to end: 200/207/400/401/403/404/413/415/422, request IDs, batch, provider scoping, read endpoints, health |
| `tests/unit/adapter-conformance.test.ts` | Contract every adapter must meet: valid records, own provider and type, consistent status, never throws, deterministic |
| `tests/unit/elpro.test.ts` | Logger adapter: series expansion, offsets, unit conversion, per-row errors, sentinels, upload fix |
| `tests/integration/multi-provider.test.ts` | Overlapping logger re-uploads deduped per row, provider-scoped identity and replay, and every reprocessing path: no-op, stale regeneration, rejected → accepted recovery, first-write-wins preserved, orphans reported, dry run |

CI (`.github/workflows/ci.yml`) runs lint, typecheck, all tests against a Postgres service container, and a production build.

---

## API

All endpoints except `/api/health` require `X-API-Key: <key>` (or `Authorization: Bearer <key>`).

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/api/webhook/{provider}` | Ingest one delivery, or an array of up to 100. Providers: `tive`, `elpro`. |
| `GET` | `/api/events?status=&provider=&device_imei=&limit=&before=` | Ingestion log, newest first (keyset pagination) |
| `GET` | `/api/events/:id` | One delivery: raw payload, issues, and the records it produced |
| `GET` | `/api/readings?device_imei=\|device_id=\|shipment_id=&provider=&from=&to=&limit=` | Stored PAXAFE records |
| `GET` | `/api/health` | Liveness and database readiness |

### Webhook response

```jsonc
// 200
{
  "request_id": "…",          // echoed from X-Request-Id if sent, otherwise generated; also a response header
  "event_id": "…",            // row in ingest_events
  "provider": "Tive",
  "status": "partial",        // accepted | partial | duplicate | rejected
  "readings": [               // Tive: always one; a logger upload: one per row
    {
      "timestamp": 1739215646000,
      "sensor":   { "stored": true,  "outcome": "inserted", "data": { /* PAXAFE sensor record */ } },
      "location": { "stored": false, "outcome": "dropped",  "data": null }
    }
  ],
  "issues": [
    { "code": "INVALID_COORDINATES", "severity": "error", "scope": "location",
      "field": "Location", "message": "Coordinates (95, -73) are out of range; no location record produced" }
  ]
}
```

`outcome` is one of:
- `inserted`
- `conflict`: another delivery already owns this device and timestamp
- `dropped`: not produced, or failed the PAXAFE contract
- `updated` / `unchanged`: these occur only when reprocessing

For multi-reading deliveries, issues carry a `reading_index`.

| HTTP | Meaning | Should the sender retry? |
|---|---|---|
| `200` | `accepted`, `partial` (one record dropped) or `duplicate` (already stored) | No |
| `207` | Batch: one result per item, in order | No |
| `422` | `rejected`: no usable identity or timestamp. The raw payload is still stored. | No (retrying won't fix it) |
| `400` / `413` / `415` | Invalid JSON, body > 256 KB, or wrong content type | No |
| `401` | Missing, invalid or revoked key | No |
| `403` | Key isn't allowed to post as this provider | No |
| `404` | Unknown provider slug | No |
| `503` + `Retry-After` | Database unavailable. **Nothing was committed.** | **Yes**: processing is idempotent |

The codes follow what webhook senders expect: 2xx and 4xx mean "stop", and 5xx means "retry later". A payload we can't use gets a 4xx. That stops Tive retrying something that will never succeed, and we keep a copy for investigation.

---

## Multi-provider architecture

### The split

A **provider adapter** (`src/lib/providers/types.ts`) is a *pure function* from one vendor delivery to PAXAFE records. It owns only what is vendor-specific: parsing, field mapping, units and vendor-specific validation. **Everything else is shared** and written once:

| Shared pipeline | Why it must not live in adapters |
|---|---|
| API keys **scoped per provider** (`allowed_providers`) | A leaked Tive key can't inject readings attributed to another vendor (`403`) |
| Raw-event audit log, replay dedupe, advisory lock | Every vendor retries; every vendor needs an audit trail |
| PAXAFE contract check (Ajv on the provided schemas) and provider stamping | An adapter bug can never store an off-contract record or claim another provider |
| Device registry keyed by `(provider, hardware_id)` | IMEIs and logger serials are different ID spaces and may collide |
| Guarded upsert (first write wins), movement check, persistence | Same conflict semantics for every vendor |
| Reprocessing | One mechanism to roll a mapping fix across history |

Adapters are pure (no I/O, injected clock, never throw). Anything that needs the database is *requested*: `identityLookup(raw)` returns a device name, the pipeline resolves it, and the result is passed back in. Every adapter can therefore be unit-tested with plain fixtures.

### The two adapters

| | **Tive** (`/api/webhook/tive`) | **Passive logger** (`/api/webhook/elpro`) |
|---|---|---|
| Device type | `Active`, cellular, real time | `Passive` data logger |
| Identity | 15-digit IMEI | Alphanumeric serial number |
| Shape | 1 webhook = 1 reading (sensor + location) | 1 upload = a columnar time series of **N** readings |
| Time | Epoch ms (sometimes seconds…) | ISO-8601 with an offset. **Offset-less times are rejected**: "08:00" is ambiguous on a lane that crosses timezones. |
| Units | °C (°F duplicate) | Per channel: °C / °F / K, %RH, lux |
| Location | Every reading | Only where the upload happened (gateway), attached to the reading at that instant |
| Redelivery | Webhook retries (exact replays) | **Re-uploads the whole memory each time**: overlapping rows dedupe row by row, so only new rows are stored |

> **The logger format is illustrative.** I don't have access to Elpro's real API, so `src/lib/providers/elpro.ts` defines a plausible format based on how passive loggers typically upload. It's chosen to stress every part of the abstraction, and the file says so explicitly. In a real onboarding I'd start from the vendor's spec, and the adapter is the only file that would change.

### Adding a provider

1. Implement `ProviderAdapter` in `src/lib/providers/<slug>.ts`: `slug`, PAXAFE `provider` enum value, `deviceType`, `transformVersion` (`<slug>@1`) and `transform()`.
2. Register it in `src/lib/providers/index.ts`.
3. Add fixtures to `tests/unit/adapter-conformance.test.ts`. The **conformance suite** then checks automatically that the new adapter:
   - produces only contract-valid records stamped with its own provider and type
   - has consistent timestamps and hardware IDs
   - returns `rejected` exactly when it produces no readings, with an error explaining why
   - never throws on junk input
   - is deterministic
4. Create a scoped key: `npm run apikey:create -- "<vendor> webhook" --providers <Provider>`.

There are no schema migrations, new routes or pipeline changes.

### Transform versioning and reprocessing

Every event and reading stores the `transform_version` that produced it. Raw payloads are always kept, so derived data can be **regenerated** after a mapping fix:

```bash
npm run reprocess -- --dry-run                    # what would change (runs in a transaction and rolls back)
npm run reprocess -- --provider Tive --stale      # only rows from an older transform version
npm run reprocess -- --since 2026-12-01 --event <uuid>
```

The same guarded upsert serves both ingest and reprocessing. It **inserts** a new `(device, time)`, **updates** a row only if *this same event* owns it, and **never touches** a row another event owns, so first write wins even across reprocessing. A previously rejected event can become accepted, for example a name-only payload whose device is now known. Readings a new mapping no longer produces are **reported as orphaned, never deleted**, because deleting regulated data should be a human decision. Each event is replayed with its original receive time as "now", so time-relative checks give the same answers they gave at receipt.

**What the first dry run on my dev database found** (919 events): it would update 479 sensor and 90 location rows, with no mapping change. I investigated both:
- **479 sensor rows** were written before the `extras` column existed. Reprocessing backfills it from the raw payloads, which is exactly what reprocessing is for.
- **90 location rows** would get different `IMPLAUSIBLE_MOVEMENT` flags. The flag is computed against whatever fixes existed **at arrival**, and load-test readings had arrived out of order. Replaying with full history gives the more accurate answer. So the flag depends on arrival order. In production I'd re-evaluate a device's neighbouring fixes when an out-of-order reading arrives, or move the check to a downstream job.

## Design decisions

### 1. Synchronous processing, in one transaction

The webhook validates, transforms and commits before it responds (p50 ≈ 50 ms locally).

- **Why:** a Tive payload is about 2 KB and needs about 8 short statements. Vercel functions have no durable background workers. A synchronous design gives the sender an exact result (what was stored, what was dropped, and why), which the mock sender displays. The transaction means a `503` is always safe to retry.
- **Tradeoff:** the database is on the request path. If Postgres slows down, so does the webhook. **At higher volume** I'd split it: the webhook only checks the key, writes the raw body to a durable queue (SQS, Kafka, or Supabase Queues / pgmq) and returns `202`. A worker then runs the same `ingestTivePayload`. The function is already written as a self-contained unit of work, so moving it is a deployment change, not a rewrite.

### 2. Accept what we can, report everything, never lose data

Cold-chain data is regulated evidence. Throwing away a valid temperature because the GPS fix was bad is the wrong default. Each problem is scoped:

| Scope | Effect | Examples |
|---|---|---|
| `payload` error | Nothing is stored except the raw event; `422` | no IMEI, no timestamp, malformed IMEI, timestamp > 24 h in the future |
| `location` error | Location dropped, sensor kept; `partial` | latitude 95, longitude −200, `(0,0)`, no Location block |
| `sensor`/`location` warning | Field set to `null` or corrected; record kept and flagged | sentinel values, out-of-range humidity, numeric strings, epoch in seconds |

Every delivery goes into `ingest_events`, including rejected payloads and bodies that aren't valid JSON. Issue codes are also stored on each reading (`quality_flags text[]`), so a downstream question like "show temperatures that came from a coerced value" is a single query.

### 3. Idempotency on two levels

1. **Exact replays** (webhook retries): the payload is hashed as canonical JSON with sorted keys, so key order doesn't matter. A second delivery with the same content returns `duplicate` and links to the original event. Concurrent identical deliveries queue behind a transaction-scoped Postgres advisory lock on that hash, and a test fires 5 at once.
2. **Same reading, different body:** `UNIQUE (device_imei, recorded_at, provider)` on both reading tables. **The first write wins** and later conflicting versions are reported as `READING_ALREADY_EXISTS`. A sensor reading is a fact observed at an instant, and silently overwriting it would undermine an audit trail. The losing payload stays in `ingest_events` for review.

### 4. Two validation layers

- **Input:** a hand-written parser, not a strict JSON schema. The provided Tive schema would reject several samples outright (`"10.5"` as a string, a missing `DeviceId`). A lenient parser can accept and repair those and say exactly what it changed.
- **Output:** every PAXAFE record is checked at runtime with Ajv against **the provided `px-*.json` schemas, unmodified**. A record that fails (which would mean a transform bug) is dropped and reported as `CONTRACT_VIOLATION`, never stored. The tests use the same validators.

### 5. Keeping data the PAXAFE contract has no field for

Readings store typed columns for querying, plus a `px_payload jsonb` holding the exact validated record. Anything Tive sends that PAXAFE has no field for is kept, not dropped. Probe temperature goes in `sensor_readings.probe_temperature_c`. Shipment, account, entity name and battery estimate go into `shipments` / `devices`. The full raw payload is in `ingest_events`.

---

## Tive field mapping

| PAXAFE | Tive source | Rule |
|---|---|---|
| `device_id` | `DeviceName` | Required. **Not** `EntityName`, which users can rename. |
| `device_imei` | `DeviceId` | Must be 15 digits. If missing, it's looked up from the device registry (see Assumptions). |
| `timestamp` | `EntryTimeEpoch` | Epoch ms. Seconds (`< 1e11`) and µs (`≥ 1e14`) are converted. Falls back to `EntryTimeUtc` if missing. |
| `provider` / `type` | none | `"Tive"` / `"Active"` |
| `temperature` | `Temperature.Celsius` | 2 dp. Derived from `Fahrenheit` if Celsius is missing. Sentinels and values outside [−200, 100] °C become null. |
| `humidity` | `Humidity.Percentage` | 1 dp, [0, 100] |
| `light_level` | `Light.Lux` | 1 dp, ≥ 0 |
| `accelerometer.{x,y,z}` | `Accelerometer.{X,Y,Z}` | 3 dp |
| `accelerometer.magnitude` | `Accelerometer.G` | 3 dp. `accelerometer` is null if all four values are null. |
| `tilt`, `box_open`, `altitude`, `cellular_network_type`, `cellular_operator` | none | `null`: Tive doesn't report them |
| `latitude` / `longitude` | `Location.*` | Required for a location record. Range-checked, `(0,0)` rejected. |
| `location_accuracy` | `Accuracy.Meters` (else `Kilometers`×1000, else `Miles`×1609.344) | Rounded to an integer |
| `location_accuracy_category` | derived | ≤ 100 m **High**, ≤ 1000 m **Medium**, otherwise **Low** |
| `location_source` | `LocationMethod` | `gps`→`GPS`, `wifi`→`WiFi`, `cell`→`Cellular`. Unknown values pass through with a warning. |
| `address.*` | `FormattedAddress` | Split heuristically (below). `full_address` is always the original. |
| `battery_level` | `Battery.Percentage` | Integer, [0, 100] |
| `cellular_dbm` | `Cellular.Dbm` | 2 dp, [−150, −50] per the Tive schema |
| `wifi_access_points` | `Location.WifiAccessPointUsedCount` | Integer |

**Rounding** is half away from zero, using exponent shifting rather than `x * 100`. `Math.round(-562.5)` is `-562`, which would turn Tive's `X: -0.5625` into `-0.562`, but the PAXAFE example expects `-0.563`. Naive scaling also turns `1.005` into `1.00`.

**Address parsing** reads `FormattedAddress` right to left: country, then `ST 12345` (state + postal code), then locality, with whatever remains as the street. It handles US, ZIP+4, "City, Country" and postal-code-only formats. Any part it can't classify is left `null`. `full_address` always holds the original string.

---

## How each provided sample is handled

Replaying all 13 samples in file order gives these results (pinned by `tests/integration/ingest.test.ts`):

| Sample | Result | Why |
|---|---|---|
| Standard Temperature Shipment | `accepted` | Exactly matches both PAXAFE examples, plus the street (see Assumptions). Warns that `Shipment.DeviceId` ≠ `DeviceId`. |
| Device A571992 Reading | `duplicate` | Latitude **95** is invalid, so no location. The sensor reading has the same device and timestamp as the first sample, so the first write wins. |
| GPS Location Shipment | `accepted` | |
| Vaccine Shipment Checkpoint | `accepted` + flags | Probe **327.67** is a sentinel (int16 max ÷ 100) and becomes null. San Francisco → Richmond, VA in **1 hour** (~3,900 km/h) is flagged `IMPLAUSIBLE_MOVEMENT`. |
| Device Name Only | `duplicate` | No `DeviceId`. The IMEI is **resolved from the registry** (A571992 seen earlier). Same timestamp as sample 1. |
| Biologics Replenishment | `accepted` | Epoch **1739561246** is in seconds. Converted to ms, it matches `EntryTimeUtc` exactly. |
| Cellular Location Only | `accepted` | Probe **−32768** (int16 min) becomes null. 500 m cell fix → `Medium`. |
| Standard Temperature Shipment Update | `accepted` | `"10.5"`, `"50.9"` and `"-100"` sent as strings are converted, with warnings. |
| Device A571992 Follow-up Reading | `duplicate` | Longitude **−200** is invalid. Same device and timestamp as sample 1. |
| Clinical Supply Shipment | `accepted` | |
| Minimal Data Payload | `accepted` | Mostly nulls, which is valid. |
| Vaccine Shipment Southbound | `accepted` + warning | `EntryTimeUtc` is **exactly 5 h** off the epoch, which looks like US Eastern time labelled `Z`. The epoch is kept. |
| Entity and Device Name | `rejected` (422) | No `DeviceId`, and `DeviceName` "Ship33CABOL" has never been seen. `EntityName` "A571992" is user-editable and isn't trusted for identity. |

---

## Database design

```
api_clients ─┐
             ▼
        ingest_events ◀──────────── sensor_readings ───▶ devices ◀── location_readings
        (every delivery, raw)        (PAXAFE + typed cols)   (IMEI registry)      │
                                              └────────▶ shipments ◀───────────────┘
```

| Table | Key points |
|---|---|
| `ingest_events` | Append-only audit log: raw payload (`jsonb`), or raw body if it wasn't JSON. Also canonical hash, status, issues, request ID, API client, processing time. Indexed by time, hash, and device. A partial index covers `rejected`/`partial` for the operations view. |
| `sensor_readings` / `location_readings` | One row per `(device_imei, recorded_at, provider)`. Typed `numeric` columns at the contract's precision, so decimals stay exact. `quality_flags text[]`, `transform_version`, and `px_payload jsonb` with the exact validated record. Sensor rows also carry `extras jsonb` for vendor telemetry with no PAXAFE field. The unique index also serves per-device time-range queries. |
| `devices` | Keyed by `(provider, hardware_id)`: an IMEI for Tive, a serial for loggers. Holds current name, account and last reading. Only a **newer** reading can rename a device, so readings that arrive out of order can't roll a name back. |
| `shipments` | Shipment metadata. New values are merged with `COALESCE`, so a sparse payload can't erase known fields. |
| `api_clients` | Stores only the SHA-256 hash of each key, plus a prefix for display. `allowed_providers` limits which vendors a key may post as. Keys can be revoked, and `last_used_at` is written at most once a minute. |

Migrations are forward-only. `0002_multi_provider` changes the device key, adds versioning and key scoping **on a populated database**, as it would in production. It ran against my dev database with ~900 existing events.

**Supabase security:** RLS is **enabled with no policies** on every table. Supabase's auto-generated REST API (anon key) therefore can't read any of it. The service connects as the database owner, which bypasses RLS.

**Scaling path:** the reading tables would be range-partitioned by month on `recorded_at`, with a retention or archive policy, and would move to TimescaleDB or a column store for analytics. PostGIS `geography` columns would support geofencing and dwell-time queries.

---

## Deployment (Vercel + Supabase)

1. Create a Supabase project. Run migrations using the **session pooler / direct** connection string (DDL needs a session):
   `MIGRATION_DATABASE_URL=postgres://…:5432/postgres npm run db:migrate`
2. Create keys:
   - `DATABASE_URL=… npm run apikey:create -- "Tive webhook"`, which is Tive-only by default
   - `… -- "Mock sender" --providers Tive,Elpro`
3. On Vercel, import the repo and set `DATABASE_URL` to the **transaction pooler** string (port **6543**). The code sets `prepare: false` for that pooler and uses a small connection pool per function instance. The pooler spreads many short-lived serverless instances across a few real connections.
4. Check it: `curl https://<app>.vercel.app/api/health`

**Operations:** structured JSON logs (one line per request, with `request_id`, client, status, issue codes and latency) appear in Vercel's log view. `/api/health` checks the database for uptime monitoring. `processing_ms` is recorded on every event.

---

## Assumptions

1. **`device_id` = `DeviceName`**, as the PAXAFE schema says. `EntityName` is user-editable, so it's stored but never used for identity.
2. **Missing `DeviceId`:** the IMEI is resolved from earlier payloads only if exactly **one** IMEI has used that `DeviceName`. Otherwise the payload is rejected rather than guessed. This depends on arrival order: if a name-only payload arrives first, it's rejected. A later retry is reprocessed (rejected payloads aren't treated as duplicates), and if the device is known by then it succeeds.
3. **`EntryTimeEpoch` is authoritative**, with `EntryTimeUtc` used only as a fallback. The epoch is the field the schema defines as canonical, and a mismatch is reported, not silently resolved.
4. **Sentinel values** (`±32767/32768` and their ÷10 and ÷100 forms) mean "no reading". This is common in firmware that stores readings as int16.
5. **Temperature plausibility is [−200, 100] °C.** The window is wide on purpose because LN2 dry shippers for cell and gene therapy run around −190 °C. Product-specific excursion thresholds such as 2–8 °C belong in the alerting layer, not ingestion.
6. **`ProbeTemperature` doesn't replace `Temperature`.** They are different sensors. Silently using one for the other would misrepresent what was measured. The probe value is stored separately.
7. **Address `street`:** the PAXAFE example has `street: null` even though the address starts with "114 Hunts Point Market". The example looked like an oversight, so the street is populated. If PAXAFE intends street-level detail to stay null, that's a one-line change.
8. **Accuracy categories** (≤ 100 m / ≤ 1000 m) are my choice. The schema gives one data point: 23 m → High.
9. **Movement plausibility:** speeds above **1000 km/h** are flagged after subtracting both fixes' accuracy radii, and are measured over at least 60 s. They are flagged, not dropped, because either fix could be the wrong one.
10. **Batches** (arrays) are an addition. Each item is its own transaction, so one bad reading can't sink the batch.
11. **The logger adapter's payload format is my invention** (see above). It shows the abstraction; it isn't a claim about Elpro's API.
12. **Shipment IDs are treated as globally unique.** With many vendors, I'd key shipments by `(provider, shipment_id)` or map them to PAXAFE's own shipment entity.

## What I'd add next

- A queue between the webhook and processing (above), with a dead-letter view built on `ingest_events.status = 'rejected'`.
- Per-client rate limiting (Upstash or Vercel KV) and HMAC signature verification, if Tive can sign deliveries.
- Reprocessing as an admin endpoint or background job, not just a CLI.
- Per-provider data-quality dashboards built from `ingest_events.issues`, such as rejection rate by issue code per vendor. This is the feedback you take to a vendor.
- An OpenAPI spec generated from the route types, plus contract tests run against the deployed URL.
- Metrics and alerting (OpenTelemetry → Datadog/Grafana) on rejection rate, p95 latency and per-device silence.
