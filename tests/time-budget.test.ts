// ZEN-321 unit tests — the total-time definition and the shrink-don't-drop
// enforcer under it.
//
// NO NETWORK, NO API SPEND — pure arithmetic. Style follows the sibling suites.
//
// What is under test:
//   AC1 — total = Σ (timeLimit + preparationTime), demo and speech included.
//   AC2/AC5 — the enforcer operates on that definition: over budget → shrinks
//         toward the floors; at floors → drops (speech first, never demo,
//         keeps at least one default).
//   AC6 — the clamp reports what it did (the diag the timebudget.clamped
//         event carries — asserted via the enforcer's return, the event
//         wiring itself is ZEN-317's and already tested).

import {
  enforceTimeBudget,
  totalDurationSeconds,
} from "../server/lib/time-budget.js";
import { buildDemoQuestion } from "../server/lib/demo-question.js";
import { QuestionItem } from "../server/types.js";

let passed = 0;
let failed = 0;

function check(label: string, condition: boolean, detail?: string): void {
  if (condition) {
    passed++;
    console.log(`  ✓ ${label}`);
  } else {
    failed++;
    console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`);
  }
}

function eq<T>(label: string, actual: T, expected: T): void {
  check(label, Object.is(actual, expected), `expected ${String(expected)}, got ${String(actual)}`);
}

function section(name: string): void {
  console.log(`\n${name}`);
}

function q(
  group: QuestionItem["group"],
  timeLimit: number,
  preparationTime: number,
): QuestionItem {
  return {
    text: `${group} question`,
    category: group === "default" ? "scenario" : "general",
    timeLimit,
    preparationTime,
    importance: 5,
    group,
    isSpeechProcessing: group === "speechProcessing",
    competenciesMeasured: [],
    rubrics: [],
  };
}

// ===========================================================================
// 1. AC1 — the definition
// ===========================================================================

section("AC1 — totalDurationSeconds counts answer + preparation time");

{
  eq("demo only (the fixed 60+10)", totalDurationSeconds([buildDemoQuestion()]), 70);
  eq(
    "demo + two defaults",
    totalDurationSeconds([buildDemoQuestion(), q("default", 120, 90), q("default", 120, 90)]),
    70 + 210 + 210,
  );
  const withSpeech = [
    buildDemoQuestion(),
    q("default", 120, 90),
    q("speechProcessing", 60, 10),
    q("speechProcessing", 60, 10),
  ];
  const withoutSpeech = withSpeech.filter((x) => x.group !== "speechProcessing");
  eq(
    "with vs without the speech block differs by exactly its contribution",
    totalDurationSeconds(withSpeech) - totalDurationSeconds(withoutSpeech),
    140,
  );
  eq("missing timings count as zero, never NaN", totalDurationSeconds([{ ...q("default", 120, 90), timeLimit: undefined as unknown as number }]), 90);
}

// ===========================================================================
// 2. AC2/AC5 — the enforcer under the definition
// ===========================================================================

section("AC2/AC5 — shrink toward floors, then drop (speech first, never demo)");

{
  // Over budget with shrink headroom: 70 + 210 + 210 = 490 vs 400.
  const res = enforceTimeBudget({
    totalTimeLimit: 400,
    questions: [buildDemoQuestion(), q("default", 120, 90), q("default", 120, 90)],
  });
  check("the clamp fired", res.diag.enforced);
  check(
    "the final sum fits the budget under the prep-inclusive definition",
    totalDurationSeconds(res.fields.questions ?? []) <= 400,
    String(totalDurationSeconds(res.fields.questions ?? [])),
  );
  eq("nothing was dropped — shrinking sufficed", res.diag.droppedCount, 0);
  check(
    "no question went below its floor",
    (res.fields.questions ?? []).every((x) =>
      x.group === "demo"
        ? x.timeLimit >= 30 && x.preparationTime >= 5
        : x.timeLimit >= 60 && x.preparationTime >= 30,
    ),
  );
}

{
  // Impossibly tight: everything at floor still over → drop, speech first,
  // demo never, keep one default.
  const res = enforceTimeBudget({
    totalTimeLimit: 150,
    questions: [
      buildDemoQuestion(),
      q("default", 60, 30),
      q("default", 60, 30),
      q("speechProcessing", 30, 5),
    ],
  });
  const groups = (res.fields.questions ?? []).map((x) => x.group);
  check("the speech question was dropped first", !groups.includes("speechProcessing"));
  check("the demo question is never dropped", groups.includes("demo"));
  check("at least one default survives", groups.filter((g) => g === "default").length >= 1);
  check(
    "the drops are reported for the log",
    res.diag.droppedCount >= 1 && res.diag.droppedSummary.length === res.diag.droppedCount,
  );
}

{
  // Under budget: untouched, and says so.
  const fields = {
    totalTimeLimit: 600,
    questions: [buildDemoQuestion(), q("default", 120, 90)],
  };
  const res = enforceTimeBudget(fields);
  eq("under budget → no enforcement", res.diag.enforced, false);
  eq("…and the fields object is passed through", res.fields, fields);
}

// ---------- summary ----------

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
