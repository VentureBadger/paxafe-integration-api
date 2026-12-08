# PAXAFE · Device Integration API

Receives tracker webhooks, validates them, converts them to PAXAFE sensor and location records, and stores them in Postgres.

The exercise asks for Tive. PAXAFE's own `provider` enum lists eight vendors, so the Tive integration is the first adapter behind a shared pipeline: adding a vendor means adding an adapter, not changing the pipeline.

- Stack: Python 3.12, FastAPI on Vercel, Postgres on Supabase, psycopg 3 with plain SQL, fastjsonschema, pytest
- Companion app: [`tive-mock-sender`](https://github.com/VentureBadger/tive-mock-sender), in TypeScript and Next.js

## Start here

A 10-minute review path:

1. [Design at a glance](#design-at-a-glance): the diagram and the four decisions everything else follows from.
2. [Live demo](#live-demo): log in to the mock sender and send a sample. Each send goes through the edge queue; open "stored in the database" to see the raw Tive payload next to the PAXAFE records written.
3. [Tive field mapping](#tive-field-mapping) and [How each provided sample is handled](#how-each-provided-sample-is-handled): the transformation, and the result for each of the 13 samples.
4. [Webhook response](#webhook-response): status codes, and which ones a sender should retry.
5. [Assumptions](#assumptions) and [What I'd add next](#what-id-add-next).

The code to read first is `app/providers/tive.py` (the Tive to PAXAFE transform) and `app/ingest.py` (the shared pipeline). To run it, see [Quick start](#quick-start-local).

## Design at a glance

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

- Every delivery is stored as a raw event first, so any payload can be reprocessed after a mapping fix.
- Readings are first-write-wins per device and timestamp, so retries and duplicates are harmless.
- Tive and the mock sender post to the edge queue, which answers 202 at once and survives a database outage. The API can also be called directly, and then it answers with the exact result.
- A new vendor is one adapter file; the pipeline does not change.

## Live demo

| | |
|---|---|
| API | https://paxafe-integration.vercel.app (health: `/api/health`) |
| Edge Worker | https://paxafe-edge.fancy-waterfall-1cf3.workers.dev (health: `/health`) |
| Mock sender | https://tive-mock-sender-eight.vercel.app (user `paxafe`; password in the submission email) |
| Test API key | in the submission email; scoped to Tive |

## Quick start (local)

Requires [uv](https://docs.astral.sh/uv/) and Docker.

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

`pxf_local_dev_key` matches the mock sender's `.env.example`, so the two apps work together locally without editing anything. Never use a fixed key in a deployed environment; omit `--key` to generate one. Interactive API docs are at `/docs`.

### Layout

| Path | What |
|---|---|
| `app/main.py` | FastAPI routes, auth and body dependencies, the access-log middleware |
| `app/auth.py`, `app/signature.py` | API key lookup and provider scope; Tive signature checks |
| `app/db.py`, `app/log.py` | Connection pool and query helpers; JSON logging |
| `app/ingest.py` | The shared pipeline: contract check, first-write-wins upserts, the event row |
| `app/providers/` | `tive.py` (a pure transform), the adapter interface in `base.py` and the registry in `__init__.py` |
| `app/transform/` | Shared field helpers, rounding, the PAXAFE contract check |
| `app/reprocess.py`, `app/migrate.py` | Replaying stored payloads; the migration runner |
| `app/cli.py` | `uv run paxafe migrate \| apikey-create \| apikey-revoke \| reprocess` |
| `api/index.py` | Vercel entry point |
| `edge/` | Cloudflare Worker + Queue in front of the webhook (TypeScript), the path Tive and the mock sender use; see Design decisions |

### Tests

```bash
uv run pytest tests/unit   # 167 tests, no database needed
uv run pytest              # 238 tests: unit + integration against the paxafe_test database
uv run ruff check && uv run ruff format --check && uv run mypy app
```

The integration tests drop and re-create the `paxafe_test` schema, so run one suite at a time against it, or point `TEST_DATABASE_URL` at a database of your own.

| Suite | Covers |
|---|---|
| `unit/test_samples.py` | All 13 provided samples, each with a pinned status, issue codes and the reason. The reference sample produces exactly the two PAXAFE schema examples. |
| `unit/test_tive_edge_cases.py` | Timestamps (s/ms/µs, UTC fallback, missing offsets, impossible dates), sentinels, ranges, values the database could not store, coordinates, accuracy, IMEI, shipment |
| `unit/test_adapter_conformance.py` | What every adapter must satisfy: contract-valid records, own provider and type, status consistent with output, never throws, deterministic |
| `unit/test_numbers.py` | Rounding, numeric coercion |
| `unit/test_signature.py` | `X-Tive-Signature` parsing and HMAC checks, including rotated secrets |
| `unit/test_uuid7.py` | UUIDv7 event ids |
| `integration/test_ingest.py` | Real Postgres: samples replayed in order, exact replays, 5 concurrent identical deliveries, registry lookups, rename ordering, rollback, database-refused values recorded as 422 |
| `integration/test_http.py` | The FastAPI app: every status code, body limits, provider scoping on writes and reads, a second adapter registered in a test, cursor pagination, one log line per request |
| `integration/test_migrate.py` | The migration runner: racing runners, reruns, edited-migration detection, Supabase role grants revoked |
| `integration/test_reprocess.py` | Every reprocessing path: stale versions, recovery, dry runs, paging, never deleting readings |

CI runs ruff, mypy and all tests against a Postgres service container, checks `requirements.txt` matches `uv.lock`, typechecks and tests the edge Worker, then applies migrations to production on `main` (see Operations).

## API

Every endpoint except `/api/health` requires `X-API-Key`. When `TIVE_WEBHOOK_SECRETS` is set, Tive deliveries must also carry a valid `X-Tive-Signature` (see [Tive signatures](#tive-signatures)).

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/api/webhook/{provider}` | One delivery (a JSON object). Providers: `tive`. |
| `GET` | `/api/events?status=&provider=&device_imei=&request_id=&limit=&cursor=` | Ingestion log, newest first. Pass `next_cursor` to get the next page. |
| `GET` | `/api/events/{id}` | One delivery with its raw payload, issues and the records it produced |
| `GET` | `/api/readings?device_imei=\|device_id=\|shipment_id=&provider=&from=&to=&limit=` | Stored PAXAFE records. One of the three filters is required. |
| `GET` | `/api/health` | Liveness and database readiness |

Read endpoints only return data from providers the key is scoped to. The `provider` filter takes the display name (`Tive`), not the URL slug.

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

A Tive delivery carries one reading, so `reading` is an object, or null when the delivery is rejected. Each record's `outcome` is one of:

| Outcome | Meaning |
|---|---|
| `inserted` | Stored |
| `duplicate` | Another delivery already stored this exact record |
| `conflict` | Another delivery already stored a different record for this device and time; the first is kept |
| `dropped` | Not produced, or failed the PAXAFE contract |
| `updated` / `unchanged` | Only during reprocessing |

The delivery's `status` is `accepted` or `partial` if anything was stored, otherwise `duplicate` or `conflict`, or `rejected` if nothing usable was produced.

| HTTP | When | Retry? |
|---|---|---|
| `200` | `accepted`, `partial`, `duplicate`, `conflict` | No |
| `422` | `rejected`: no usable identity or timestamp, or a value the database refused. The raw payload is stored. | No |
| `400` | Invalid JSON (including numbers too large to store, U+0000 or unpaired surrogates, nesting deeper than 32), which is stored as raw text | No |
| `413` / `415` | Body over 256 KB / not JSON | No |
| `401` / `403` / `404` | Bad key or Tive signature / key not scoped to the provider / unknown provider | No |
| `503` + `Retry-After` | Database unavailable. Nothing from this delivery was committed. | Yes |

## Tive field mapping

| PAXAFE | Tive | Rule |
|---|---|---|
| `device_id` | `DeviceName` | Required. Not `EntityName`, which users can rename. |
| `device_imei` | `DeviceId` | 15 digits. If missing, looked up from the device registry (Assumption 2). |
| `timestamp` | `EntryTimeEpoch` | Epoch ms. Seconds (< 1e11) and µs (≥ 1e14) are converted. Falls back to `EntryTimeUtc`, which must carry `Z` or an offset. |
| `provider` / `type` | | `Tive` / `Active` |
| `temperature` | `Temperature.Celsius` | 2 dp. From `Fahrenheit` if Celsius is missing. Sentinels and values outside [−200, 100] °C become null. |
| `humidity` | `Humidity.Percentage` | 1 dp, [0, 100], sentinels null |
| `light_level` | `Light.Lux` | 1 dp, [0, 200 000]. Only the unscaled sentinels (−32768, −32767, 32767) become null: 3276.7 and 327.67 lux are real light levels. |
| `accelerometer.{x,y,z}` | `Accelerometer.{X,Y,Z}` | 3 dp, ±16 g |
| `accelerometer.magnitude` | `Accelerometer.G` | 3 dp, [0, 28] g. The whole object is null if every value is. |
| `tilt`, `box_open`, `altitude`, `cellular_network_type`, `cellular_operator` | | null: Tive does not report them |
| `latitude` / `longitude` | `Location.*` | Required for a location record. Range-checked; (0, 0) rejected. |
| `location_accuracy` | `Accuracy.Meters`, else `Kilometers` × 1000, else `Miles` × 1609.344 | Integer, ≤ 100 km |
| `location_accuracy_category` | derived | ≤ 100 m High, ≤ 1000 m Medium, else Low |
| `location_source` | `LocationMethod` | `gps`→`GPS`, `wifi`→`WiFi`, `cell`→`Cellular`; unknown values pass through with a warning |
| `address` | `FormattedAddress` | `full_address` only; the parts stay null |
| `battery_level` | `Battery.Percentage` | Integer, [0, 100] |
| `cellular_dbm` | `Cellular.Dbm` | 2 dp, [−150, −20] |
| `wifi_access_points` | `Location.WifiAccessPointUsedCount` | Integer, [0, 1000] |

Fields PAXAFE has no slot for are kept: the probe temperature in `sensor_readings.probe_temperature_c`; battery estimate, charging flag, signal class, geolocation source and tower count in `sensor_readings.extras`; shipment details in `shipments`; account and entity name in `devices`; the full payload in `ingest_events`.

**Bounds exist for storage, not judgement.** Every numeric field has a range that fits its column. Out-of-range values become null with a `VALUE_OUT_OF_RANGE` warning, instead of failing the insert. Alerting thresholds such as 2–8 °C belong downstream.

**Rounding** is half away from zero: `-0.5625` becomes `-0.563`, as the PAXAFE example expects. Python's built-in `round()` would give `-0.562`.

**Address:** the original `FormattedAddress` is kept as `full_address`, and the parts (`street`, `locality`, `state`, `country`, `postal_code`) stay null. The PAXAFE example splits the address, but every part is nullable, and splitting free-text addresses from many countries is guesswork: an earlier heuristic parser got several real formats wrong. A geocoding service would be the reliable way to fill the parts.

## How each provided sample is handled

Replaying the 13 samples in file order, pinned by `tests/integration/test_ingest.py`:

| Sample | Result | Why |
|---|---|---|
| Standard Temperature Shipment | `accepted` | Matches both PAXAFE examples exactly. Warns that `Shipment.DeviceId` names a different tracker. |
| Device A571992 Reading | `conflict` | Latitude 95, so no location. Same device and time as sample 1 with a different temperature (10 vs 10.08); the first is kept. |
| GPS Location Shipment | `accepted` | |
| Vaccine Shipment Checkpoint | `accepted` | Probe 327.67 is a sentinel. |
| Device Name Only | `conflict` | No `DeviceId`; the IMEI resolves from the registry (A571992 seen in sample 1). Same time as sample 1, different content. |
| Biologics Replenishment | `accepted` | Epoch in seconds; converted, it matches `EntryTimeUtc`. |
| Cellular Location Only | `accepted` | Probe −32768 is a sentinel. 500 m cell fix → Medium. |
| Standard Temperature Shipment Update | `accepted` | Three numbers sent as strings, converted with warnings. |
| Device A571992 Follow-up Reading | `conflict` | Longitude −200. Same device and time as sample 1. |
| Clinical Supply Shipment | `accepted` | |
| Minimal Data Payload | `accepted` | Core fields only. |
| Vaccine Shipment Southbound | `accepted` | `EntryTimeUtc` is exactly 5 h off the epoch: local time labelled `Z`. The epoch is kept. |
| Entity and Device Name | `rejected` (422) | No `DeviceId`, and "Ship33CABOL" was never seen. `EntityName` is user-editable and not trusted for identity. |

Sent alone to an empty database, "Device Name Only" is also `rejected`. Its result depends on whether A571992 has been seen before (Assumption 2).

## Design decisions

### Adapters behind one pipeline

An adapter (`app/providers/base.py`) is a pure function: one vendor delivery in, PAXAFE records out. Everything else is shared:

| Shared | Why it doesn't belong in an adapter |
|---|---|
| Provider-scoped keys | A leaked Tive key can't write or read another vendor's data |
| Raw audit log, duplicate detection | Every vendor retries |
| Contract check (fastjsonschema, the provided `px-*.json` schemas unmodified) | An adapter bug can't store an off-contract record or claim another provider |
| Device registry keyed by `(provider, hardware id)` | Each vendor's hardware ids are a separate id space |
| First-write-wins storage, reprocessing | Same semantics for every vendor |

### Adding a provider

Tive is the only adapter today. Elpro, TagnTrac and the other vendors in PAXAFE's `provider` enum would each be:

1. One adapter file in `app/providers/` that maps the vendor's payload to `AdapterResult`.
2. One line in the registry, `app/providers/__init__.py`. The webhook route, key scoping, reads and reprocessing pick it up from there.
3. Fixtures in `tests/unit/test_adapter_conformance.py`, which fails until they exist.

No migrations or route changes. `test_a_new_provider_only_needs_its_adapter_registered` registers a second adapter in a test and checks it is routed, scoped and stored apart from Tive. An adapter only maps a payload, so a source that isn't a webhook (polling a vendor API, a file drop, a backfill from Tive's `trackerData`) needs only a small job that passes each payload to `ingest_payload`.

### Synchronous, one transaction per delivery

The webhook transforms and commits before it responds, so the sender gets an exact result and a 503 is always safe to retry.

Foreign keys on the reading tables are deferred. The event, device and shipment rows are therefore written last, so their row locks are held for milliseconds instead of the whole transaction.

The weakness is that capture depends on Postgres: if the transaction fails or the database is down, nothing is stored and the sender has to retry. Tive's own retry is thin. Its [webhook docs](https://developers.tive.com/docs/webhooks) say it retries once on a 5xx and then moves on, and they state no delay. Tive looks only at the status code, so the detailed answer body serves the mock sender and people debugging, not Tive. An outage longer than that one retry loses deliveries on this path, and they have to be backfilled from Tive's API.

That is why Tive's webhook should point at the second front door, `edge/`, described next: it answers 202 in milliseconds and keeps retrying for about 2 hours. The synchronous endpoint stays for senders that want the exact answer at once, and as the fallback.

### Edge queue (Cloudflare Workers + Queues)

`edge/` is a small TypeScript Worker that puts a durable queue in front of this API:

```
Tive ──► Worker /api/webhook/{provider} ──► Cloudflare Queue ──► consumer ──► POST /api/webhook/{provider} (this API)
          key, scope, size and type checks,    retries, then a        2xx and other 4xx: ack (final answer)
          202 + request id                     dead-letter queue      401, 403: straight to the dead-letter queue
                                                                      5xx, 408, 429 or network error:
                                                                      retry with backoff
```

- Capture no longer depends on the database. The Worker accepts the delivery once the queue has it, so a database outage or a slow transaction delays processing instead of losing data. Locally: with the API stopped, deliveries still get 202, and they are stored as soon as it is back.
- The ingest code is unchanged. The consumer calls the same synchronous endpoint, which is already idempotent (first write wins), so the queue's at-least-once redelivery is harmless.
- The Worker only lets known keys through: `EDGE_KEY_HASHES` is a comma-separated list of SHA-256 key hashes, each optionally followed by its providers (`<hash>:tive`, or `tive|<next provider>`), so an out-of-scope post gets 403 at the edge instead of a 202. A scope naming an unknown provider, or left empty after the colon, disables the key instead of opening it to every provider. Revoking a key means removing its hash here as well as `apikey-revoke`. If the API still refuses a key or signature (401/403), retrying cannot help, so the message goes straight to the dead-letter queue, to be replayed once the configuration is fixed.
- The key travels inside the queue message, so the API applies the client's full scope. The cost: keys sit in queue and dead-letter messages, readable by anyone with access to the Cloudflare account. Production would enqueue a key hash and have the consumer authenticate with one service key.
- The result is read back with `GET /api/events?request_id=<id>` (the id from the 202). The mock sender does exactly that for every send when its `EDGE_URL` is set.
- The queue is never a single point of failure. If the Worker cannot put a delivery on the queue, it posts it straight to this API and returns the API's own answer, marked `x-ingest-path: direct` (queued deliveries are marked `queued`). Only when the queue and the API are both down does the sender get the edge's 503 + `Retry-After: 5`, which Tive retries once. If the Worker itself is down, the runbook step is pointing the Tive webhook back at this API's URL.
- Retries back off from 2 s doubling to 5 min, plus up to 25% random spread so a backlog does not retry in lockstep. A `Retry-After` can lengthen a wait, up to the 5 min cap, but never shorten it below the backoff. After 30 retries (about 2 hours) a message moves to `paxafe-ingest-dlq`, which keeps it for the queue's retention period (4 days by default) until replayed.
- At most 5 consumer invocations run at once (`max_concurrency`), each posting up to 25 messages, so draining a backlog after an outage cannot open more connections than the database can take.
- Spikes: the Worker only writes to the queue, so a burst costs the API nothing at intake. The consumer drains at most 5 batches of 25 at a time, which caps the load on the API and on Supabase's connection pool; extra traffic waits in the queue instead of turning into timeouts. A 429 or 5xx from the API backs the message off, so an overloaded API slows the drain rather than losing data.
- Limits: bodies up to 120,000 bytes, counted as they stream in. A queue message holds 128 KB, and one that a large signature header pushes past that is delivered directly instead. For queued deliveries, `received_at` is when the API processed the message; the edge arrival time is in the Worker's logs.

Run it locally (it simulates the queue):

```bash
cd edge && npm install
cp .dev.vars.example .dev.vars   # allows pxf_local_dev_key, points at localhost:3100
npm run dev                      # http://localhost:8787, forwards to API_URL from .dev.vars
npm test                         # 31 tests: capture checks, key scope, streamed size cap, direct fallback, ack/retry decisions, backoff
```

Deploy: set `vars.API_URL` in `wrangler.jsonc` to the deployed API, then `npx wrangler login`, `npx wrangler queues create paxafe-ingest`, `npx wrangler queues create paxafe-ingest-dlq`, `npx wrangler secret put EDGE_KEY_HASHES`, then `npm run deploy`.

### Accept what we can, report everything, never lose data

| Scope | Effect | Examples |
|---|---|---|
| payload error | Only the raw event is stored; 422 | no IMEI, no timestamp, timestamp > 24 h ahead |
| record error | That record is dropped, the other kept; `partial` | latitude 95, (0, 0), missing Location |
| warning | Value nulled or corrected and flagged | sentinels, out-of-range values, numeric strings, epoch in seconds |

Every delivery that passes authentication and the size check is in `ingest_events`, including unparseable bodies, and bodies that are not UTF-8 (both 400). Issue codes are also stored per reading (`quality_flags`), so "temperatures that came from a coerced value" is one query.

### Idempotency

Each reading is keyed by `(device_imei, recorded_at, provider)` and the first write wins. A replay of the same reading, in any body or key order, is reported as `duplicate`; different content for the same device and time is a `conflict` with a `READING_ALREADY_EXISTS` warning. Overwriting an observed reading would break the audit trail. Every delivery, including the losing one, stays in `ingest_events`. Concurrent identical deliveries are serialized by the unique key itself; a test fires five at once.

### Versioning and reprocessing

Every event and reading records the `transform_version` that produced it. After a mapping fix, stored raw payloads can be replayed:

```bash
uv run paxafe reprocess --dry-run                 # one transaction, rolled back at the end
uv run paxafe reprocess --stale --limit 1000     # only events from an older transform version
uv run paxafe reprocess --event <uuid> --event <uuid>
```

Reprocessing uses the same first-write-wins upsert. It updates a row only if this event owns it, never another event's row. A previously rejected event can become accepted. Readings a new mapping no longer produces are kept, never deleted. It pages through history in batches of 100, one transaction per event. An event that fails to replay is logged and listed under `failed`, and the run continues.

A dry run is one transaction, so each replay sees what the earlier ones would have written. It holds its row locks until it ends, which blocks live ingest for those devices: run it off-peak or with `--limit`.

## Database

| Table | Notes |
|---|---|
| `ingest_events` | Append-only: raw payload (or raw body), status, issues, request id, client, timing |
| `sensor_readings` / `location_readings` | Primary key `(device_imei, recorded_at, provider)`. Typed `numeric` columns at contract precision, `quality_flags`, `transform_version`, and the exact validated record in `px_payload`. |
| `devices` | Keyed by `(provider, device_imei)`; the column holds the vendor's hardware id (an IMEI for Tive). Only a newer stored reading changes its name, entity or account; a delivery that stores nothing changes nothing. |
| `shipments` | Only a delivery with a newer reading (`last_reading_at`) updates it. Fields merge with `COALESCE`, so a sparse payload can't erase them; a ship-from or ship-to endpoint is replaced as a whole. |
| `api_clients` | SHA-256 hash of each key, `allowed_providers`, revocation, `last_used_at` (written at most once a minute) |

Every query has an index, checked with `EXPLAIN`:

| Query | Index |
|---|---|
| Key lookup | `api_clients.key_hash` (unique) |
| Device by name | `devices (provider, device_name)` |
| Existing-reading check, readings by IMEI | reading primary key `(device_imei, recorded_at, provider)` |
| Readings by device name or shipment | `(device_id, recorded_at desc)`, partial `(shipment_id, recorded_at desc)` |
| Ingestion log, newest first | `(received_at desc, id desc)`; by status `(status, received_at desc, id desc)` over every status except `accepted`, which is most rows and reads fine from the first index; by device `(device_imei, received_at desc)`; by request id |
| Reprocessing pages | `(provider, received_at, id)`; readings `(event_id)` |

Event ids are UUIDv7, so new rows append to the end of the primary-key index instead of landing on random pages. Unindexed on purpose: `api_client_id` (its target is never deleted) and the readings' foreign keys to `devices` and `shipments` (never deleted either).

At scale, the reading and event tables would be range-partitioned by month with a retention policy. At 5,000 devices reporting every 10 minutes, measured row sizes (about 4.5 KB per delivery with indexes) give roughly 3 GB a day across the event and reading tables.

## Deployment (Vercel + Supabase)

1. Create the Supabase project in the region `vercel.json` pins the functions to (`iad1`, which is `us-east-1`), or change `regions` to match. Every webhook makes about 16 round trips to the database.
2. Run migrations over the direct or session connection (DDL needs a session): `MIGRATION_DATABASE_URL=postgresql://…:5432/postgres uv run paxafe migrate`
3. Create keys: `uv run paxafe apikey-create "Tive webhook"` (Tive only by default) and `uv run paxafe apikey-create "Mock sender"`.
4. On Vercel, set `DATABASE_URL` to the transaction pooler (port 6543); connections use `prepare_threshold=None` for it, and the pool size is `DB_POOL_MAX` (default 5).
5. If the Tive webhook has a secret key, set `TIVE_WEBHOOK_SECRETS` to it on Vercel.
6. Check `curl https://<api>.vercel.app/api/health`: it reports the database and the latest applied migration.

## Operations

### Migrations

- Forward-only SQL files in `supabase/migrations`, applied in name order by `uv run paxafe migrate` and recorded in `schema_migrations` with a SHA-256 checksum. Use this runner, not `supabase db push`: the two keep separate histories.
- Safe to run concurrently: an advisory lock serializes runners, and each file is applied in its own transaction with its version row, so a failure leaves nothing half-applied.
- Editing a migration that was already applied stops the runner with an error. Fix forward with a new file.
- DDL runs with `lock_timeout = 5s`, so a migration waiting on a busy table fails instead of queueing every webhook behind it. Rerun it at a quieter moment, or split it.
- In CI, the `migrate-production` job applies migrations after tests pass on `main`, using the `MIGRATION_DATABASE_URL` secret of the `production` environment (it does nothing until that secret exists). Vercel deploys the same commit in parallel, so every migration must work with both the old and the new code: add columns as nullable, backfill, and only drop or tighten in a later release (expand, then contract).
- Rollback: promote the previous Vercel deployment; the schema stays, which expand-then-contract makes safe. A bad migration is undone by a new one. Data recovery relies on Supabase backups; enable point-in-time recovery for production.
- Indexes on large tables need `create index concurrently`, which cannot run in a transaction; run those by hand and record them in a migration with `if not exists`.

### Logging

Every `/api/*` request except the health check writes exactly one JSON line (errors to stderr, the rest to stdout), which Vercel collects:

```json
{"level":"info","msg":"webhook","time":"…","request_id":"…","method":"POST","path":"/api/webhook/tive","status":200,"ms":38,
 "client":"Tive webhook","provider":"Tive","event_id":"…","ingest_status":"partial","stored":true,"issue_codes":["MISSING_LOCATION"]}
```

- `level` follows the HTTP status: `error` for 5xx, `warn` for 4xx (including 401s, so key misuse is visible), `info` otherwise.
- Unexpected errors add a second `error` line with the message, SQLSTATE `code` and stack.
- `request_id` is echoed from `X-Request-Id` when the sender provides one, returned in the response header, and stored on the event, so one id ties the sender's log, our log line and the database row together.
- Never logged: API keys, payload contents, coordinates. Payloads live in `ingest_events`, behind the database's access control.
- For alerting, add a Vercel log drain (Datadog, Axiom, Better Stack) and alert on: any `status >= 500`, the share of `ingest_status = "rejected"` per provider, p95 of `ms`, and an uptime check on `/api/health`.

### Timeouts

Each ingest and reprocess transaction sets `statement_timeout = 10s` and `lock_timeout = 5s` in its first statement. A stuck lock therefore becomes a quick 503 instead of a request hanging until Vercel kills the function at 30 s. Tive retries a 5xx only once; the edge queue retries it for about 2 hours. Connections time out after 10 s.

### API keys

Create with `uv run paxafe apikey-create`, which prints the key once and stores only its hash. Rotate by creating a new key, switching the sender to it, then `uv run paxafe apikey-revoke <prefix>` (the 8-character prefix printed at creation). Revocation applies on the next request.

### Tive signatures

A Tive webhook with a secret key sends `X-Tive-Signature: t=<timestamp>,v1=<signature>`, where the signature is the Base64 HMAC-SHA256 of `<timestamp>.<raw body>` under that secret ([Tive docs](https://developers.tive.com/docs/webhook-signatures)). Set `TIVE_WEBHOOK_SECRETS` to the secret, or to a comma-separated list while rotating, and every Tive delivery without a valid signature gets 401. Unset, signatures are not checked. The check covers the raw bytes, before any parsing.

The edge Worker forwards the header and the body unchanged, and the API checks the signature when the message arrives. There is no freshness window on the timestamp: a queued message can arrive up to 2 hours late, and a replayed delivery is recorded as a duplicate anyway. The format follows Tive's docs; it has not been checked against a real Tive delivery.

### Database access

RLS is on with no policies, and a second migration revokes every grant Supabase gives its `anon` and `authenticated` roles, including default grants on future tables. Supabase's REST API therefore cannot read or write anything. The service connects as the table owner.

## Assumptions

1. `device_id` is `DeviceName`, as the PAXAFE schema says. `EntityName` is stored but never used for identity.
2. A missing `DeviceId` is resolved only if exactly one IMEI has used that `DeviceName` for this provider; otherwise the payload is rejected rather than guessed. A rejected payload can be recovered later with `uv run paxafe reprocess --event <id>`.
3. `EntryTimeEpoch` is authoritative; a disagreeing `EntryTimeUtc` is reported. A UTC string without an offset is ignored, not read in the server's timezone.
4. Sentinels (−32768, −32767, 32767 and their ÷10 and ÷100 forms) mean "no reading" for temperature, probe, humidity and accelerometer values. Light uses only the unscaled forms.
5. Temperature plausibility is [−200, 100] °C, wide enough for LN2 dry shippers (about −190 °C).
6. `ProbeTemperature` is a different sensor and never replaces `Temperature`.
7. Address parts stay null; `full_address` keeps the original text (see Address above).
8. Accuracy categories (≤ 100 m, ≤ 1000 m) are my choice; the schema gives one data point (23 m → High).
9. Shipment IDs are treated as globally unique. With many vendors I'd key them by provider.

## What I'd add next

- A deployed dead-letter replay: today messages in `paxafe-ingest-dlq` wait for a manual replay.
- Per-client rate limiting.
- Per-provider data-quality reporting from `ingest_events.issues`: the feedback you take to a vendor.
