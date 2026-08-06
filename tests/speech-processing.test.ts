// ZEN-332 unit + integration tests — the speech-processing group is
// system-supplied.
//
// NO NETWORK, NO API SPEND. Everything under test is deterministic — the
// policy function, the draft-store chokepoint, the completion gate, and the
// prompt builders. Runs in the free layer of `tests/run-all.ts`.
//
// Style follows the sibling suites — plain tsx script, ✓/✗ lines, non-zero
// exit on failure. No test framework.
//
// What is under test:
//   AC1 — an AI-authored speech-processing question never reaches a draft:
//         the chokepoint removes it however it was emitted.
//   AC2 — no position competency stays assigned to a speech-processing
//         question; each strip is logged as `speech.competency.rejected`.
//   AC3 — the position's competencies all land on non-speech questions
//         (the seeded → generation round-trip).
//   AC6 — the completion gate no longer requires an authored speech question.
//   AC7 — flipping SPEECH_PROCESSING_AUTHORABLE re-enables authoring and
//         measuring without touching any call site.

import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { draftStore } from "../server/draft-store.js";
import { computeCompletion } from "../server/lib/completion.js";
import {
  ATS_SPEECH_PROCESSING_QUESTIONS,
  SPEECH_BLOCK_SECONDS,
  SPEECH_PROCESSING_AUTHORABLE,
  enforceSpeechAuthoringPolicy,
  isSpeechProcessingQuestion,
  requiredQuestionGroups,
} from "../server/lib/speech-processing.js";
import { buildPanelSystemPrompt } from "../server/prompts/panel-extractor.prompt.js";
import { buildChatSystemPrompt } from "../server/prompts/chat.prompt.js";
import { buildFinalExtractorSystemPrompt } from "../server/prompts/final-extractor.prompt.js";
import { LOG_DIR } from "../server/lib/session-log.js";
import { CompetencyItem, QuestionItem } from "../server/types.js";

// ---------- tiny assertion harness (same as the sibling suites) ----------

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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function readEvents(logId: string): Record<string, unknown>[] {
  const path = resolve(LOG_DIR, `${logId}.jsonl`);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

// ---------- fixtures ----------

/** A position with 5 competencies, per the ticket's integration-test setup. */
const SEEDED_COMPETENCIES: CompetencyItem[] = [
  "Customer Focus",
  "Communication",
  "Problem Solving",
  "Adaptability",
  "Sales",
].map((name, i) => ({
  id: `md_${i}`,
  name,
  category: "Job Related Skills - Soft",
  classification: "soft",
  source: "match",
  importance: 3,
  willBeScoredByAi: true,
}));

function q(
  group: QuestionItem["group"],
  text: string,
  measured: string[],
): QuestionItem {
  return {
    text,
    category: group === "default" ? "scenario" : "general",
    timeLimit: group === "default" ? 120 : 60,
    preparationTime: group === "default" ? 90 : 10,
    importance: 5,
    group,
    isSpeechProcessing: group === "speechProcessing",
    competenciesMeasured: measured,
    rubrics: measured.map((n) => ({ competencyName: n, context: null })),
  };
}

// ===========================================================================
// 1. The policy function (pure)
// ===========================================================================

section("AC1/AC7 — enforceSpeechAuthoringPolicy (pure function)");

{
  const questions = [
    q("demo", "Tell us about yourself.", ["Communication"]),
    q("default", "Walk us through a hard support case.", ["Customer Focus", "Problem Solving"]),
    q("speechProcessing", "What does good teamwork mean for you?", ["Adaptability"]),
  ];

  const off = enforceSpeechAuthoringPolicy(questions, false);
  eq("authoring OFF — the speech question is removed", off.questions?.length, 2);
  check(
    "authoring OFF — no surviving question is speech-processing",
    (off.questions ?? []).every((x) => !isSpeechProcessingQuestion(x)),
  );
  eq("the removal is reported", off.removed.length, 1);
  eq("…with the competency it was holding", off.removed[0]?.competenciesMeasured[0], "Adaptability");

  const on = enforceSpeechAuthoringPolicy(questions, true);
  eq("AC7 — authoring ON is a no-op: all questions survive", on.questions?.length, 3);
  eq("AC7 — authoring ON reports nothing removed", on.removed.length, 0);

  // A question marked only by the flag (group says default, flag says speech)
  // is still caught — the ATS keys on isSpeechProcessing, so we must too.
  const sneaky = enforceSpeechAuthoringPolicy(
    [{ ...q("default", "Sneaky.", []), isSpeechProcessing: true }],
    false,
  );
  eq("isSpeechProcessing:true alone is enough to be removed", sneaky.questions?.length, 0);

  const empty = enforceSpeechAuthoringPolicy(undefined, false);
  eq("undefined questions pass through untouched", empty.questions, undefined);
}

// ===========================================================================
// 2. AC1/AC2 — the draft-store chokepoint removes and logs
// ===========================================================================

section("AC1/AC2 — the chokepoint: a model write can't land a speech question");

const choke = draftStore.create("chat", {
  extractedFields: { role: "Customer Service Rep", competencies: SEEDED_COMPETENCIES },
});

{
  // Simulate exactly what the auto-fire generation pass persists: the model
  // emitted a full scorecard INCLUDING two speech questions carrying position
  // competencies (the 2026-08-06 live-QA failure).
  draftStore.setExtractedFields(choke.draftId, {
    competencies: SEEDED_COMPETENCIES,
    questions: [
      q("demo", "Tell us about yourself.", ["Communication"]),
      q("default", "A customer is angry about a delayed order…", [
        "Customer Focus",
        "Problem Solving",
        "Sales",
      ]),
      q("default", "Your team disagrees about a refund policy…", [
        "Adaptability",
        "Communication",
      ]),
      q("speechProcessing", "What are your biggest strengths?", ["Sales", "Adaptability"]),
      q("speechProcessing", "What does good teamwork mean for you?", []),
    ],
  });

  const after = draftStore.get(choke.draftId)!;
  const qs = after.extractedFields.questions ?? [];
  eq("AC1 — zero speech-processing questions survive", qs.filter(isSpeechProcessingQuestion).length, 0);
  eq("the demo and default questions all survive", qs.length, 3);

  // AC3 — every position competency still appears on a NON-speech question.
  const measuredSomewhere = new Set(qs.flatMap((x) => x.competenciesMeasured ?? []));
  check(
    "AC3 — every position competency appears on a non-speech question",
    SEEDED_COMPETENCIES.every((c) => measuredSomewhere.has(c.name)),
    `measured: ${[...measuredSomewhere].join(", ")}`,
  );
}

await sleep(150); // logEvent is fire-and-forget; give the JSONL a beat.

{
  const events = readEvents(choke.draftId);
  const questionRejected = events.filter((e) => e.type === "speech.question.rejected");
  const compRejected = events.filter((e) => e.type === "speech.competency.rejected");
  eq("both authored speech questions were logged as rejected", questionRejected.length, 2);
  eq("AC2 — each stripped competency got its own warn event", compRejected.length, 2);
  check(
    "AC2 — the events carry draftId + competencyName",
    compRejected.every(
      (e) =>
        (e.payload as Record<string, unknown> | undefined)?.competencyName !== undefined ||
        e.competencyName !== undefined,
    ),
    JSON.stringify(compRejected[0]),
  );
}

// ===========================================================================
// 3. AC6 — the completion gate
// ===========================================================================

section("AC6 — a scorecard completes with no authored speech question");

{
  const { isComplete } = computeCompletion({
    name: "CS Rep Screen",
    role: "Customer Service Rep",
    interviewType: "1-way-audio",
    totalTimeLimit: 600,
    competencies: SEEDED_COMPETENCIES,
    questions: [
      q("demo", "Tell us about yourself.", ["Communication"]),
      q("default", "A customer is angry…", ["Customer Focus"]),
    ],
  });
  eq("demo + default alone satisfy the gate", isComplete, true);

  const { isComplete: withoutDefault } = computeCompletion({
    name: "CS Rep Screen",
    role: "Customer Service Rep",
    interviewType: "1-way-audio",
    totalTimeLimit: 600,
    competencies: SEEDED_COMPETENCIES,
    questions: [q("demo", "Tell us about yourself.", ["Communication"])],
  });
  eq("…but demo alone still does not", withoutDefault, false);

  eq("AC7 — with the flag on, the gate requires speech again", requiredQuestionGroups(true).includes("speechProcessing"), true);
  eq("with the flag off, it requires exactly demo+default", requiredQuestionGroups(false).join(","), "demo,default");
}

// ===========================================================================
// 4. AC7 — the prompts follow the flag
// ===========================================================================

section("AC7 — prompt builders re-enable authoring when the flag flips");

{
  const panelOff = buildPanelSystemPrompt(false);
  const panelOn = buildPanelSystemPrompt(true);
  check("panel OFF — tells the model the group is system-supplied", panelOff.includes("SYSTEM-SUPPLIED. Do NOT author"));
  check("panel OFF — no speech authoring section", !panelOff.includes("Speech Processing group (3-4 questions)"));
  check("panel OFF — completeness names two groups", panelOff.includes('one entry per group ("demo", "default")'));
  check("panel ON — the authoring section is back", panelOn.includes("Speech Processing group (3-4 questions)"));
  check("panel ON — completeness names three groups", panelOn.includes('"demo", "default", "speechProcessing"'));

  const chatOff = buildChatSystemPrompt(false);
  const chatOn = buildChatSystemPrompt(true);
  check("chat OFF — no Personality chip in the addQuestion sub-flow", !chatOff.includes('"Personality (open-ended)"'));
  check("chat ON — the Personality chip is back", chatOn.includes('"Personality (open-ended)"'));

  const finalOff = buildFinalExtractorSystemPrompt(false);
  const finalOn = buildFinalExtractorSystemPrompt(true);
  check("final OFF — forbids inventing speech questions", finalOff.includes("NEVER invent a speech-processing question"));
  check("final ON — no such restriction", !finalOn.includes("NEVER invent a speech-processing question"));
}

// ===========================================================================
// 5. The module's facts about the ATS block
// ===========================================================================

section("the system-supplied block (source of truth for ZEN-320's preview)");

{
  eq("four questions, as the ATS hardcodes them", ATS_SPEECH_PROCESSING_QUESTIONS.length, 4);
  eq("the block costs 240s as the ATS counts time", SPEECH_BLOCK_SECONDS, 240);
  eq("the flag itself is OFF until the ATS algorithm lands", SPEECH_PROCESSING_AUTHORABLE, false);
}

// ---------- summary ----------

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
