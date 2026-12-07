drop index ingest_events_replay_idx;
alter table ingest_events drop column payload_sha256;
alter table ingest_events drop column duplicate_of;
alter table api_clients drop column is_active;
alter table location_readings drop column street;
alter table location_readings drop column locality;
alter table location_readings drop column state;
alter table location_readings drop column country;
alter table location_readings drop column postal_code;
