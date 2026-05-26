// SPEC.md §14 Layer 1 — JSON Schema validation for the final Position output.

import Ajv2020 from "ajv/dist/2020.js";
import type { ErrorObject } from "ajv";
import addFormats from "ajv-formats";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const schemaPath = resolve(__dirname, "..", "schemas", "position-output.schema.json");
const schema = JSON.parse(readFileSync(schemaPath, "utf8"));

const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats(ajv);
const validate = ajv.compile(schema);

export function validateFinalJson(json: unknown): {
  valid: boolean;
  errors: string[];
} {
  const ok = validate(json);
  return {
    valid: !!ok,
    errors: ok
      ? []
      : (validate.errors ?? []).map(
          (e: ErrorObject) => `${e.instancePath || "(root)"} ${e.message}`,
        ),
  };
}
