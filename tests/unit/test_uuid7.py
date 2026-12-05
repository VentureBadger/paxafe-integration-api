import time
import uuid

from app.ingest import uuid7


def test_uuid7_is_a_valid_version_7_uuid_ordered_by_time():
    first = uuid7()
    time.sleep(0.002)
    second = uuid7()
    assert (first.version, first.variant) == (7, uuid.RFC_4122)
    assert first < second
    assert abs((first.int >> 80) - time.time_ns() // 1_000_000) < 1000
