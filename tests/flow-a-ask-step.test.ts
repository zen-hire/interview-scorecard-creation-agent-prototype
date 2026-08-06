// ZEN-368 unit + integration tests — Flow A: the agent ASKS the recruiter
// which competencies to measure.
//
// NO NETWORK, NO API SPEND. Every LLM call goes through a stub installed with
// `setLlmTransport()`, so this runs in the free layer of `tests/run-all.ts`.
// Style follows the sibling suites — plain tsx script, ✓/✗ lines, no framework.
//
// What is under test:
//   AC1 — `competencies` is in the ask order for a test-library draft, and the
//         state-recap renders the ask turn for it.
//   AC2 — the ask instruction forbids proposing: no chips, no suggested set.
//   AC6 — generation refuses on an empty set for a test-library draft (while
//         entry itself is never blocked), with Flow-A copy — and the bare
//         smoke-test path still generates with only a warning (ZEN-322 AC5
//         preserved).
//   AC7 — a position-seeded draft is never asked; one agent, two paths.
//   + the anchor mechanics: a test-library draft starts anchored to [], the
//     recruiter's pick (a manual patch) extends the anchor and is logged as
//     flowA.competencies.picked, and a model write can never author the set.

import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import type OpenAI from "openai";
import { draftStore } from "../server/draft-store.js";
import { runChatTurn, SseEvent } from "../server/orchestrator.js";
import {
  resetLlmTransport,
  setLlmTransport,
  LlmCreateFn,
} from "../server/lib/llm-client.js";
import { LOG_DIR } from "../server/lib/session-log.js";
import {
  askPriorityOrderFor,
  nextRequiredField,
} from "../server/lib/completion.js";
import { buildStateRecap } from "../server/lib/state-recap.js";
import { CompetencyItem, DraftState, PartialScorecard } from "../server/types.js";

// The cost cap must not interfere.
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

const CATALOG: NonNullable<DraftState["competencyCatalog"]> = [
  { name: "Sales", description: "Closing deals and handling objections.", category: "Job Related Skills - Hard" },
  { name: "Negotiation", description: "Reaching agreements that hold.", category: "Job Related Skills - Soft" },
  { name: "Communication", description: "Keeping stakeholders aligned.", category: "Job Related Skills - Soft" },
];

/** What the position app's picker submits: catalog-resolved competencies. */
const PICKED: CompetencyItem[] = [
  {
    id: "md_sales",
    name: "Sales",
    description: "Closing deals and handling objections.",
    category: "Job Related Skills - Hard",
    classification: "hard",
    source: "match",
    importance: 4,
    willBeScoredByAi: true,
  },
  {
    id: "md_comm",
    name: "Communication",
    description: "Keeping stakeholders aligned.",
    category: "Job Related Skills - Soft",
    classification: "soft",
    source: "match",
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

const CHAT_TRIGGERS_GENERATION = JSON.stringify({
  text: "Drafting your full scorecard now…",
  quickReplies: [],
  quickRepliesMode: "single",
  nextField: "questions",
});

const CHAT_ASKS_COMPETENCIES = JSON.stringify({
  text: "Which competencies should this test measure? Pick from your library below, or create one if nothing fits.",
  quickReplies: [],
  quickRepliesMode: "single",
  nextField: "competencies",
});

const PANEL_NOOP = JSON.stringify({
  extractedFields: {},
  completionPercentage: 60,
  isComplete: false,
  changedFields: [],
});

const BASICS: PartialScorecard = {
  name: "Sales Rep Screen",
  role: "Sales Development Rep",
  interviewType: "1-way-audio",
  totalTimeLimit: 600,
};

// ===========================================================================
// 1. AC1 / AC7 — the ask order depends on the entry
// ===========================================================================

section("AC1/AC7 — ask order per entry");

{
  check(
    "AC1 — test-library order contains competencies, before questions",
    askPriorityOrderFor("test-library").join(",") ===
      "name,role,interviewType,totalTimeLimit,competencies,questions",
    askPriorityOrderFor("test-library").join(","),
  );
  check(
    "AC7 — position order does NOT contain competencies",
    !askPriorityOrderFor("position").includes("competencies"),
  );
  check(
    "bare order is unchanged (smoke tests keep their turn sequence)",
    !askPriorityOrderFor(undefined).includes("competencies"),
  );

  eq(
    "AC1 — basics filled, nothing picked → next field is competencies (test-library)",
    nextRequiredField(BASICS, "test-library"),
    "competencies",
  );
  eq(
    "AC7 — same state on a position draft → next is questions, no ask",
    nextRequiredField(BASICS, "position"),
    "questions",
  );
}

// ===========================================================================
// 2. Draft creation — entry, anchor, catalog
// ===========================================================================

section("draft creation — entry marker, empty anchor, catalog");

const libDraft = draftStore.create("chat", {
  entry: "test-library",
  competencyCatalog: CATALOG,
});

{
  eq("a test-library draft records its entry", libDraft.entry, "test-library");
  eq("…and is NOT position-seeded", libDraft.seeded, false);
  check(
    "…and starts ANCHORED to the empty set (the model may not author)",
    Array.isArray(libDraft.inheritedCompetencyKeys) &&
      libDraft.inheritedCompetencyKeys.length === 0,
    JSON.stringify(libDraft.inheritedCompetencyKeys),
  );
  eq("…and carries the catalog for the chat agent", libDraft.competencyCatalog?.length, 3);

  const positionDraft = draftStore.create("chat", {
    extractedFields: { role: "FE", competencies: PICKED },
  });
  eq("a field-seeded draft still derives entry=position", positionDraft.entry, "position");
  eq("…and stays seeded", positionDraft.seeded, true);

  const bare = draftStore.create();
  eq("a bare draft has no entry", bare.entry, undefined);
  eq("…and no anchor (unconstrained, per ZEN-322 AC5)", bare.inheritedCompetencyKeys, undefined);
}

// ===========================================================================
// 3. The recap renders the ask turn (AC1/AC2)
// ===========================================================================

section("AC2 — the recap's ask instruction proposes nothing");

{
  draftStore.update(libDraft.draftId, {
    extractedFields: { ...libDraft.extractedFields, ...BASICS },
  });
  const recap = buildStateRecap(draftStore.get(libDraft.draftId)!);
  check(
    "the recap instructs the ask turn (nextField=competencies)",
    recap.includes('nextField="competencies"'),
  );
  check(
    "the recap forbids suggesting competencies",
    /NEVER suggest, list or pre-pick/.test(recap),
  );
  check("the recap demands empty quickReplies", recap.includes("quickReplies=[]"));
  check(
    "the catalog block is present for the no-match rule",
    recap.includes("# Competency library") && recap.includes("Negotiation"),
  );

  const positionDraft = draftStore.create("chat", {
    extractedFields: { ...BASICS, competencies: PICKED },
  });
  const positionRecap = buildStateRecap(draftStore.get(positionDraft.draftId)!);
  check(
    "AC7 — a position draft's recap never asks about competencies",
    !positionRecap.includes('nextField="competencies"'),
  );
  check(
    "…and carries no library block (its universe is the position's set)",
    !positionRecap.includes("# Competency library"),
  );
}

// ===========================================================================
// 4. AC6 — generation refuses on an empty set, with Flow-A copy
// ===========================================================================

section("AC6 — empty set: generation refused, entry never blocked");

{
  let panelCalls = 0;
  const stub: LlmCreateFn = async (body) => {
    const model = String(body.model);
    if (body.stream === true) return streamOf(model, CHAT_TRIGGERS_GENERATION);
    panelCalls++;
    return completion(model, PANEL_NOOP);
  };
  setLlmTransport(stub);
  const events: SseEvent[] = [];
  await runChatTurn(libDraft.draftId, "just draft it", (e) => events.push(e));
  resetLlmTransport();

  const errors = events.filter(
    (e): e is Extract<SseEvent, { type: "error" }> => e.type === "error",
  );
  eq("the recruiter is told, exactly once", errors.length, 1);
  check(
    "the copy sends them to the PICKER, not to a position that doesn't exist",
    /pick/i.test(errors[0]?.message ?? "") && !/position/i.test(errors[0]?.message ?? ""),
    errors[0]?.message ?? "(none)",
  );
  check(
    "no questions were invented",
    (draftStore.get(libDraft.draftId)?.extractedFields.questions ?? []).length === 0,
  );
}

await sleep(150);

{
  const events = readEvents(libDraft.draftId);
  const missing = events.filter((e) => e.type === "competencies.missing");
  check("competencies.missing was logged", missing.length > 0);
  eq("…recording the test-library entry", missing.at(-1)?.entry, "test-library");
  eq("…and that generation was refused", missing.at(-1)?.refused, true);
}

// ===========================================================================
// 5. The pick — a manual patch extends the anchor and is logged
// ===========================================================================

section("the pick step — anchor learns the recruiter's choice");

{
  draftStore.patchField(libDraft.draftId, "competencies", PICKED);
  const after = draftStore.get(libDraft.draftId)!;
  eq("the picked set is on the draft", after.extractedFields.competencies?.length, 2);
  check(
    "the anchor learned both picks",
    (after.inheritedCompetencyKeys ?? []).includes("sales") &&
      (after.inheritedCompetencyKeys ?? []).includes("communication"),
    JSON.stringify(after.inheritedCompetencyKeys),
  );
  eq(
    "the ask order is satisfied — next field is now questions",
    nextRequiredField(after.extractedFields, "test-library"),
    "questions",
  );
}

await sleep(150);

{
  const events = readEvents(libDraft.draftId);
  const picked = events.filter((e) => e.type === "flowA.competencies.picked");
  check("flowA.competencies.picked was logged", picked.length > 0);
  eq("…with the count", picked.at(-1)?.count, 2);
}

// ===========================================================================
// 6. The model still can't author the set (governing principle)
// ===========================================================================

section("the model may not author the set — picks are the recruiter's");

{
  // A model write that re-emits the picked names plus an invention.
  draftStore.setExtractedFields(libDraft.draftId, {
    ...draftStore.get(libDraft.draftId)!.extractedFields,
    competencies: [
      ...PICKED,
      {
        name: "Visionary Thinking",
        importance: 5,
        willBeScoredByAi: true,
      } as CompetencyItem,
    ],
  });
  const after = draftStore.get(libDraft.draftId)!;
  eq(
    "the invented competency was rejected; the picked two survive",
    after.extractedFields.competencies?.map((c) => c.name).join(","),
    "Sales,Communication",
  );
}

// ---------- summary ----------

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
