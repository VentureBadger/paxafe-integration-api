import json
from pathlib import Path
from typing import Any, Literal

import fastjsonschema

from .numbers import is_safe_integer

CONTRACTS = Path(__file__).parent.parent / "contracts"
FORMATS = {"int64": lambda n: not isinstance(n, int | float) or is_safe_integer(n)}

VALIDATORS = {
    kind: fastjsonschema.compile(json.loads((CONTRACTS / f"px-{kind}-schema.json").read_text()), formats=FORMATS)
    for kind in ("sensor", "location")
}


def contract_errors(kind: Literal["sensor", "location"], record: Any) -> list[str]:
    try:
        VALIDATORS[kind](record)
    except fastjsonschema.JsonSchemaValueException as err:
        return [err.message]
    return []
