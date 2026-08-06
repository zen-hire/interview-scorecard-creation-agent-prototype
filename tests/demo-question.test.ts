// ZEN-319 unit + integration tests — the demo question is fixed text.
//
// NO NETWORK, NO API SPEND — pure functions + the draft-store chokepoint.
// Style follows the sibling suites.
//
// What is under test:
//   AC1 — the demo question is the fixed ATS text, never AI-generated: an
//         AI-authored one is replaced at the chokepoint.
//   AC3 — exactly one demo question exists, always, regardless of the AI's
//         output (none emitted → inserted; several → collapsed to the one).
//   + it measures NOTHING (the 2026-08-06 decision), and generation is
//     byte-identical across runs because it is a constant.

import { draftStore } from "../server/draft-store.js";
import {
  DEMO_QUESTION_TEXT,
  buildDemoQuestion,
  enforceDemoQuestion,
} from "../server/lib/demo-question.js";
import { CompetencyItem, QuestionItem } from "../server/types.js";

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
  text: string,
  measured: string[] = [],
): QuestionItem {
  return {
    text,
    category: group === "default" ? "scenario" : "general",
    timeLimit: group === "default" ? 120 : 60,
    preparationTime: group === "default" ? 90 : 10,
    importance: 5,
    group,
    isSpeechProcessing: false,
    competenciesMeasured: measured,
    rubrics: measured.map((n) => ({ competencyName: n, context: null })),
  };
}

const COMPETENCIES: CompetencyItem[] = [
  {
    id: "md_cf",
    name: "Customer Focus",
    category: "Job Related Skills - Soft",
    classification: "soft",
    source: "match",
    importance: 4,
    willBeScoredByAi: true,
  },
];

// ===========================================================================
// 1. The pure enforcement
// ===========================================================================

section("AC1/AC3 — enforceDemoQuestion (pure)");

{
  // The model authored its own warm-up (the live 2026-08-05 finding).
  const authored = enforceDemoQuestion([
    q("demo", "Tell us about a backend project you're proud of…", ["Customer Focus"]),
    q("default", "A customer is angry…", ["Customer Focus"]),
  ]);
  eq("the AI-authored demo is replaced", authored.replaced.length, 1);
  eq("…by the fixed ATS text", authored.questions?.[0]?.text, DEMO_QUESTION_TEXT);
  eq("…which measures NOTHING", authored.questions?.[0]?.competenciesMeasured.length, 0);
  eq("exactly one demo question", authored.questions?.filter((x) => x.group === "demo").length, 1);

  // The model emitted no demo at all (the new prompt behaviour).
  const missing = enforceDemoQuestion([q("default", "Scenario…", ["Customer Focus"])]);
  eq("a missing demo question is inserted", missing.inserted, true);
  eq("…first in the array", missing.questions?.[0]?.text, DEMO_QUESTION_TEXT);
  eq("…and the default question survives", missing.questions?.length, 2);

  // Several demo questions collapse to the one.
  const several = enforceDemoQuestion([
    q("demo", "Warm-up A"),
    q("demo", DEMO_QUESTION_TEXT),
    q("demo", "Warm-up B"),
    q("default", "Scenario…"),
  ]);
  eq("several demos collapse to exactly one", several.questions?.filter((x) => x.group === "demo").length, 1);
  eq("…the canonical one", several.questions?.[0]?.text, DEMO_QUESTION_TEXT);
  eq("…and both impostors are reported", several.replaced.length, 2);

  // A canonical demo that somehow carries competencies is re-pinned to none.
  const mapped = enforceDemoQuestion([
    q("demo", DEMO_QUESTION_TEXT, ["Customer Focus"]),
    q("default", "Scenario…"),
  ]);
  eq("a mapped canonical demo is stripped back to measuring nothing", mapped.questions?.[0]?.competenciesMeasured.length, 0);
  eq("…and that counts as a change", mapped.changed, true);

  // Pre-generation states stay untouched.
  eq("an empty questions array is a no-op", enforceDemoQuestion([]).changed, false);
  eq("undefined questions pass through", enforceDemoQuestion(undefined).questions, undefined);

  // Idempotence + determinism (the "byte-identical across runs" AC).
  const once = enforceDemoQuestion([q("default", "Scenario…")]);
  const twice = enforceDemoQuestion(once.questions);
  eq("a second pass changes nothing", twice.changed, false);
  eq(
    "two independent builds are byte-identical",
    JSON.stringify(buildDemoQuestion()),
    JSON.stringify(buildDemoQuestion()),
  );
}

// ===========================================================================
// 2. The chokepoint applies it to model writes
// ===========================================================================

section("AC1/AC3 — the chokepoint: a model write can't ship its own warm-up");

{
  const draft = draftStore.create("chat", {
    extractedFields: { role: "Customer Service Rep", competencies: COMPETENCIES },
  });
  draftStore.setExtractedFields(draft.draftId, {
    competencies: COMPETENCIES,
    questions: [
      q("demo", "What got you interested in this role?", ["Customer Focus"]),
      q("default", "A customer is angry…", ["Customer Focus"]),
    ],
  });
  const after = draftStore.get(draft.draftId)!;
  const qs = after.extractedFields.questions ?? [];
  eq("the stored demo question is the fixed text", qs[0]?.text, DEMO_QUESTION_TEXT);
  eq("exactly one demo question", qs.filter((x) => x.group === "demo").length, 1);
  eq("it measures nothing", qs[0]?.competenciesMeasured.length, 0);
  eq("the default question is untouched", qs[1]?.competenciesMeasured[0], "Customer Focus");
}

// ---------- summary ----------

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
