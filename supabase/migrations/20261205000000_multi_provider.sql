-- Multi-provider support, transform versioning, provider-scoped API keys.
--
-- Written as a forward migration (not an edit of 0001) as it would be against
-- a live database: every statement is safe on a populated schema.

-- 1. Device identity is (provider, hardware id). Not every vendor has an IMEI
--    (passive loggers use serial numbers), and two vendors' id spaces may
--    collide, so the IMEI-only check and single-column key go.
alter table sensor_readings   drop constraint sensor_readings_device_imei_fkey;
alter table location_readings drop constraint location_readings_device_imei_fkey;
alter table devices drop constraint devices_device_imei_check;
alter table devices drop constraint devices_pkey;
alter table devices add constraint devices_pkey primary key (provider, device_imei);
alter table devices alter column provider drop default;

alter table sensor_readings
  add constraint sensor_readings_device_fkey
  foreign key (provider, device_imei) references devices (provider, device_imei);
alter table location_readings
  add constraint location_readings_device_fkey
  foreign key (provider, device_imei) references devices (provider, device_imei);

drop index devices_device_name_idx;
create index devices_provider_name_idx on devices (provider, device_name);

-- 2. Transform versioning: every derived row records which mapping produced it,
--    so a mapping fix can be rolled out over history with `npm run reprocess`.
alter table ingest_events     add column transform_version text;
alter table ingest_events     add column reprocessed_at timestamptz;
alter table sensor_readings   add column transform_version text not null default 'tive@1';
alter table location_readings add column transform_version text not null default 'tive@1';
alter table sensor_readings   alter column transform_version drop default;
alter table location_readings alter column transform_version drop default;
update ingest_events set transform_version = 'tive@1' where provider = 'Tive' and raw_payload is not null;

-- Reprocessing walks a provider's events in arrival order.
create index ingest_events_provider_received_idx on ingest_events (provider, received_at);

-- 3. Provider telemetry with no PAXAFE field (battery estimate, signal class, ...).
alter table sensor_readings add column extras jsonb not null default '{}'::jsonb;

-- 4. API keys are scoped to the providers they may post as. A leaked Tive key
--    cannot inject readings attributed to another vendor.
alter table api_clients add column allowed_providers text[] not null default '{Tive}';
alter table api_clients alter column allowed_providers drop default;
