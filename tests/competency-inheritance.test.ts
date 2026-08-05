// ZEN-322 / ZEN-327 unit + integration tests — competency inheritance.
//
// NO NETWORK, NO API SPEND. Every LLM call goes through a stub installed with
// `setLlmTransport()`, so this runs in the free layer of `tests/run-all.ts`,
// before anything that bills.
//
// Style follows tests/llm-resilience.test.ts and tests/failure-paths.test.ts —
// plain tsx script, ✓/✗ lines, non-zero exit on failure. No test framework.
//
// What is under test:
//   ZEN-322 AC1/AC2 — seeded competencies and their importance survive the seam
//                     verbatim, including id / category / classification / source.
//   ZEN-322 AC4     — a question can never measure a competency outside the
//                     inherited set. Invented names are stripped, their rubric
//                     entry goes with them, the arrays stay aligned, and the
//                     defect is logged at ERROR.
//   ZEN-322 AC5     — seeded-but-empty refuses to generate; bare-unseeded still
//                     generates and warns.
//   ZEN-327 AC2     — the competency id (and source) survive a round-trip
//                     through the model, so identity is not silently lost.
//   ZEN-327 AC3     — competency DESCRIPTIONS reach the question-generation step,
//                     not just the names.
//   ZEN-327 AC5/AC6 — a missing / empty / whitespace-only description normalizes
//                     to the same absent state and falls back to the name.

import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import type OpenAI from "openai";
import { draftStore } from "../server/draft-store.js";
import { runChatTurn, SseEvent } from "../server/orchestrator.js";
import { runPanelExtractor } from "../server/agents/panel-extractor.js";
import {
  resetLlmTransport,
  setLlmTransport,
  LlmCreateFn,
} from "../server/lib/llm-client.js";
import { LOG_DIR } from "../server/lib/session-log.js";
import {
  classificationFor,
  constrainToInheritedSet,
  normalizeCompetencies,
  normalizeDescription,
  reconcileCompetencies,
} from "../server/lib/competency.js";
import { PANEL_SYSTEM_PROMPT } from "../server/prompts/panel-extractor.prompt.js";
import { CompetencyItem, PartialScorecard } from "../server/types.js";

// The cost cap must not interfere — these tests are about inheritance, not budget.
delete process.env.DRAFT_COST_CAP_CENTS;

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

/**
 * The competency shape the position app really sends, per ZEN-330. Two matched
 * catalog rows plus one `create` competency that legitimately has NO description
 * — that third one is the ZEN-327 AC5 fallback case, not a malformed fixture.
 */
const SEEDED_COMPETENCIES: CompetencyItem[] = [
  {
    id: "md_a1b2c3",
    name: "React",
    description: "Builds and maintains component-driven UIs in React.",
    category: "Job Related Skills - Hard",
    classification: "hard",
    source: "match",
    importance: 5,
    willBeScoredByAi: true,
  },
  {
    id: "md_d4e5f6",
    name: "Communication",
    description:
      "Keeps STAKEHOLDERS aligned — proactively surfaces risk to product and design, not just written clarity.",
    category: "Job Related Skills - Soft",
    classification: "soft",
    source: "match",
    importance: 4,
    willBeScoredByAi: true,
  },
  {
    id: "md_998877",
    name: "Design Systems Ownership",
    category: "Job Related Skills - Hard",
    classification: "hard",
    source: "create",
    importance: 3,
    willBeScoredByAi: true,
  },
];

function completion(model: string, content: string): OpenAI.ChatCompletion {
  return {
    id: "cmpl_test",
    object: "chat.completion",
    created: 0,
    model,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content, refusal: null },
        finish_reason: "stop",
        logprobs: null,
      },
    ],
    usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
  };
}

async function* streamOf(
  model: string,
  text: string,
): AsyncGenerator<OpenAI.ChatCompletionChunk> {
  const half = Math.ceil(text.length / 2);
  for (const piece of [text.slice(0, half), text.slice(half)]) {
    yield {
      id: "chunk_test",
      object: "chat.completion.chunk",
      created: 0,
      model,
      choices: [{ index: 0, delta: { content: piece }, finish_reason: null }],
    };
  }
}

/** A chat reply whose `nextField` fires the orchestrator's generation trigger. */
const CHAT_TRIGGERS_GENERATION = JSON.stringify({
  text: "Drafting your full scorecard now…",
  quickReplies: [],
  quickRepliesMode: "single",
  nextField: "questions",
});

/** A panel response that changes nothing — used for the pre-trigger pass. */
const PANEL_NOOP = JSON.stringify({
  extractedFields: {},
  completionPercentage: 40,
  isComplete: false,
  changedFields: [],
});

/**
 * One question in each of the three groups, all measuring `measured`.
 *
 * Every name here is deliberately drawn from the same set the calling test
 * seeds, so the inherited-set guard has nothing to strip — otherwise a passing
 * assertion could be masking the guard quietly deleting the fixture.
 */
function questionsPayload(measured: string[]) {
  const rubrics = measured.map((n) => ({ competencyName: n, context: `context for ${n}` }));
  return [
    {
      text: "Tell us about yourself.",
      category: "general",
      timeLimit: 60,
      preparationTime: 10,
      importance: 5,
      group: "demo",
      isSpeechProcessing: false,
      competenciesMeasured: measured,
      rubrics,
    },
    {
      text: "Walk us through shipping a change end to end.",
      category: "scenario",
      timeLimit: 120,
      preparationTime: 90,
      importance: 5,
      group: "default",
      isSpeechProcessing: false,
      competenciesMeasured: measured,
      rubrics,
    },
    {
      text: "What does good teamwork mean to you?",
      category: "behavioral",
      timeLimit: 60,
      preparationTime: 10,
      importance: 5,
      group: "speechProcessing",
      isSpeechProcessing: true,
      competenciesMeasured: measured,
      rubrics,
    },
  ];
}

// ===========================================================================
// 1. ZEN-330 / ZEN-327 AC5 — normalization at the seam
// ===========================================================================

section("competency normalization (ZEN-330 shape, ZEN-327 AC5 descriptions)");

{
  eq("whitespace-only description → absent", normalizeDescription("   "), undefined);
  eq("empty-string description → absent", normalizeDescription(""), undefined);
  eq("tab/newline-only description → absent", normalizeDescription("\t\n  "), undefined);
  eq("missing description → absent", normalizeDescription(undefined), undefined);
  eq("non-string description → absent", normalizeDescription(42), undefined);
  eq("real description → trimmed, kept", normalizeDescription("  hello  "), "hello");

  eq("Hard → hard", classificationFor("Job Related Skills - Hard"), "hard");
  eq("Soft → soft", classificationFor("Job Related Skills - Soft"), "soft");
  eq(
    "Personality → exclude",
    classificationFor("Personality Traits & Culture Fit"),
    "exclude",
  );
  eq("Cognitive → exclude", classificationFor("Cognitive abilities"), "exclude");
  eq("Language → exclude", classificationFor("Language skills"), "exclude");
  eq("unknown category → exclude, never hard/soft", classificationFor("Wat"), "exclude");
  eq("null category → exclude", classificationFor(null), "exclude");
  eq("undefined category → exclude", classificationFor(undefined), "exclude");
}

{
  // The stale-draft case: a drafts.json written before ZEN-330.
  const legacy = normalizeCompetencies([
    { name: "Empathy", category: "Soft", importance: 4, willBeScoredByAi: true },
    { name: "SQL", category: "Hard", importance: 5, willBeScoredByAi: true },
    { name: "Grit", category: "Personality", importance: 3, willBeScoredByAi: true },
    { name: "English", category: "Language", importance: 3, willBeScoredByAi: true },
    { name: "Ownership", category: "Value", importance: 3, willBeScoredByAi: true },
  ]);
  eq("all five legacy competencies survive the migration", legacy.length, 5);
  eq("legacy Soft → real Soft category", legacy[0]?.category, "Job Related Skills - Soft");
  eq("legacy Soft → soft classification", legacy[0]?.classification, "soft");
  eq("legacy Hard → real Hard category", legacy[1]?.category, "Job Related Skills - Hard");
  eq("legacy Hard → hard classification", legacy[1]?.classification, "hard");
  eq(
    "legacy Personality → culture fit",
    legacy[2]?.category,
    "Personality Traits & Culture Fit",
  );
  eq("legacy Language → Language skills", legacy[3]?.category, "Language skills");
  eq(
    "legacy Value (no production counterpart) → culture fit",
    legacy[4]?.category,
    "Personality Traits & Culture Fit",
  );
  check(
    "no migrated competency is classified hard/soft by accident",
    legacy.slice(2).every((c) => c.classification === "exclude"),
  );
}

{
  // Degrade, never throw — the rule for anything that can arrive from disk.
  const junk = normalizeCompetencies([
    null,
    undefined,
    42,
    "React",
    { name: "   " },
    { name: "Real One", importance: 99, willBeScoredByAi: true },
  ]);
  eq("garbage entries are dropped, not thrown on", junk.length, 1);
  eq("the one usable entry survives", junk[0]?.name, "Real One");
  eq("out-of-range importance is clamped to 5", junk[0]?.importance, 5);
  eq("normalizeCompetencies on a non-array returns []", normalizeCompetencies("nope").length, 0);
  eq("normalizeCompetencies on null returns []", normalizeCompetencies(null).length, 0);
}

{
  const withBlank = normalizeCompetencies([
    { name: "A", description: "   ", importance: 3, willBeScoredByAi: true },
    { name: "B", description: "", importance: 3, willBeScoredByAi: true },
    { name: "C", importance: 3, willBeScoredByAi: true },
  ]);
  check(
    "ZEN-327 AC5 — blank and missing descriptions normalize to the SAME absent state",
    withBlank.every((c) => !("description" in c)),
    JSON.stringify(withBlank),
  );
}

// ===========================================================================
// 2. ZEN-322 AC1 / AC2 — seeded competencies survive the seam verbatim
// ===========================================================================

section("AC1/AC2 — seeded competencies survive verbatim");

{
  const draft = draftStore.create("chat", {
    extractedFields: { role: "Frontend Engineer", competencies: SEEDED_COMPETENCIES },
  });
  const got = draft.extractedFields.competencies ?? [];

  eq("all seeded competencies are stored", got.length, SEEDED_COMPETENCIES.length);
  eq("order is preserved", got.map((c) => c.name).join(","), "React,Communication,Design Systems Ownership");

  eq("AC2 — seeded importance is stored (5)", got[0]?.importance, 5);
  eq("AC2 — seeded importance is stored (4)", got[1]?.importance, 4);
  eq("AC2 — seeded importance is stored (3)", got[2]?.importance, 3);

  eq("ZEN-327 AC2 — the id survives the seam", got[0]?.id, "md_a1b2c3");
  eq("the catalog id is carried per competency", got[2]?.id, "md_998877");
  eq("category survives verbatim", got[0]?.category, "Job Related Skills - Hard");
  eq("classification survives verbatim", got[0]?.classification, "hard");
  eq("source survives verbatim", got[1]?.source, "match");
  eq("a create-sourced competency keeps its source", got[2]?.source, "create");
  check(
    "the description survives verbatim, unrewritten",
    (got[1]?.description ?? "").includes("STAKEHOLDERS"),
    got[1]?.description ?? "(absent)",
  );
  check(
    "ZEN-327 AC5 — a create-sourced competency with no description stays without one",
    got[2] !== undefined && !("description" in got[2]),
    JSON.stringify(got[2]),
  );
  eq("AC5 — a seeded draft remembers it was seeded", draft.seeded, true);
  eq("a bare draft remembers it was NOT seeded", draftStore.create().seeded, false);
}

// ===========================================================================
// 3. ZEN-322 AC4 — the inherited-set guard (pure function)
// ===========================================================================

section("AC4 — competenciesMeasured is constrained to the inherited set");

{
  const fields: PartialScorecard = {
    competencies: SEEDED_COMPETENCIES,
    questions: [
      {
        text: "Q1",
        category: "scenario",
        timeLimit: 120,
        preparationTime: 90,
        importance: 5,
        group: "default",
        isSpeechProcessing: false,
        competenciesMeasured: ["React", "Leadership", "Communication"],
        rubrics: [
          { competencyName: "React", context: "react ctx" },
          { competencyName: "Leadership", context: "leadership ctx" },
          { competencyName: "Communication", context: "comms ctx" },
        ],
      },
    ],
  };

  const res = constrainToInheritedSet(fields);
  const q = res.fields.questions?.[0];

  eq("the invented name is stripped", q?.competenciesMeasured.join(","), "React,Communication");
  check(
    "every surviving name is in the inherited set",
    (q?.competenciesMeasured ?? []).every((n) =>
      SEEDED_COMPETENCIES.some((c) => c.name === n),
    ),
  );
  eq("the invented name's rubric entry is removed too", q?.rubrics?.length, 2);
  eq(
    "the arrays stay index-aligned",
    q?.rubrics?.map((r) => r.competencyName).join(","),
    q?.competenciesMeasured.join(","),
  );
  check(
    "surviving rubric contexts are preserved, not blanked",
    q?.rubrics?.[0]?.context === "react ctx" && q?.rubrics?.[1]?.context === "comms ctx",
  );
  eq("the invention is reported to the caller", res.invented.length, 1);
  eq("the reported name is the invented one", res.invented[0]?.name, "Leadership");
  eq("the report names the question it was on", res.invented[0]?.questionIndex, 0);
  eq("the guard reports that it changed something", res.changed, true);
}

{
  // Casing drift is REPAIRED, not punished — stripping here would destroy real
  // data over a formatting wobble.
  const res = constrainToInheritedSet({
    competencies: SEEDED_COMPETENCIES,
    questions: [
      {
        text: "Q",
        category: "scenario",
        timeLimit: 60,
        preparationTime: 10,
        importance: 5,
        group: "default",
        isSpeechProcessing: false,
        competenciesMeasured: ["  react ", "COMMUNICATION"],
        rubrics: [
          { competencyName: "  react ", context: "a" },
          { competencyName: "COMMUNICATION", context: "b" },
        ],
      },
    ],
  });
  eq(
    "case/whitespace drift is canonicalised rather than stripped",
    res.fields.questions?.[0]?.competenciesMeasured.join(","),
    "React,Communication",
  );
  eq("no false invention is reported for casing drift", res.invented.length, 0);
  eq(
    "rubric names are canonicalised in step with the measured names",
    res.fields.questions?.[0]?.rubrics?.map((r) => r.competencyName).join(","),
    "React,Communication",
  );
}

{
  // A question with NO rubrics array must not gain one — the guard removes
  // content, it never invents it.
  const res = constrainToInheritedSet({
    competencies: SEEDED_COMPETENCIES,
    questions: [
      {
        text: "Q",
        category: "general",
        timeLimit: 60,
        preparationTime: 10,
        importance: 5,
        group: "demo",
        isSpeechProcessing: false,
        competenciesMeasured: ["React", "Made Up"],
      },
    ],
  });
  eq("the invented name is still stripped", res.fields.questions?.[0]?.competenciesMeasured.join(","), "React");
  eq("no rubrics array is synthesised", res.fields.questions?.[0]?.rubrics, undefined);
}

{
  // With zero competencies, nothing can legitimately be measured.
  const res = constrainToInheritedSet({
    competencies: [],
    questions: [
      {
        text: "Q",
        category: "general",
        timeLimit: 60,
        preparationTime: 10,
        importance: 5,
        group: "demo",
        isSpeechProcessing: false,
        competenciesMeasured: ["Anything"],
        rubrics: [{ competencyName: "Anything", context: "x" }],
      },
    ],
  });
  eq("with no competencies every measured name is stripped", res.fields.questions?.[0]?.competenciesMeasured.length, 0);
  eq("and its rubric goes with it", res.fields.questions?.[0]?.rubrics?.length, 0);
  eq("all of them are reported as invented", res.invented.length, 1);
}

{
  // A clean scorecard must pass through untouched — no needless rewrites.
  const clean: PartialScorecard = {
    competencies: SEEDED_COMPETENCIES,
    questions: [
      {
        text: "Q",
        category: "scenario",
        timeLimit: 60,
        preparationTime: 10,
        importance: 5,
        group: "default",
        isSpeechProcessing: false,
        competenciesMeasured: ["React"],
        rubrics: [{ competencyName: "React", context: "ctx" }],
      },
    ],
  };
  const res = constrainToInheritedSet(clean);
  eq("a clean scorecard reports no change", res.changed, false);
  eq("a clean scorecard reports no inventions", res.invented.length, 0);
  check("a clean scorecard is passed through by reference", res.fields === clean);
}

// ---------- AC4 at the chokepoint, with the ERROR log ----------

section("AC4 — the guard fires at the store chokepoint and logs the defect");

{
  const draft = draftStore.create("chat", {
    extractedFields: { competencies: SEEDED_COMPETENCIES },
  });
  const updated = draftStore.setExtractedFields(draft.draftId, {
    ...draft.extractedFields,
    questions: [
      {
        text: "Q",
        category: "scenario",
        timeLimit: 120,
        preparationTime: 90,
        importance: 5,
        group: "default",
        isSpeechProcessing: false,
        competenciesMeasured: ["React", "Kubernetes"],
        rubrics: [
          { competencyName: "React", context: "a" },
          { competencyName: "Kubernetes", context: "b" },
        ],
      },
    ],
  });

  const q = updated?.extractedFields.questions?.[0];
  eq("the store strips the invented name before it is persisted", q?.competenciesMeasured.join(","), "React");
  eq("the store keeps rubrics aligned", q?.rubrics?.length, 1);
  eq("the surviving rubric is the right one", q?.rubrics?.[0]?.competencyName, "React");

  await sleep(150);
  const events = readEvents(draft.draftId);
  const invented = events.filter((e) => e.type === "competency.invented");
  eq("competency.invented was logged", invented.length, 1);
  eq("the log names the offending competency", invented[0]?.name, "Kubernetes");
  eq("the log names the draft", invented[0]?.draftId, draft.draftId);
}

// ===========================================================================
// 4. ZEN-322 AC5 — the no-seed path
// ===========================================================================

section("AC5 — seeded-but-empty refuses; bare-unseeded generates with a warning");

{
  // A draft that came FROM a position but arrived with no competencies. The
  // agent must refuse rather than inventing a set from the role name.
  const draft = draftStore.create("chat", {
    extractedFields: { role: "Frontend Engineer", name: "FE Screen" },
  });
  eq("precondition — the draft is marked seeded", draft.seeded, true);

  let panelCalls = 0;
  const stub: LlmCreateFn = async (body) => {
    const model = String(body.model);
    if (body.stream === true) return streamOf(model, CHAT_TRIGGERS_GENERATION);
    panelCalls++;
    return completion(model, PANEL_NOOP);
  };
  setLlmTransport(stub);
  const events: SseEvent[] = [];
  await runChatTurn(draft.draftId, "go ahead", (e) => events.push(e));
  resetLlmTransport();

  const errors = events.filter(
    (e): e is Extract<SseEvent, { type: "error" }> => e.type === "error",
  );
  eq("the recruiter is told, exactly once", errors.length, 1);
  check(
    "the message says competencies are required, in plain language",
    /competenc/i.test(errors[0]?.message ?? ""),
    errors[0]?.message ?? "(none)",
  );
  check(
    "the message points at the position, where competencies come from",
    /position/i.test(errors[0]?.message ?? ""),
    errors[0]?.message ?? "(none)",
  );
  eq("the refusal is not retryable — retrying changes nothing", errors[0]?.retryable, false);
  eq("the stream still terminates", events.filter((e) => e.type === "done").length, 1);
  eq(
    "generation was refused BEFORE a token was spent on it (only the pre-trigger pass ran)",
    panelCalls,
    1,
  );
  check(
    "no questions were invented",
    (draftStore.get(draft.draftId)?.extractedFields.questions ?? []).length === 0,
  );

  await sleep(150);
  const events2 = readEvents(draft.draftId);
  const missing = events2.filter((e) => e.type === "competencies.missing");
  check("competencies.missing was logged", missing.length > 0);
  eq("the log records that the draft WAS seeded", missing.at(-1)?.seeded, true);
  eq("the log records that generation was refused", missing.at(-1)?.refused, true);
}

{
  // A bare draft — this repo's own smoke tests and the standalone client. It
  // must STILL generate, but say so.
  const draft = draftStore.create();
  eq("precondition — the draft is marked unseeded", draft.seeded, false);

  let panelCalls = 0;
  const stub: LlmCreateFn = async (body) => {
    const model = String(body.model);
    if (body.stream === true) return streamOf(model, CHAT_TRIGGERS_GENERATION);
    panelCalls++;
    // First (pre-trigger) pass changes nothing; the auto-fire pass generates.
    if (panelCalls === 1) return completion(model, PANEL_NOOP);
    return completion(
      model,
      JSON.stringify({
        extractedFields: {
          competencies: [
            {
              name: "Adaptability",
              description: "Adjusts quickly to changing priorities.",
              importance: 3,
              willBeScoredByAi: true,
            },
          ],
          questions: questionsPayload(["Adaptability"]),
        },
        completionPercentage: 100,
        isComplete: true,
        changedFields: ["competencies", "questions"],
      }),
    );
  };
  setLlmTransport(stub);
  const events: SseEvent[] = [];
  await runChatTurn(draft.draftId, "go ahead", (e) => events.push(e));
  resetLlmTransport();

  check("an unseeded draft is NOT refused", !events.some((e) => e.type === "error"));
  eq("generation actually ran", panelCalls, 2);
  const generated = draftStore.get(draft.draftId)?.extractedFields.questions ?? [];
  check("questions were produced", generated.length > 0);
  check(
    "the guard leaves a self-consistent scorecard alone — nothing was stripped",
    generated.every((q) => q.competenciesMeasured.join(",") === "Adaptability"),
    JSON.stringify(generated.map((q) => q.competenciesMeasured)),
  );

  await sleep(150);
  const logged = readEvents(draft.draftId);
  const missing = logged.filter((e) => e.type === "competencies.missing");
  check("competencies.missing was logged as a warning", missing.length > 0);
  eq("the log records that the draft was NOT seeded", missing.at(-1)?.seeded, false);
  eq("the log records that generation was NOT refused", missing.at(-1)?.refused, false);
}

// ===========================================================================
// 5. ZEN-327 AC3 — descriptions reach the question-generation step
// ===========================================================================

section("ZEN-327 AC3 — descriptions are in the payload handed to the generator");

{
  let capturedUserPayload = "";
  setLlmTransport(async (body) => {
    const msgs = (body.messages ?? []) as { role: string; content: string }[];
    capturedUserPayload = msgs.find((m) => m.role === "user")?.content ?? "";
    return completion(String(body.model), PANEL_NOOP);
  });
  await runPanelExtractor({
    chatHistory: [
      {
        role: "assistant",
        content: "Drafting…",
        nextField: "questions",
        timestamp: new Date().toISOString(),
      },
    ],
    currentExtractedFields: { competencies: SEEDED_COMPETENCIES },
    lastManualEdit: null,
    draftId: null,
  });
  resetLlmTransport();

  check(
    "the competency NAME is in the generator's payload",
    capturedUserPayload.includes("Communication"),
  );
  check(
    "AC3 — the competency DESCRIPTION is in the generator's payload, not just the name",
    capturedUserPayload.includes("STAKEHOLDERS"),
    "description text was not found in the user payload",
  );
  check(
    "the id travels with it (identity, ZEN-327 AC2)",
    capturedUserPayload.includes("md_d4e5f6"),
  );
  check(
    "a competency with no description does not emit an empty one",
    !capturedUserPayload.includes('"description":""') &&
      !capturedUserPayload.includes('"description":" "'),
  );
}

{
  // AC5 — blank descriptions must be normalised out BEFORE the model sees them,
  // so "blank" and "missing" are indistinguishable to the prompt.
  let capturedUserPayload = "";
  setLlmTransport(async (body) => {
    const msgs = (body.messages ?? []) as { role: string; content: string }[];
    capturedUserPayload = msgs.find((m) => m.role === "user")?.content ?? "";
    return completion(String(body.model), PANEL_NOOP);
  });
  const result = await runPanelExtractor({
    chatHistory: [],
    currentExtractedFields: {
      competencies: [
        { name: "Blank One", description: "   ", importance: 3, willBeScoredByAi: true },
        { name: "Empty One", description: "", importance: 3, willBeScoredByAi: true },
        { name: "Absent One", importance: 3, willBeScoredByAi: true },
      ],
    },
    lastManualEdit: null,
    draftId: null,
  });
  resetLlmTransport();

  check(
    "AC5 — no whitespace-only description reaches the model",
    !/"description"\s*:\s*"\s*"/.test(capturedUserPayload),
    capturedUserPayload.slice(0, 400),
  );
  check(
    "AC5 — all three names still reach the model, so each falls back to its name",
    ["Blank One", "Empty One", "Absent One"].every((n) => capturedUserPayload.includes(n)),
  );
  check(
    "AC5/AC6 — a description-less competency set does not crash the extractor",
    result.extractedFields.competencies?.length === 3,
    JSON.stringify(result.extractedFields.competencies),
  );
}

// ===========================================================================
// 6. ZEN-327 AC2 — identity survives a round-trip through the model
// ===========================================================================

section("ZEN-327 AC2 — id/source survive a model round-trip");

{
  // The realistic failure: the model re-emits competencies but drops the fields
  // it saw no use for.
  const modelEcho: CompetencyItem[] = [
    { name: "React", description: "Builds UIs.", importance: 5, willBeScoredByAi: true },
    {
      name: "communication",
      description: "  ",
      category: "Job Related Skills - Soft",
      importance: 4,
      willBeScoredByAi: true,
    },
  ];
  const reconciled = reconcileCompetencies(SEEDED_COMPETENCIES, modelEcho) ?? [];

  eq("the id is restored after the model dropped it", reconciled[0]?.id, "md_a1b2c3");
  eq("the source is restored too", reconciled[0]?.source, "match");
  eq(
    "the category is restored when the model omitted it",
    reconciled[0]?.category,
    "Job Related Skills - Hard",
  );
  eq("classification is re-derived from the category", reconciled[0]?.classification, "hard");
  eq("matching is case-insensitive, so a re-cased name still reconciles", reconciled[1]?.id, "md_d4e5f6");
  eq(
    "classification is re-derived, never trusted from the model",
    reconciled[1]?.classification,
    "soft",
  );
  check(
    "a blanked description does not survive as an empty string",
    reconciled[1] !== undefined && reconciled[1].description === undefined,
    JSON.stringify(reconciled[1]),
  );
  eq(
    "a recruiter-legitimate importance edit is NOT reverted",
    reconciled[0]?.importance,
    5,
  );
}

// ===========================================================================
// 7. ZEN-322 AC6/AC8 — the prompt no longer teaches the English trio
// ===========================================================================

section("AC6/AC8 — the panel prompt neither generates competencies nor the English trio");

{
  check(
    "AC6 — the prompt never names 'English Fluency'",
    !PANEL_SYSTEM_PROMPT.includes("English Fluency"),
  );
  check(
    "AC6 — the prompt never names 'English Vocabulary'",
    !PANEL_SYSTEM_PROMPT.includes("English Vocabulary"),
  );
  check(
    "AC6 — the prompt never names 'English Pronunciation'",
    !PANEL_SYSTEM_PROMPT.includes("English Pronunciation"),
  );
  check(
    "AC6 — the prompt never instructs the model to prefer 'the Language trio'",
    !/Language trio/i.test(PANEL_SYSTEM_PROMPT),
  );
  check(
    "AC8 — the competency-generation step is gone",
    !/Step 1 — generate competencies/i.test(PANEL_SYSTEM_PROMPT),
  );
  check(
    "AC8 — the '6-8 competencies' instruction is gone",
    !/6-8 competencies/i.test(PANEL_SYSTEM_PROMPT),
  );
  check(
    "AC8 — the category heuristic is gone",
    !/Category heuristic/i.test(PANEL_SYSTEM_PROMPT),
  );
  check(
    "AC8 — the importance heuristic is gone",
    !/Importance heuristic/i.test(PANEL_SYSTEM_PROMPT),
  );
  check(
    "the prompt states that competencies are inherited",
    /INHERITED/.test(PANEL_SYSTEM_PROMPT),
  );
  check(
    "the prompt still carries the invented-name prohibition",
    /competenciesMeasured/.test(PANEL_SYSTEM_PROMPT) &&
      /character-for-character/i.test(PANEL_SYSTEM_PROMPT),
  );
  check(
    "the prompt only ever names production's real categories",
    !/"category":\s*"Soft"/.test(PANEL_SYSTEM_PROMPT) &&
      PANEL_SYSTEM_PROMPT.includes("Job Related Skills - Hard"),
  );
}

// ===========================================================================
// 8. ZEN-327 AC3/AC4/AC6 — the prompt actually directs the model to the description
// ===========================================================================

section("ZEN-327 AC3/AC4/AC6 — the prompt directs the model to read descriptions");

{
  check(
    "AC3 — the prompt tells the model to READ each competency's description",
    /READ each competency's `description`/i.test(PANEL_SYSTEM_PROMPT),
  );
  check(
    "AC3 — it says to do so BEFORE writing questions, not only when scoring",
    /before you write anything|Before writing any question/i.test(PANEL_SYSTEM_PROMPT),
  );
  check(
    "AC3 — it explains that the same word means different things at different companies",
    /same word means different things/i.test(PANEL_SYSTEM_PROMPT),
  );
  check(
    "AC4 — the prompt forbids restating the description in rubrics[].context",
    /DO NOT RESTATE THE COMPETENCY'S `description`/i.test(PANEL_SYSTEM_PROMPT),
  );
  check(
    "AC4 — it asks for what is specific to THIS question instead",
    /specific to THIS QUESTION/i.test(PANEL_SYSTEM_PROMPT),
  );
  check(
    "AC5 — the prompt states the no-description fallback to the name",
    /fall back to its `name`/i.test(PANEL_SYSTEM_PROMPT),
  );
  check(
    "AC5 — and says a missing description is normal, not an error",
    /Do not treat the absence as an error/i.test(PANEL_SYSTEM_PROMPT),
  );
  check(
    "AC6 — the prompt states that the description INFORMS and the name GOVERNS",
    /The description INFORMS; the name GOVERNS/.test(PANEL_SYSTEM_PROMPT),
  );
  check(
    "AC6 — a thin description is explicitly told not to override a clear name",
    /THIN or vague description does NOT override a clear name/i.test(PANEL_SYSTEM_PROMPT),
  );
  check(
    "AC2 — the id is never presented to the model as something to look up",
    !/look ?up/i.test(PANEL_SYSTEM_PROMPT),
  );
}

// ---------- report ----------

console.log(`\n${passed} passed, ${failed} failed.`);
process.exit(failed > 0 ? 1 : 0);
