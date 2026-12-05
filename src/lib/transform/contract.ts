import Ajv, { type ErrorObject, type ValidateFunction } from "ajv";
import addFormats from "ajv-formats";
import pxLocationSchema from "@/contracts/px-location-schema.json";
import pxSensorSchema from "@/contracts/px-sensor-schema.json";
import tiveSchema from "@/contracts/tive-incoming-schema.json";

/**
 * Runtime contract guard: every record we emit is checked against the PAXAFE
 * schemas exactly as they were supplied. If the transform ever produces an
 * off-contract record (a bug on our side) it is dropped and reported, never
 * persisted. The same validators back the test suite.
 */
const ajv = new Ajv({ allErrors: true, strict: false });
addFormats(ajv);
ajv.addFormat("int64", { type: "number", validate: (n: number) => Number.isSafeInteger(n) });

const validators = {
  sensor: ajv.compile(pxSensorSchema),
  location: ajv.compile(pxLocationSchema),
  tive: ajv.compile(tiveSchema),
} satisfies Record<string, ValidateFunction>;

export type ContractName = keyof typeof validators;

export interface ContractResult {
  valid: boolean;
  errors: string[];
}

function describe(errors: ErrorObject[] | null | undefined): string[] {
  return (errors ?? []).map((e) => `${e.instancePath || "$"} ${e.message ?? "is invalid"}`);
}

export function validateContract(name: ContractName, value: unknown): ContractResult {
  const validate = validators[name];
  const valid = validate(value) as boolean;
  return { valid, errors: valid ? [] : describe(validate.errors) };
}
