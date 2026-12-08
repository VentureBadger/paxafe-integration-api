import json
from pathlib import Path
from typing import Any, Literal

import fastjsonschema

from .numbers import is_safe_integer

CONTRACTS = Path(__file__).parent.parent / "contracts"
FORMATS = {"int64": lambda n: not isinstance(n, int | float) or is_safe_integer(n)}


def load_validator(kind: str) -> Any:
    path = CONTRACTS / f"px-{kind}-schema.json"
    schema = json.loads(path.read_text())
    return fastjsonschema.compile(schema, formats=FORMATS)


VALIDATORS = {"sensor": load_validator("sensor"), "location": load_validator("location")}


def contract_errors(kind: Literal["sensor", "location"], record: Any) -> list[str]:
    try:
        VALIDATORS[kind](record)
    except fastjsonschema.JsonSchemaValueException as err:
        return [err.message]
    return []
