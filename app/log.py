import json
import sys
import traceback
from datetime import UTC, datetime
from typing import Any, Literal

Level = Literal["info", "warn", "error"]


def log(level: Level, msg: str, **fields: Any) -> None:
    line = {"level": level, "msg": msg, "time": datetime.now(UTC).isoformat(timespec="milliseconds"), **fields}
    print(json.dumps(line, default=str), file=sys.stderr if level == "error" else sys.stdout, flush=True)


def error_fields(err: BaseException) -> dict[str, Any]:
    return {
        "err": f"{type(err).__name__}: {err}",
        "code": getattr(err, "sqlstate", None),
        "stack": "".join(traceback.format_exception(err)),
    }
