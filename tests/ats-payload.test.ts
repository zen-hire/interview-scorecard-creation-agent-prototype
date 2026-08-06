// ZEN-323 unit tests — the ATS-shaped save payload.
//
// NO NETWORK, NO API SPEND — pure mapping + schema validation (ajv).
// Style follows the sibling suites.
//
// What is under test:
//   AC1 — every field with a slot on the (fixed-up) door maps by name and
//         type: position, competencies (definition / is_custom / scored_by),
//         questions (plain text, 1-based order, timings, importance,
//         truthful isInDemo).
//   AC2 — everything without a slot lands in zenhire_extensions, never
//         dropped: the rubric guidance above all.
//   AC5 — the payload validates against the checked-in JSON schema, so
//         drift trips this suite instead of integration day.
//   AC4 — plain text goes through the door; the prototype's own Lexical
//         envelope rides ONLY in the extensions.
//   + job_description is ABSENT (the fixed-up door makes it optional —
//     product owner, 2026-08-06).

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import Ajv from "ajv";
import { toAtsSaveScorecardPayload } from "../server/lib/ats-payload.js";
import { DEMO_QUESTION_TEXT, buildDemoQuestion } from "../server/lib/demo-question.js";
import { ScorecardOutput } from "../server/types.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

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

// ---------- fixture: a finalized scorecard in the internal shape ----------

const SCORECARD: ScorecardOutput = {
  name: "Sales Rep Screen",
  role: "Sales Development Rep",
  interviewType: "1-way-audio",
  audioOnly: true,
  totalTimeLimit: 600,
  connectToAi: true,
  antifraudSettings: { detectAiAnswers: { enabled: true } },
  percentiles: { low: 40, medium: 80, top: 100 },
  competencies: [
    {
      id: "md_abc",
      name: "Sales",
      description: "Closing deals and handling objections.",
      category: "Job Related Skills - Hard",
      classification: "hard",
      source: "match",
      importance: 4,
      willBeScoredByAi: true,
    },
    {
      name: "Grit",
      category: "Personality Traits & Culture Fit",
      classification: "exclude",
      source: "create",
      importance: 2,
      willBeScoredByAi: false,
    },
  ],
  questions: [
    { ...buildDemoQuestion(), textLexical: "{\"root\":{}}" } as never,
    {
      text: "A prospect goes silent after the demo…\n\nWalk us through your next two weeks.",
      category: "scenario",
      timeLimit: 120,
      preparationTime: 90,
      importance: 5,
      group: "default",
      isSpeechProcessing: false,
      competenciesMeasured: ["Sales", "Grit"],
      rubrics: [
        { competencyName: "Sales", context: "Look for a structured re-engagement plan." },
        { competencyName: "Grit", context: null },
      ],
    },
  ],
};

const payload = toAtsSaveScorecardPayload(SCORECARD, { draftId: null });

// ===========================================================================
// 1. AC1 — the door-side fields
// ===========================================================================

section("AC1 — fields with a slot map by name");

{
  eq("role → position", payload.position, "Sales Development Rep");
  check("job_description is ABSENT (optional on the fixed-up door)", !("job_description" in payload));

  const sales = payload.competencies[0]!;
  eq("description → definition", sales.definition, "Closing deals and handling objections.");
  eq("source match → is_custom false", sales.is_custom, false);
  eq("willBeScoredByAi → scored_by 'AI'", sales.scored_by, "AI");
  const grit = payload.competencies[1]!;
  eq("source create → is_custom true", grit.is_custom, true);
  eq("not AI-scored → scored_by 'human'", grit.scored_by, "human");
  eq("a description-less competency gets an empty definition, never undefined", grit.definition, "");
  check("no competency is marked speech-processing", payload.competencies.every((c) => !c.isSpeechProcessing));

  eq("questions are 1-based ordered", payload.questions[0]?.order, 1);
  eq("…sequentially", payload.questions[1]?.order, 2);
  eq("the demo question carries a truthful isInDemo", payload.questions[0]?.isInDemo, true);
  eq("…and the default one does not", payload.questions[1]?.isInDemo, false);
  eq("question importance is carried, not flattened", payload.questions[1]?.importance, 5);
  eq("timings are carried", payload.questions[1]?.preparationTime, 90);
}

// ===========================================================================
// 2. AC4 — plain text through the door, Lexical only in extensions
// ===========================================================================

section("AC4 — the door gets PLAIN text");

{
  eq("the demo question's text is the plain fixed text", payload.questions[0]?.text, DEMO_QUESTION_TEXT);
  check(
    "multi-paragraph text stays plain (the door wraps it itself)",
    payload.questions[1]!.text.includes("\n\n") && !payload.questions[1]!.text.includes('"root"'),
  );
  check(
    "the prototype's own envelope rides only in the extensions",
    payload.zenhire_extensions.textLexical["1"] === '{"root":{}}' &&
      !("textLexical" in payload.questions[0]!),
  );
}

// ===========================================================================
// 3. AC2 — nothing silently dropped
// ===========================================================================

section("AC2 — the extension area carries what has no slot");

{
  const ext = payload.zenhire_extensions;
  eq("the scorecard name (the door would overwrite it)", ext.name, "Sales Rep Screen");
  eq("the interview type", ext.interviewType, "1-way-audio");
  eq("the prep-inclusive budget", ext.totalTimeLimitSeconds, 600);
  eq("the actual duration under the same definition", ext.actualDurationSeconds, 70 + 210);
  eq("competency importance per name", ext.competencyImportance["Sales"], 4);
  eq(
    "THE RUBRIC GUIDANCE — the most valuable output survives",
    ext.questionRubrics["2"]?.["Sales"],
    "Look for a structured re-engagement plan.",
  );
  check("a null rubric context is not carried as noise", !("Grit" in (ext.questionRubrics["2"] ?? {})));
  eq("question categories by order", ext.questionCategories["2"], "scenario");
}

// ===========================================================================
// 4. AC5 — schema conformance
// ===========================================================================

section("AC5 — the payload validates against the checked-in schema");

{
  const schema = JSON.parse(
    readFileSync(resolve(__dirname, "..", "server", "schemas", "ats-save-payload.schema.json"), "utf8"),
  );
  const ajv = new Ajv({ allErrors: true, strict: false });
  const validate = ajv.compile(schema);
  const valid = validate(payload);
  check(
    "schema-valid",
    valid === true,
    JSON.stringify(validate.errors ?? []).slice(0, 400),
  );

  // The schema is a tripwire: a question without order must FAIL.
  const broken = JSON.parse(JSON.stringify(payload));
  delete broken.questions[0].order;
  check("…and it really trips: a question without order fails", validate(broken) !== true);
}

// ---------- summary ----------

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
