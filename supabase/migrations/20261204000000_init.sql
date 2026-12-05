create table api_clients (
  id                 uuid primary key default gen_random_uuid(),
  name               text not null,
  key_prefix         text not null,
  key_hash           text not null unique,
  allowed_providers  text[] not null,
  is_active          boolean not null default true,
  created_at         timestamptz not null default now(),
  last_used_at       timestamptz,
  revoked_at         timestamptz
);

create table devices (
  provider         text not null,
  device_imei      text not null,
  device_name      text not null,
  entity_name      text,
  account_id       bigint,
  first_seen_at    timestamptz not null default now(),
  last_seen_at     timestamptz not null default now(),
  last_reading_at  timestamptz,
  primary key (provider, device_imei)
);
create index devices_provider_name_idx on devices (provider, device_name);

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
  id                 uuid primary key default gen_random_uuid(),
  received_at        timestamptz not null default now(),
  request_id         text not null,
  api_client_id      uuid references api_clients (id),
  provider           text not null,
  payload_sha256     text,
  raw_payload        jsonb,
  raw_body           text,
  status             text not null check (status in ('accepted', 'partial', 'duplicate', 'conflict', 'rejected')),
  transform_version  text,
  reprocessed_at     timestamptz,
  device_imei        text,
  device_name        text,
  account_id         bigint,
  shipment_id        text,
  reading_at         timestamptz,
  issues             jsonb not null default '[]'::jsonb,
  duplicate_of       uuid references ingest_events (id),
  processing_ms      integer
);
create index ingest_events_received_idx on ingest_events (received_at desc, id desc);
create index ingest_events_provider_received_idx on ingest_events (provider, received_at, id);
create index ingest_events_device_idx on ingest_events (device_imei, received_at desc);
create index ingest_events_replay_idx on ingest_events (provider, payload_sha256)
  where status in ('accepted', 'partial');
create index ingest_events_problem_idx on ingest_events (status, received_at desc)
  where status in ('rejected', 'partial', 'conflict');

-- Foreign keys are deferred so one transaction can write readings before the event, device and
-- shipment rows, and take those row locks last.
create table sensor_readings (
  device_imei          text not null,
  recorded_at          timestamptz not null,
  provider             text not null,
  event_id             uuid not null references ingest_events (id) deferrable initially deferred,
  device_id            text not null,
  device_type          text not null,
  temperature_c        numeric(7, 2),
  probe_temperature_c  numeric(7, 2),
  humidity_pct         numeric(4, 1),
  light_lux            numeric(10, 1),
  accel_x              numeric(6, 3),
  accel_y              numeric(6, 3),
  accel_z              numeric(6, 3),
  accel_magnitude      numeric(6, 3),
  box_open             boolean,
  shipment_id          text references shipments (shipment_id) deferrable initially deferred,
  quality_flags        text[] not null default '{}',
  extras               jsonb not null default '{}'::jsonb,
  transform_version    text not null,
  px_payload           jsonb not null,
  created_at           timestamptz not null default now(),
  primary key (device_imei, recorded_at, provider),
  foreign key (provider, device_imei) references devices (provider, device_imei) deferrable initially deferred
);
create index sensor_readings_device_id_idx on sensor_readings (device_id, recorded_at desc);
create index sensor_readings_shipment_idx on sensor_readings (shipment_id, recorded_at desc) where shipment_id is not null;
create index sensor_readings_event_idx on sensor_readings (event_id);

create table location_readings (
  device_imei                 text not null,
  recorded_at                 timestamptz not null,
  provider                    text not null,
  event_id                    uuid not null references ingest_events (id) deferrable initially deferred,
  device_id                   text not null,
  device_type                 text not null,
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
  shipment_id                 text references shipments (shipment_id) deferrable initially deferred,
  quality_flags               text[] not null default '{}',
  transform_version           text not null,
  px_payload                  jsonb not null,
  created_at                  timestamptz not null default now(),
  primary key (device_imei, recorded_at, provider),
  foreign key (provider, device_imei) references devices (provider, device_imei) deferrable initially deferred
);
create index location_readings_device_id_idx on location_readings (device_id, recorded_at desc);
create index location_readings_shipment_idx on location_readings (shipment_id, recorded_at desc) where shipment_id is not null;
create index location_readings_event_idx on location_readings (event_id);

-- Supabase serves the public schema over its REST API with the anon key. RLS with no policies
-- closes that path; the service connects as the table owner, which bypasses RLS.
alter table api_clients       enable row level security;
alter table devices           enable row level security;
alter table shipments         enable row level security;
alter table ingest_events     enable row level security;
alter table sensor_readings   enable row level security;
alter table location_readings enable row level security;
