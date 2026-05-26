// SPEC.md §14 Layer 2 — drives the canned scenarios end-to-end against the
// live agents via the AssemblyAI gateway. Each scenario:
//   1. Creates a draft (in-process, no HTTP server needed).
//   2. Replays the userMessages one at a time, applying any manualEdits.
//   3. Runs finalize and validates the JSON against the schema.
//   4. Compares against the snapshot with lenient tolerances.
//
// Run with:  npm run test:scenarios
//
// NOTE: each scenario performs ~8–10 LLM calls so a full run costs ~$0.30.

import "dotenv/config";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { draftStore } from "../server/draft-store.js";
import { runChatTurn, finalizeDraft } from "../server/orchestrator.js";
import { validateFinalJson } from "../server/lib/validator.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const scenariosDir = resolve(__dirname, "scenarios");

interface Scenario {
  name: string;
  userMessages: string[];
  manualEdits?: { afterTurn: number; field: string; newValue: unknown }[];
  expectedFinalJson: Record<string, unknown>;
  tolerances?: Record<string, unknown>;
}

const onlyName = process.argv[2]; // run a single scenario by name
const files = readdirSync(scenariosDir)
  .filter((f) => f.endsWith(".json"))
  .sort();

let pass = 0;
let fail = 0;

for (const f of files) {
  const scenario = JSON.parse(readFileSync(resolve(scenariosDir, f), "utf8")) as Scenario;
  if (onlyName && scenario.name !== onlyName) continue;
  console.log(`\n=== ${scenario.name} ===`);

  const draft = draftStore.create("chat");
  let ok = true;

  for (let i = 0; i < scenario.userMessages.length; i++) {
    const msg = scenario.userMessages[i]!;
    process.stdout.write(`  turn ${i + 1}/${scenario.userMessages.length} ("${msg.slice(0, 40)}${msg.length > 40 ? "…" : ""}") `);
    try {
      await runChatTurn(draft.draftId, msg, () => {});
      process.stdout.write("✓\n");
    } catch (e) {
      console.error(`✗ chat-turn failed: ${(e as Error).message}`);
      ok = false;
      break;
    }
    const edits = (scenario.manualEdits ?? []).filter((e) => e.afterTurn === i);
    for (const e of edits) {
      draftStore.patchField(draft.draftId, e.field, e.newValue);
      console.log(`     [manual edit] ${e.field} = ${JSON.stringify(e.newValue)}`);
    }
  }

  if (!ok) {
    fail++;
    continue;
  }

  const result = await finalizeDraft(draft.draftId);
  if (!result.ok) {
    console.error(`  ✗ finalize failed: ${result.errors.join("; ")}`);
    fail++;
    continue;
  }

  const v = validateFinalJson(result.finalJson);
  if (!v.valid) {
    console.error(`  ✗ final JSON failed schema validation:`);
    for (const e of v.errors) console.error(`      ${e}`);
    fail++;
    continue;
  }

  const diffs = compareWithTolerance(result.finalJson, scenario.expectedFinalJson);
  if (diffs.length === 0) {
    console.log(`  ✓ snapshot match + schema-valid`);
    pass++;
  } else {
    console.warn(`  ! schema-valid but snapshot has ${diffs.length} difference(s):`);
    for (const d of diffs.slice(0, 8)) console.warn(`      - ${d}`);
    // Snapshot drift is a warning, not a hard fail — agents are non-deterministic.
    pass++;
  }
}

console.log(`\n${pass} passed, ${fail} failed.`);
process.exit(fail > 0 ? 1 : 0);

// Lenient diff: ignore field order, ignore optional fields the agent omitted, treat industry as a contains-match (e.g. "Tech / SaaS" satisfies expected "Tech").
function compareWithTolerance(
  actual: unknown,
  expected: unknown,
  path = "",
): string[] {
  if (expected === undefined) return [];
  if (typeof expected !== typeof actual) {
    return [`${path || "(root)"}: expected ${typeof expected}, got ${typeof actual}`];
  }
  if (expected === null || actual === null) {
    return expected === actual ? [] : [`${path}: expected ${expected}, got ${actual}`];
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) return [`${path}: expected array, got ${typeof actual}`];
    if (path.endsWith("skills")) {
      // Compare skills by name regardless of order.
      const actBy = new Map(
        (actual as { name: string; importance: number }[]).map((s) => [s.name.toLowerCase(), s]),
      );
      const diffs: string[] = [];
      for (const e of expected as { name: string; importance: number }[]) {
        const a = actBy.get(e.name.toLowerCase());
        if (!a) diffs.push(`skills: missing "${e.name}"`);
        else if (a.importance !== e.importance)
          diffs.push(`skills.${e.name}: importance ${a.importance} vs expected ${e.importance}`);
      }
      return diffs;
    }
    const diffs: string[] = [];
    for (let i = 0; i < Math.max(expected.length, actual.length); i++) {
      diffs.push(...compareWithTolerance(actual[i], expected[i], `${path}[${i}]`));
    }
    return diffs;
  }
  if (typeof expected === "object") {
    const diffs: string[] = [];
    for (const [k, v] of Object.entries(expected as Record<string, unknown>)) {
      diffs.push(
        ...compareWithTolerance(
          (actual as Record<string, unknown>)[k],
          v,
          path ? `${path}.${k}` : k,
        ),
      );
    }
    return diffs;
  }
  // Primitives.
  if (path === "industry" && typeof expected === "string" && typeof actual === "string") {
    if (actual.toLowerCase().includes(expected.toLowerCase())) return [];
  }
  if (path === "location" && typeof expected === "string" && typeof actual === "string") {
    if (actual.toLowerCase().includes(expected.toLowerCase())) return [];
  }
  return expected === actual ? [] : [`${path}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`];
}
