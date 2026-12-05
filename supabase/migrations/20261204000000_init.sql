-- PAXAFE Tive integration: initial schema.
--
-- Layout:
--   ingest_events     every webhook delivery, raw payload included (audit / replay log)
--   devices           registry of known trackers (IMEI <-> DeviceName)
--   shipments         shipment metadata seen on payloads
--   sensor_readings   normalized PAXAFE sensor records (one per device + timestamp)
--   location_readings normalized PAXAFE location records (one per device + timestamp)
--   api_clients       hashed API keys
--
-- Readings keep both typed columns (for querying / alerting) and the exact
-- PAXAFE contract payload (px_payload) so downstream consumers get
-- byte-for-byte what we validated, without re-deriving it from columns.

create table api_clients (
  id            uuid primary key default gen_random_uuid(),
  name          text not null,
  key_prefix    text not null,                    -- first chars of the key, safe to log/display
  key_hash      text not null unique,             -- sha256(key), hex; the key itself is never stored
  is_active     boolean not null default true,
  created_at    timestamptz not null default now(),
  last_used_at  timestamptz,
  revoked_at    timestamptz
);

create table devices (
  device_imei      text primary key check (device_imei ~ '^[0-9]{15}$'),
  device_name      text not null,
  entity_name      text,
  account_id       bigint,
  provider         text not null default 'Tive',
  first_seen_at    timestamptz not null default now(),
  last_seen_at     timestamptz not null default now(),
  last_reading_at  timestamptz
);
-- Used to resolve an IMEI for payloads that only carry DeviceName.
create index devices_device_name_idx on devices (device_name);

create table shipments (
  shipment_id         text primary key,
  public_shipment_id  text,
  description         text,
  carrier             text,
  ship_from_lat       double precision,
  ship_from_lng       double precision,
  ship_from_address   text,
  ship_to_lat         double precision,
  ship_to_lng         double precision,
  ship_to_address     text,
  first_seen_at       timestamptz not null default now(),
  last_seen_at        timestamptz not null default now()
);

create table ingest_events (
  id              uuid primary key default gen_random_uuid(),
  received_at     timestamptz not null default now(),
  request_id      text not null,
  api_client_id   uuid references api_clients (id),
  provider        text not null default 'Tive',
  payload_sha256  text,                           -- hash of canonical JSON; null if body was not JSON
  raw_payload     jsonb,                          -- the payload exactly as received (parsed)
  raw_body        text,                           -- only for bodies that were not valid JSON
  status          text not null default 'processing'
                  check (status in ('processing', 'accepted', 'partial', 'duplicate', 'rejected')),
  device_imei     text,
  device_name     text,
  account_id      bigint,
  shipment_id     text,
  reading_at      timestamptz,
  issues          jsonb not null default '[]'::jsonb,
  duplicate_of    uuid references ingest_events (id),
  processing_ms   integer
);
create index ingest_events_received_at_idx on ingest_events (received_at desc);
create index ingest_events_payload_hash_idx on ingest_events (payload_sha256);
create index ingest_events_device_idx on ingest_events (device_imei, reading_at desc);
-- Ops view: "what did we reject / partially accept recently?"
create index ingest_events_problem_idx on ingest_events (status, received_at desc)
  where status in ('rejected', 'partial');

create table sensor_readings (
  id                   bigint generated always as identity primary key,
  event_id             uuid not null references ingest_events (id),
  device_imei          text not null references devices (device_imei),
  device_id            text not null,
  provider             text not null,
  device_type          text not null,
  recorded_at          timestamptz not null,
  temperature_c        numeric(7, 2),
  probe_temperature_c  numeric(7, 2),             -- Tive external probe; no PAXAFE field, kept here
  humidity_pct         numeric(4, 1),
  light_lux            numeric(10, 1),
  accel_x              numeric(6, 3),
  accel_y              numeric(6, 3),
  accel_z              numeric(6, 3),
  accel_magnitude      numeric(6, 3),
  box_open             boolean,
  shipment_id          text references shipments (shipment_id),
  quality_flags        text[] not null default '{}',
  px_payload           jsonb not null,
  created_at           timestamptz not null default now(),
  -- One reading per device per instant: makes webhook retries idempotent.
  constraint sensor_readings_device_time_key unique (device_imei, recorded_at, provider)
);
-- (device_imei, recorded_at) lookups are served by the unique index above.
create index sensor_readings_device_id_idx on sensor_readings (device_id, recorded_at desc);
create index sensor_readings_shipment_idx on sensor_readings (shipment_id, recorded_at desc)
  where shipment_id is not null;
create index sensor_readings_event_idx on sensor_readings (event_id);

create table location_readings (
  id                          bigint generated always as identity primary key,
  event_id                    uuid not null references ingest_events (id),
  device_imei                 text not null references devices (device_imei),
  device_id                   text not null,
  provider                    text not null,
  device_type                 text not null,
  recorded_at                 timestamptz not null,
  latitude                    double precision not null check (latitude between -90 and 90),
  longitude                   double precision not null check (longitude between -180 and 180),
  altitude_m                  numeric(9, 2),
  location_accuracy_m         integer,
  location_accuracy_category  text check (location_accuracy_category in ('High', 'Medium', 'Low')),
  location_source             text,
  street                      text,
  locality                    text,
  state                       text,
  country                     text,
  postal_code                 text,
  full_address                text,
  battery_level               smallint check (battery_level between 0 and 100),
  cellular_dbm                numeric(6, 2),
  wifi_access_points          integer,
  shipment_id                 text references shipments (shipment_id),
  quality_flags               text[] not null default '{}',
  px_payload                  jsonb not null,
  created_at                  timestamptz not null default now(),
  constraint location_readings_device_time_key unique (device_imei, recorded_at, provider)
);
create index location_readings_device_id_idx on location_readings (device_id, recorded_at desc);
create index location_readings_shipment_idx on location_readings (shipment_id, recorded_at desc)
  where shipment_id is not null;
create index location_readings_event_idx on location_readings (event_id);

-- Supabase exposes the public schema through its REST API using the anon key.
-- Enable RLS with no policies so none of this is readable that way; the
-- integration service connects as the database owner, which bypasses RLS.
alter table api_clients       enable row level security;
alter table devices           enable row level security;
alter table shipments         enable row level security;
alter table ingest_events     enable row level security;
alter table sensor_readings   enable row level security;
alter table location_readings enable row level security;
