drop index ingest_events_problem_idx;
create index ingest_events_status_idx on ingest_events (status, received_at desc, id desc) where status <> 'accepted';
