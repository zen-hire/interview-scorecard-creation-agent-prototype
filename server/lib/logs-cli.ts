// Pretty-print or list session logs.
//
// Usage:
//   npx tsx server/lib/logs-cli.ts                  — list drafts
//   npx tsx server/lib/logs-cli.ts <draftId>        — pretty-print one session
//   npx tsx server/lib/logs-cli.ts <draftId> --raw  — raw JSONL

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { LOG_DIR, listSessions } from "./session-log.js";

const arg = process.argv[2];
const raw = process.argv.includes("--raw");

if (!arg) {
  const ids = await listSessions();
  if (ids.length === 0) {
    console.log("No sessions logged yet.");
  } else {
    console.log(`${ids.length} session(s) in ${LOG_DIR}\n`);
    for (const id of ids) console.log(`  ${id}`);
  }
  process.exit(0);
}

const path = resolve(LOG_DIR, `${arg}.jsonl`);
const text = await readFile(path, "utf8");
const lines = text.trim().split("\n").filter(Boolean);

if (raw) {
  for (const line of lines) console.log(line);
  process.exit(0);
}

console.log(`=== session ${arg} (${lines.length} events) ===\n`);
for (const line of lines) {
  const e = JSON.parse(line);
  const ts = e.ts.split("T")[1].split(".")[0];
  switch (e.type) {
    case "draft-created":
      console.log(`[${ts}] DRAFT CREATED  mode=${e.mode}`);
      break;
    case "user-message":
      console.log(`[${ts}] USER (turn ${e.turnIdx}): ${trunc(e.content, 200)}`);
      break;
    case "state-recap":
      console.log(`[${ts}] STATE RECAP (turn ${e.turnIdx}):`);
      console.log(indent(e.stateRecap, "  "));
      break;
    case "agent1-response":
      console.log(
        `[${ts}] AGENT1 ${e.model} (turn ${e.turnIdx})  ${e.latencyMs}ms  chunks=${e.chunks}  textDeltas=${e.textDeltaCount}${e.fallbackUsed ? "  ⚠ FALLBACK" : ""}`,
      );
      console.log(`  text:   ${trunc(e.text, 200)}`);
      console.log(`  meta:   ${JSON.stringify(e.meta)}`);
      if (e.rawToolCallArgs) console.log(`  toolArgs raw: ${trunc(e.rawToolCallArgs, 200)}`);
      break;
    case "agent3-response":
      if (e.skipped) {
        console.log(`[${ts}] AGENT3 SKIPPED (turn ${e.turnIdx})  reason=${e.reason ?? "?"}`);
        break;
      }
      console.log(
        `[${ts}] AGENT3 ${e.model} (turn ${e.turnIdx})  ${e.latencyMs}ms  ${e.parseOk ? "ok" : "PARSE FAIL"}  completion=${e.completionPercentage}%  changed=${(e.changedFields || []).join(",")}`,
      );
      console.log(`  fields: ${trunc(JSON.stringify(e.extractedFields), 220)}`);
      break;
    case "extracted-fields-after-turn":
      console.log(
        `[${ts}] SERVER  turn ${e.turnIdx} done  completion=${e.serverCompletionPercentage}%${e.isComplete ? "  ✓ all required filled" : ""}`,
      );
      break;
    case "manual-edit":
      console.log(
        `[${ts}] MANUAL EDIT  ${e.field}: ${JSON.stringify(e.prevValue)} → ${JSON.stringify(e.newValue)}  (completion=${e.completionPercentage}%)`,
      );
      break;
    case "finalize-request":
      console.log(`[${ts}] FINALIZE REQUEST  after ${e.chatTurnCount} user turns`);
      break;
    case "finalize-response":
      console.log(
        `[${ts}] FINALIZE RESPONSE  ok=${e.ok}  attempts=${(e.attempts || []).length}  totalMs=${(e.attempts || []).reduce((s: number, a: { latencyMs: number }) => s + a.latencyMs, 0)}`,
      );
      if (e.ok) console.log(`  json: ${trunc(JSON.stringify(e.json), 300)}`);
      else console.log(`  errors: ${(e.errors || []).join("; ")}`);
      for (const [i, att] of (e.attempts || []).entries()) {
        console.log(`  attempt ${i + 1}: ${att.parseOk ? "parsed" : "PARSE FAIL"}  ${att.latencyMs}ms  validationErrors=${att.validationErrors.length}`);
      }
      break;
    case "error":
      console.log(`[${ts}] ERROR  stage=${e.stage}  detail=${trunc(e.detail, 220)}`);
      break;
    default:
      console.log(`[${ts}] ${e.type}: ${JSON.stringify(e).slice(0, 200)}`);
  }
}

function trunc(s: string, n: number) {
  if (s == null) return "";
  const str = typeof s === "string" ? s : String(s);
  return str.length > n ? str.slice(0, n) + "…" : str;
}
function indent(s: string, pad: string) {
  return s
    .split("\n")
    .map((l) => pad + l)
    .join("\n");
}
