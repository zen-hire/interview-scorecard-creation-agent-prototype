// Convenience runner: schema layer first (no API cost), then scenarios.

import { spawnSync } from "node:child_process";

const cmds: { name: string; args: string[] }[] = [
  { name: "schema validation", args: ["tests/schema-validator.test.ts"] },
  { name: "canned scenarios (LLM)", args: ["tests/canned-scenarios.test.ts"] },
];

let failures = 0;
for (const cmd of cmds) {
  console.log(`\n### ${cmd.name}`);
  const r = spawnSync("tsx", cmd.args, { stdio: "inherit", shell: true });
  if (r.status !== 0) failures++;
}
process.exit(failures > 0 ? 1 : 0);
