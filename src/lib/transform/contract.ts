import Ajv from "ajv";
import addFormats from "ajv-formats";
import pxLocationSchema from "@/contracts/px-location-schema.json";
import pxSensorSchema from "@/contracts/px-sensor-schema.json";

const ajv = new Ajv({ allErrors: true, strict: false });
addFormats(ajv);
ajv.addFormat("int64", { type: "number", validate: (n: number) => Number.isSafeInteger(n) });

const validators = { sensor: ajv.compile(pxSensorSchema), location: ajv.compile(pxLocationSchema) };

export function contractErrors(kind: keyof typeof validators, record: unknown): string[] {
  const validate = validators[kind];
  if (validate(record)) return [];
  return (validate.errors ?? []).map((e) => `${e.instancePath || "$"} ${e.message ?? "is invalid"}`);
}
