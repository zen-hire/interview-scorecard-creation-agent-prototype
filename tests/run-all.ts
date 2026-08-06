// Convenience runner.
//
// ORDER IS LOAD-BEARING: everything that costs nothing runs first, and the
// live-gateway scenarios run last. A failure in the free layers short-circuits
// the run before a single token is billed.

import { spawnSync } from "node:child_process";

const cmds: { name: string; args: string[] }[] = [
  { name: "schema validation", args: ["tests/schema-validator.test.ts"] },
  // ZEN-317 — both stubbed, no network, no spend.
  { name: "llm resilience: errors / fallback / cost cap", args: ["tests/llm-resilience.test.ts"] },
  { name: "failure paths: chat SSE + health probe", args: ["tests/failure-paths.test.ts"] },
  // ZEN-322 / ZEN-327 — stubbed gateway, no network, no spend.
  { name: "competency inheritance: seam, guard, no-seed path", args: ["tests/competency-inheritance.test.ts"] },
  // ZEN-322 (restore) — remove-then-restore is undo, not invention. Stubbed too.
  { name: "competency restore: undo vs invention, demo-question constraint", args: ["tests/competency-restore.test.ts"] },
  // ZEN-332 — the speech-processing group is system-supplied. Pure + chokepoint, no network.
  { name: "speech-processing policy: no authoring, no competency spend", args: ["tests/speech-processing.test.ts"] },
  // ZEN-368 — Flow A: the agent asks, the recruiter picks. Stubbed, no network.
  { name: "flow A ask step: entry, anchor, refusal, pick", args: ["tests/flow-a-ask-step.test.ts"] },
  // ZEN-331 — truthful change reporting + panel restore surface. Stubbed, no network.
  { name: "turn report: diff, mismatch guard, panel restore", args: ["tests/turn-report.test.ts"] },
  // ZEN-319 — the demo question is fixed text. Pure + chokepoint, no network.
  { name: "demo question: fixed text, exactly one, measures nothing", args: ["tests/demo-question.test.ts"] },
  // ZEN-321 — total time counts preparation time. Pure arithmetic, no network.
  { name: "time budget: prep-inclusive total, shrink floors, drop order", args: ["tests/time-budget.test.ts"] },
  // ZEN-323 — the ATS-shaped save payload. Pure mapping + ajv, no network.
  { name: "ATS payload: door fields, extensions, schema tripwire", args: ["tests/ats-payload.test.ts"] },
  // ---- everything below here spends real money ----
  { name: "canned scenarios (LLM)", args: ["tests/canned-scenarios.test.ts"] },
];

let failures = 0;
for (const cmd of cmds) {
  console.log(`\n### ${cmd.name}`);
  const r = spawnSync("tsx", cmd.args, { stdio: "inherit", shell: true });
  if (r.status !== 0) failures++;
}
process.exit(failures > 0 ? 1 : 0);
