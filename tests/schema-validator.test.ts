// SPEC.md §14 Layer 1 — validates the canned scenarios' expected JSON against
// the schema. Pure deterministic, no LLM calls.

import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { validateFinalJson } from "../server/lib/validator.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const scenariosDir = resolve(__dirname, "scenarios");

const files = readdirSync(scenariosDir).filter((f) => f.endsWith(".json"));

let failed = 0;
for (const f of files) {
  const scenario = JSON.parse(readFileSync(resolve(scenariosDir, f), "utf8"));
  const result = validateFinalJson(scenario.expectedFinalJson);
  if (result.valid) {
    console.log(`  ✓ ${scenario.name} — expectedFinalJson is schema-valid`);
  } else {
    failed++;
    console.error(`  ✗ ${scenario.name} — expectedFinalJson FAILED:`);
    for (const e of result.errors) console.error(`      ${e}`);
  }
}

if (failed > 0) {
  console.error(`\n${failed} of ${files.length} scenarios have invalid expectedFinalJson.`);
  process.exit(1);
} else {
  console.log(`\nAll ${files.length} scenario fixtures pass schema validation.`);
}
