# PAXAFE · Device Integration API

Receives Tive webhooks, validates them, converts each one to PAXAFE sensor and location records, and stores them in Postgres.

Python 3.12, FastAPI on Vercel, Postgres on Supabase, psycopg 3 with plain SQL, pytest. The mock sender is a separate repo: [`tive-mock-sender`](https://github.com/VentureBadger/tive-mock-sender).

| | |
|---|---|
| API | https://paxafe-integration.vercel.app (`/api/health`, docs at `/docs`) |
| Edge Worker | https://paxafe-edge.fancy-waterfall-1cf3.workers.dev (`/health`) |
| Mock sender | https://tive-mock-sender-eight.vercel.app (user `paxafe`, password in the submission email) |
| Test API key | In the submission email, scoped to Tive |

If you only have a few minutes: read the design section below, send a sample from the mock sender and open "stored in the database", then look at `app/providers/tive.py` (the transform) and `app/ingest.py` (the pipeline).

## Design

```mermaid
flowchart TB
    Tive[Tive webhook] --> Edge[Edge Worker · Cloudflare]
    Edge --> Queue[(Queue: retries, then dead-letter)]
    Queue --> Auth
    Edge -. queue down .-> Auth
    Sender[Mock sender · Next.js] --> Edge
    subgraph API[Ingest API · FastAPI on Vercel]
        direction LR
        Auth[Key, scope, signature checks] --> Adapter[Tive adapter: raw to PAXAFE records] --> Contract[PAXAFE schema check]
    end
    Contract --> DB[(Postgres · Supabase: raw event + sensor and location readings)]
```

`POST /api/webhook/tive` on the API does all the work in one transaction and answers with the exact result. The edge Worker is an optional front door on the same path that queues deliveries and forwards them, unchanged, to that endpoint.

### One pipeline, one adapter per vendor

PAXAFE's `provider` enum lists eight vendors, so Tive is built as the first adapter rather than a one-off. An adapter (`app/providers/base.py`) is a pure function from one vendor payload to PAXAFE records. Everything else is shared: key scoping, the raw event log, the PAXAFE schema check, the device registry, first-write-wins storage and reprocessing.

Adding a vendor means one adapter file, one line in `app/providers/__init__.py`, and fixtures in `tests/unit/test_adapter_conformance.py` (which fails until they exist). No migrations or route changes. `test_a_new_provider_only_needs_its_adapter_registered` checks this with a second adapter.

### Synchronous API, durable queue in front

The API transforms and commits before it responds, so a caller gets the exact outcome per record and a 503 is always safe to retry. Foreign keys are deferred and the device, shipment and event rows are written last, which keeps row locks short.

The catch is that capture then depends on Postgres. [Tive's docs](https://developers.tive.com/docs/webhooks) say it retries a 5xx once and moves on, so a database outage would lose deliveries. The edge Worker (`edge/`, TypeScript) fixes that: it checks the key, puts the delivery on a Cloudflare Queue and answers 202 in milliseconds. A consumer posts each message to the same API endpoint and retries for about 2 hours. Tive and the mock sender both send through it. Details are under [Edge queue](#edge-queue).

### Keep everything, accept what we can

Every authenticated delivery is stored as a raw event before anything else, including bodies that aren't valid JSON. A mapping bug can therefore be fixed and the stored payloads replayed (`uv run paxafe reprocess`).

Problems are graded rather than all-or-nothing:

| Scope | Effect | Examples |
|---|---|---|
| Payload error | Only the raw event is stored; 422 | No IMEI, no timestamp, timestamp more than 24 h ahead |
| Record error | That record is dropped, the other kept; `partial` | Latitude 95, (0, 0), missing location |
| Warning | Value nulled or corrected, and flagged | Sentinels, out-of-range values, numbers sent as strings, epoch in seconds |

Issue codes are also stored on each reading (`quality_flags`), so you can query, say, every temperature that came from a coerced value.

### First write wins

Readings are keyed by `(device_imei, recorded_at, provider)`. A replay of the same reading, in any key order, is a `duplicate`; different content for the same device and time is a `conflict` and the first one stays. Overwriting an observed reading would break the audit trail, and this makes the queue's at-least-once delivery harmless. Concurrent identical deliveries are serialized by the unique key; a test fires five at once.

### Versioned transforms

Every event and reading records the `transform_version` that produced it. After a mapping fix:

```bash
uv run paxafe reprocess --dry-run                 # one transaction, rolled back
uv run paxafe reprocess --stale --limit 1000      # only events from an older version
uv run paxafe reprocess --event <uuid>
```

Reprocessing uses the same first-write-wins upsert, updates only rows its own event produced, and never deletes readings. A previously rejected event can become accepted. It runs in pages of 100, one transaction per event, and keeps going past failures. A dry run is a single transaction and holds its locks until the end, so run it off-peak or with `--limit`.

## Quick start (local)

Needs [uv](https://docs.astral.sh/uv/) and Docker.

```bash
uv sync
cp .env.example .env
docker compose up -d           # Postgres 17 on :54329, plus a paxafe_test database
uv run paxafe migrate
uv run paxafe apikey-create "Local dev" --key pxf_local_dev_key
uv run uvicorn app.main:app --port 3100 --env-file .env --reload

export KEY=pxf_local_dev_key
curl -X POST localhost:3100/api/webhook/tive \
  -H 'content-type: application/json' -H "x-api-key: $KEY" \
  -d '{"DeviceId":"863257063350583","DeviceName":"A571992","EntryTimeEpoch":1739215646000,
       "Temperature":{"Celsius":10.078125},"Location":{"Latitude":40.810562,"Longitude":-73.879285}}'
```

`pxf_local_dev_key` matches the mock sender's `.env.example`, so the two run together locally with no edits. Don't use a fixed key anywhere deployed; leave out `--key` to generate one.

### Tests

```bash
uv run pytest tests/unit   # 167 tests, no database needed
uv run pytest              # 238 tests, including integration tests against paxafe_test
uv run ruff check && uv run ruff format --check && uv run mypy app
```

The integration tests drop and re-create the `paxafe_test` schema, so run one suite at a time against it, or set `TEST_DATABASE_URL` to your own database.

| Suite | Covers |
|---|---|
| `unit/test_samples.py` | All 13 provided samples, each pinned to a status and issue codes. The reference sample produces exactly the two PAXAFE schema examples. |
| `unit/test_tive_edge_cases.py` | Timestamps (s, ms, µs, UTC fallback, missing offsets), sentinels, ranges, unstorable values, coordinates, accuracy, IMEI, shipment |
| `unit/test_adapter_conformance.py` | Rules every adapter must meet: valid records, its own provider, consistent status, never throws, deterministic |
| `unit/test_numbers.py`, `test_signature.py`, `test_uuid7.py` | Rounding and coercion, `X-Tive-Signature` checks with rotated secrets, event ids |
| `integration/test_ingest.py` | Real Postgres: the samples in order, replays, concurrent duplicates, device lookups, rollback, values the database refuses |
| `integration/test_http.py` | Every status code, body limits, provider scoping, a second adapter, pagination, one log line per request |
| `integration/test_migrate.py` | Concurrent runners, reruns, edited-migration detection, Supabase grants revoked |
| `integration/test_reprocess.py` | Stale versions, recovery, dry runs, paging, never deleting readings |

CI runs lint, types and all tests against a Postgres container, checks `requirements.txt` against `uv.lock`, tests the edge Worker, and applies migrations to production on `main`.

### Layout

| Path | What |
|---|---|
| `app/main.py` | Routes, auth and body handling, access log |
| `app/auth.py`, `app/signature.py` | API keys and provider scope; Tive signatures |
| `app/ingest.py` | The shared pipeline: contract check, upserts, the event row |
| `app/providers/` | `tive.py`, the adapter interface (`base.py`) and the registry |
| `app/transform/` | Field helpers, rounding, the PAXAFE contract check |
| `app/reprocess.py`, `app/migrate.py`, `app/cli.py` | Replays, the migration runner, the `paxafe` CLI |
| `app/db.py`, `app/log.py` | Connection pool and query helpers; JSON logging |
| `api/index.py` | Vercel entry point |
| `edge/` | Cloudflare Worker and queue consumer |

## API

Every endpoint except `/api/health` needs `X-API-Key`. When `TIVE_WEBHOOK_SECRETS` is set (it is in production), Tive deliveries also need a valid `X-Tive-Signature`.

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/api/webhook/{provider}` | One delivery (a JSON object). Providers: `tive`. |
| `GET` | `/api/events?status=&provider=&device_imei=&request_id=&limit=&cursor=` | Ingestion log, newest first; pass `next_cursor` for the next page |
| `GET` | `/api/events/{id}` | One delivery with its raw payload, issues and stored records |
| `GET` | `/api/readings?device_imei=\|device_id=\|shipment_id=&provider=&from=&to=&limit=` | Stored PAXAFE records; one of the three filters is required |
| `GET` | `/api/health` | Liveness, database and latest migration |

Reads only return data from providers the key is scoped to. The `provider` filter takes the display name (`Tive`), not the URL slug.

### Webhook response

```jsonc
{
  "request_id": "…",
  "event_id": "…",
  "provider": "Tive",
  "status": "partial",
  "reading": {
    "timestamp": 1739215646000,
    "sensor":   { "stored": true,  "outcome": "inserted", "data": { /* PAXAFE sensor record */ } },
    "location": { "stored": false, "outcome": "dropped",  "data": null }
  },
  "issues": [
    { "code": "INVALID_COORDINATES", "severity": "error", "scope": "location", "field": "Location",
      "message": "Coordinates (95, -73) are out of range; no location record produced" }
  ]
}
```

`reading` is null when the delivery is rejected. Each record's `outcome` is `inserted`, `duplicate`, `conflict` (a different record already exists for that device and time), `dropped`, or during reprocessing `updated` / `unchanged`. The delivery `status` is `accepted` or `partial` if anything was stored, otherwise `duplicate`, `conflict` or `rejected`.

| HTTP | When | Retry? |
|---|---|---|
| `200` | `accepted`, `partial`, `duplicate`, `conflict` | No |
| `422` | `rejected`: no usable identity or timestamp, or a value the database refused. The raw payload is stored. | No |
| `400` | Invalid JSON (also numbers too large to store, U+0000, unpaired surrogates, nesting deeper than 32), stored as raw text | No |
| `413` / `415` | Body over 256 KB / not JSON | No |
| `401` / `403` / `404` | Bad key or signature / key not scoped to the provider / unknown provider | No |
| `503` + `Retry-After` | Database unavailable; nothing was committed | Yes |

## Tive field mapping

| PAXAFE | Tive | Rule |
|---|---|---|
| `device_id` | `DeviceName` | Required. Not `EntityName`, which users can rename. |
| `device_imei` | `DeviceId` | 15 digits. If missing, looked up from known devices (Assumption 2). |
| `timestamp` | `EntryTimeEpoch` | Epoch ms; seconds (< 1e11) and µs (≥ 1e14) are converted. Falls back to `EntryTimeUtc` if it has `Z` or an offset. |
| `provider` / `type` | | `Tive` / `Active` |
| `temperature` | `Temperature.Celsius` | 2 dp, from `Fahrenheit` if needed. Sentinels and values outside [−200, 100] °C become null. |
| `humidity` | `Humidity.Percentage` | 1 dp, [0, 100] |
| `light_level` | `Light.Lux` | 1 dp, [0, 200 000]. Only −32768, −32767 and 32767 are sentinels; 3276.7 lux is real light. |
| `accelerometer.{x,y,z}` | `Accelerometer.{X,Y,Z}` | 3 dp, ±16 g |
| `accelerometer.magnitude` | `Accelerometer.G` | 3 dp, [0, 28] g. The object is null if every value is. |
| `tilt`, `box_open`, `altitude`, `cellular_network_type`, `cellular_operator` | | Null; Tive doesn't report them |
| `latitude` / `longitude` | `Location.*` | Required for a location record. Range-checked; (0, 0) rejected. |
| `location_accuracy` | `Accuracy.Meters`, else `Kilometers` × 1000, else `Miles` × 1609.344 | Integer, ≤ 100 km |
| `location_accuracy_category` | derived | ≤ 100 m High, ≤ 1000 m Medium, else Low |
| `location_source` | `LocationMethod` | `gps` → `GPS`, `wifi` → `WiFi`, `cell` → `Cellular`; unknown values pass through with a warning |
| `address` | `FormattedAddress` | `full_address` only (Assumption 7) |
| `battery_level` | `Battery.Percentage` | Integer, [0, 100] |
| `cellular_dbm` | `Cellular.Dbm` | 2 dp, [−150, −20] |
| `wifi_access_points` | `Location.WifiAccessPointUsedCount` | Integer, [0, 1000] |

Tive fields PAXAFE has no slot for are still kept: probe temperature in `sensor_readings.probe_temperature_c`, battery estimate, charging and signal details in `sensor_readings.extras`, shipment details in `shipments`, account and entity name in `devices`, and the whole payload in `ingest_events`.

The ranges are there so values fit their columns, not to judge them. An out-of-range value becomes null with a `VALUE_OUT_OF_RANGE` warning instead of failing the insert. Alert thresholds like 2–8 °C belong downstream.

Rounding is half away from zero, so `-0.5625` becomes `-0.563` as the PAXAFE example expects (Python's `round()` gives `-0.562`).

## How each provided sample is handled

The 13 samples replayed in file order, pinned by `tests/integration/test_ingest.py`:

| Sample | Result | Why |
|---|---|---|
| Standard Temperature Shipment | `accepted` | Matches both PAXAFE examples exactly. Warns that `Shipment.DeviceId` names a different tracker. |
| Device A571992 Reading | `conflict` | Latitude 95, so no location. Same device and time as sample 1 with a different temperature; the first is kept. |
| GPS Location Shipment | `accepted` | |
| Vaccine Shipment Checkpoint | `accepted` | Probe 327.67 is a sentinel. |
| Device Name Only | `conflict` | No `DeviceId`; the IMEI is found from sample 1. Same time as sample 1, different content. |
| Biologics Replenishment | `accepted` | Epoch in seconds, converted. |
| Cellular Location Only | `accepted` | Probe −32768 is a sentinel. 500 m cell fix → Medium. |
| Standard Temperature Shipment Update | `accepted` | Three numbers sent as strings, converted with warnings. |
| Device A571992 Follow-up Reading | `conflict` | Longitude −200. Same device and time as sample 1. |
| Clinical Supply Shipment | `accepted` | |
| Minimal Data Payload | `accepted` | Core fields only. |
| Vaccine Shipment Southbound | `accepted` | `EntryTimeUtc` is exactly 5 h off the epoch (local time labelled `Z`); the epoch wins. |
| Entity and Device Name | `rejected` (422) | No `DeviceId`, and "Ship33CABOL" was never seen. `EntityName` isn't trusted for identity. |

Sent alone to an empty database, "Device Name Only" is also `rejected`, because A571992 hasn't been seen yet.

## Edge queue

```
Tive ──► Worker /api/webhook/{provider} ──► Cloudflare Queue ──► consumer ──► POST /api/webhook/{provider} (this API)
          key, scope, size and type checks,    retries, then a        2xx and other 4xx: ack
          202 + request id                     dead-letter queue      401, 403: dead-letter queue
                                                                      5xx, 408, 429, network error: retry
```

- The Worker only lets known keys through. `EDGE_KEY_HASHES` lists SHA-256 key hashes, each optionally scoped (`<hash>:tive`), so an out-of-scope post gets 403 at the edge. Revoking a key means removing its hash here as well.
- The consumer calls the same API endpoint, so the ingest code is unchanged. A 401 or 403 from the API won't fix itself, so it goes straight to the dead-letter queue for replay once the config is fixed.
- Retries back off from 2 s, doubling to 5 min, with up to 25% jitter. `Retry-After` can lengthen a wait up to that cap. After 30 retries (about 2 hours) a message moves to `paxafe-ingest-dlq`.
- At most 5 consumers run at once, 25 messages each, so draining a backlog can't flood the database. A burst just waits in the queue.
- If the queue is unavailable, the Worker posts straight to the API and returns its answer (`x-ingest-path: direct`; queued ones say `queued`). Only if both are down does the caller get a 503 with `Retry-After: 5`. If the Worker itself is down, point the Tive webhook at the API.
- The 202 carries a request id; `GET /api/events?request_id=<id>` returns the stored result. The mock sender polls this after every send.
- Bodies are capped at 120,000 bytes. `received_at` on a queued delivery is when the API processed it; arrival time is in the Worker's logs.
- Trade-off: the client's API key travels inside the queue message so the API can apply its full scope. Anyone with access to the Cloudflare account could read it. In production I'd enqueue a key hash and have the consumer use one service key.

Run it locally (Wrangler simulates the queue):

```bash
cd edge && npm install
cp .dev.vars.example .dev.vars   # allows pxf_local_dev_key, points at localhost:3100
npm run dev                      # http://localhost:8787
npm test                         # 31 tests
```

Deploy: set `vars.API_URL` in `wrangler.jsonc`, then `npx wrangler login`, `npx wrangler queues create paxafe-ingest`, `npx wrangler queues create paxafe-ingest-dlq`, `npx wrangler secret put EDGE_KEY_HASHES`, and `npm run deploy`.

## Database

| Table | Notes |
|---|---|
| `ingest_events` | Append-only: raw payload or body, status, issues, request id, client, timing |
| `sensor_readings` / `location_readings` | Key `(device_imei, recorded_at, provider)`. Typed `numeric` columns, `quality_flags`, `transform_version`, and the validated PAXAFE record in `px_payload`. |
| `devices` | Keyed by `(provider, device_imei)`. Only a newer stored reading changes its name, entity or account. |
| `shipments` | Only a newer reading updates it. Fields merge with `COALESCE`, so a sparse payload can't erase them. |
| `api_clients` | SHA-256 key hashes, `allowed_providers`, revocation, `last_used_at` |

Every query has an index, checked with `EXPLAIN`:

| Query | Index |
|---|---|
| Key lookup | `api_clients.key_hash` (unique) |
| Device by name | `devices (provider, device_name)` |
| Readings by IMEI, existing-reading check | Reading primary key |
| Readings by device name or shipment | `(device_id, recorded_at desc)`, partial `(shipment_id, recorded_at desc)` |
| Ingestion log | `(received_at desc, id desc)`; by status (partial, excludes `accepted`); by device; by request id |
| Reprocessing | `(provider, received_at, id)`; readings by `event_id` |

Event ids are UUIDv7, so inserts append to the index instead of landing on random pages. At scale the reading and event tables would be partitioned by month with a retention policy: 5,000 devices reporting every 10 minutes comes to about 3 GB a day at the measured 4.5 KB per delivery.

RLS is on with no policies, and a migration revokes every grant Supabase gives `anon` and `authenticated`, so Supabase's REST API can't reach the data. The service connects as the table owner.

## Deployment (Vercel + Supabase)

1. Create the Supabase project in the region `vercel.json` pins (`iad1` = `us-east-1`); each webhook makes about 16 round trips to the database.
2. Run migrations over the direct or session connection: `MIGRATION_DATABASE_URL=postgresql://…:5432/postgres uv run paxafe migrate`.
3. Create keys: `uv run paxafe apikey-create "Tive webhook"` (Tive only by default).
4. On Vercel, set `DATABASE_URL` to the transaction pooler (port 6543). Pool size is `DB_POOL_MAX` (default 5).
5. Set `TIVE_WEBHOOK_SECRETS` to the Tive webhook's secret.
6. Check `/api/health`; it reports the database and the latest migration.

## Operations

**Migrations.** Forward-only SQL in `supabase/migrations`, applied by `uv run paxafe migrate` (not `supabase db push`; they keep separate histories). An advisory lock serializes runners, each file runs in its own transaction, and editing an applied migration stops the runner. DDL runs with `lock_timeout = 5s` so it fails rather than queueing webhooks behind it. CI applies migrations after tests pass on `main` while Vercel deploys the same commit, so changes are expand-then-contract: add nullable, backfill, drop later. Rollback is promoting the previous Vercel deployment.

**Logging.** Each `/api/*` request except health writes one JSON line: level by status (5xx error, 4xx warn), request id, client, provider, event id, ingest status, issue codes and duration. Unexpected errors add a line with the SQLSTATE and stack. The request id comes from `X-Request-Id` if sent, is returned, and is stored on the event, so one id links the sender, the log and the row. Keys, payloads and coordinates are never logged. For alerting I'd add a log drain and alert on 5xx, the rejected share per provider, p95 latency, and a health check.

**Timeouts.** Each transaction sets `statement_timeout = 10s` and `lock_timeout = 5s`, so a stuck lock becomes a quick 503 instead of a function killed at 30 s.

**API keys.** `uv run paxafe apikey-create` prints the key once and stores only its hash. To rotate, create a new key, switch the sender, then `uv run paxafe apikey-revoke <prefix>`.

**Tive signatures.** Tive sends `X-Tive-Signature: t=<timestamp>,v1=<signature>`, a Base64 HMAC-SHA256 of `<timestamp>.<raw body>` ([docs](https://developers.tive.com/docs/webhook-signatures)). `TIVE_WEBHOOK_SECRETS` takes one secret, or a comma-separated list while rotating; unset, signatures aren't checked. There's no freshness window, because a queued message can arrive 2 hours late and a replay is stored only as a duplicate. The format follows Tive's docs but hasn't been tested against a real Tive delivery.

## Assumptions

1. `device_id` is `DeviceName`, as the PAXAFE schema says. `EntityName` is stored but never used for identity.
2. A missing `DeviceId` is resolved only if exactly one IMEI has used that `DeviceName`; otherwise the payload is rejected rather than guessed. It can be recovered later with `uv run paxafe reprocess --event <id>`.
3. `EntryTimeEpoch` is authoritative; a disagreeing `EntryTimeUtc` is reported. A UTC string without an offset is ignored.
4. −32768, −32767, 32767 and their ÷10 and ÷100 forms mean "no reading" for temperature, probe, humidity and accelerometer. Light uses only the unscaled forms.
5. Temperatures are plausible from −200 to 100 °C, wide enough for LN2 dry shippers (about −190 °C).
6. `ProbeTemperature` is a different sensor and never replaces `Temperature`.
7. Address parts stay null and `full_address` keeps the original text. Splitting free-text addresses from many countries is guesswork; a geocoder would do it properly.
8. The accuracy categories (≤ 100 m, ≤ 1000 m) are my choice; the schema gives one example (23 m → High).
9. Shipment IDs are globally unique. With many vendors I'd key them by provider.

## What I'd add next

- A deployed replay for the dead-letter queue (today it's manual).
- Per-client rate limiting.
- Per-provider data-quality reports from `ingest_events.issues`, to take back to vendors.
