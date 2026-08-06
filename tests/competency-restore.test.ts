// ZEN-322 (restore) regression tests — remove-then-restore is UNDO, not invention.
//
// NO NETWORK, NO API SPEND. Every LLM call goes through a stub installed with
// `setLlmTransport()`, so this runs in the free layer of `tests/run-all.ts`,
// before anything that bills. Same idiom as tests/competency-inheritance.test.ts:
// plain tsx script, ✓/✗ lines, non-zero exit on failure, no test framework.
//
// THE TWO REGRESSIONS UNDER TEST, both found in live QA after the inheritance
// work shipped:
//
//   1. The prompt was STRICTER than the guard it protected. It said "you may NOT
//      add a competency to this list. Ever." — but the guard only rejects names
//      the POSITION NEVER SENT, and the anchor never shrinks. So a competency the
//      recruiter removed was still allowed back, and the model was forbidden from
//      doing the one thing the server would have accepted. Live: "System Design"
//      was removed on request, then could not be restored — the guard never even
//      fired, because the model never tried.
//
//   2. The demo question could pick a HARD skill. The soft-skill constraint was
//      collateral damage when the English-trio half of the same bullet was
//      removed, so a warm-up "tell us about yourself" started reporting that it
//      measured Node.js.
//
// The load-bearing test in this file is NOT the one that proves restore works.
// It is `a name the position NEVER sent is still rejected` — the ZEN-322
// guarantee must survive this fix, and the whole risk of loosening a rule is
// that it loosens by more than intended.

import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import type OpenAI from "openai";
import { draftStore } from "../server/draft-store.js";
import { runChatTurn, SseEvent } from "../server/orchestrator.js";
import {
  READ_ONLY_INHERITED_FIELD,
  runPanelExtractor,
} from "../server/agents/panel-extractor.js";
import {
  resetLlmTransport,
  setLlmTransport,
  LlmCreateFn,
} from "../server/lib/llm-client.js";
import { LOG_DIR } from "../server/lib/session-log.js";
import {
  mergeInheritedSnapshot,
  resolveInheritedSet,
  restoreInheritedIdentity,
} from "../server/lib/competency.js";
import { PANEL_SYSTEM_PROMPT } from "../server/prompts/panel-extractor.prompt.js";
import { CompetencyItem, QuestionItem } from "../server/types.js";

// The cost cap must not interfere — these tests are about restore, not budget.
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
 * The live repro's shape, trimmed: a hard skill with a description, a soft one
 * with a description, and a `create`-sourced hard one with none. "System Design"
 * is the competency the recruiter removed and asked back for.
 */
const SEEDED: CompetencyItem[] = [
  {
    id: "md_ts_001",
    name: "TypeScript",
    description: "Writes and maintains typed application code.",
    category: "Job Related Skills - Hard",
    classification: "hard",
    source: "match",
    importance: 5,
    willBeScoredByAi: true,
  },
  {
    id: "md_comms_002",
    name: "Communication",
    description:
      "Keeps STAKEHOLDERS aligned — proactively surfaces risk to product and design.",
    category: "Job Related Skills - Soft",
    classification: "soft",
    source: "match",
    importance: 4,
    willBeScoredByAi: true,
  },
  {
    id: "md_sysdes_003",
    name: "System Design",
    description: "Designs services that stay understandable as they grow.",
    category: "Job Related Skills - Hard",
    classification: "hard",
    source: "create",
    importance: 4,
    willBeScoredByAi: true,
  },
];

const without = (name: string): CompetencyItem[] =>
  SEEDED.filter((c) => c.name !== name);

/** What the model can honestly emit for a competency it has not seen in turns. */
const bare = (name: string): CompetencyItem => ({
  name,
  importance: 4,
  willBeScoredByAi: true,
});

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

const PANEL_NOOP = JSON.stringify({
  extractedFields: {},
  completionPercentage: 40,
  isComplete: false,
  changedFields: [],
});

function oneQuestion(measured: string[]): QuestionItem[] {
  return [
    {
      text: "Walk us through a service you designed end to end.",
      category: "scenario",
      timeLimit: 120,
      preparationTime: 90,
      importance: 5,
      group: "default",
      isSpeechProcessing: false,
      competenciesMeasured: measured,
      rubrics: measured.map((n) => ({ competencyName: n, context: `context for ${n}` })),
    },
  ];
}

// ===========================================================================
// 1. The pure functions the restore is built from
// ===========================================================================

section("resolveInheritedSet — what the model is allowed to see");

{
  eq(
    "an unseeded draft resolves to NO list at all, not an empty one",
    resolveInheritedSet(undefined, SEEDED, SEEDED),
    undefined,
  );

  // The live case: three inherited, one currently removed.
  const resolved = resolveInheritedSet(
    ["typescript", "communication", "system design"],
    SEEDED,
    without("System Design"),
  );
  eq("every anchored name resolves, including the removed one", resolved?.length, 3);
  eq(
    "names come back in their real spelling, not as lowercased keys",
    resolved?.map((c) => c.name).join(","),
    "TypeScript,Communication,System Design",
  );

  // A live competency the recruiter reworded must win over the snapshot — the
  // snapshot is only the answer for names that are NOT currently on the card.
  const reworded = resolveInheritedSet(
    ["typescript"],
    SEEDED,
    [{ ...SEEDED[0]!, description: "reworded by the recruiter" }],
  );
  eq(
    "the live record wins over the snapshot",
    reworded?.[0]?.description,
    "reworded by the recruiter",
  );

  // A draft persisted before the snapshot existed still resolves — degraded to
  // the key, never dropped, because dropping it would silently narrow what the
  // recruiter is allowed to restore.
  const legacy = resolveInheritedSet(["system design"], undefined, []);
  eq("a snapshot-less draft still resolves the name", legacy?.length, 1);
  eq("…degrading to the key rather than dropping it", legacy?.[0]?.name, "system design");
}

section("restoreInheritedIdentity — identity comes from the server, not the model");

{
  const res = restoreInheritedIdentity(
    without("System Design"),
    [...without("System Design"), bare("System Design")],
    SEEDED,
  );
  const restored = res.competencies?.find((c) => c.name === "System Design");

  eq("the restore is reported to the caller", res.restored.join(","), "System Design");
  eq("the catalog id comes back", restored?.id, "md_sysdes_003");
  eq("the source comes back", restored?.source, "create");
  eq("the category comes back", restored?.category, "Job Related Skills - Hard");
  eq("classification is re-derived from it", restored?.classification, "hard");
  check(
    "the company's own definition comes back, so the question-writer isn't left with a bare name",
    (restored?.description ?? "").includes("stay understandable"),
    restored?.description ?? "(absent)",
  );
  eq(
    "the recruiter's restored weight is kept — the model owns weight, the server owns identity",
    restored?.importance,
    4,
  );
  eq("the competencies already on the card are untouched", res.competencies?.length, 3);
}

{
  // The failure this guards: "never fabricate an id" is a prompt line, and
  // prompt lines drift. A fabricated id must not survive a restore.
  const res = restoreInheritedIdentity(
    without("Communication"),
    [
      ...without("Communication"),
      { ...bare("communication"), id: "md_fake_999", source: "match" as const },
    ],
    SEEDED,
  );
  const restored = res.competencies?.find((c) => c.id === "md_comms_002");
  check("a fabricated id is overwritten by the real one", restored !== undefined);
  check(
    "no fabricated id survives anywhere in the set",
    !JSON.stringify(res.competencies).includes("md_fake_999"),
    JSON.stringify(res.competencies),
  );
  eq("and the name is canonicalised while we're there", restored?.name, "Communication");
}

{
  // Membership is NOT this function's job. A never-inherited name passes through
  // untouched so the guard downstream can reject it — restoring must not become
  // a side door that quietly admits things.
  const res = restoreInheritedIdentity(SEEDED, [...SEEDED, bare("Kubernetes")], SEEDED);
  eq("a never-inherited name is not 'restored'", res.restored.length, 0);
  eq("it is passed through for the guard to deal with", res.competencies?.length, 4);
  eq("nothing was rewritten", res.changed, false);

  // …and a competency that is already on the card is a carry-forward, not a
  // restore, so it must not be reset to the snapshot's version.
  const carried = restoreInheritedIdentity(
    SEEDED,
    [{ ...SEEDED[1]!, importance: 2 }],
    SEEDED,
  );
  eq("a live competency's edited weight is not reverted", carried.competencies?.[0]?.importance, 2);
  eq("and it is not counted as a restore", carried.restored.length, 0);
}

section("mergeInheritedSnapshot — grows and refreshes, never shrinks");

{
  const merged = mergeInheritedSnapshot(SEEDED, [
    { ...SEEDED[1]!, description: "reworded by the recruiter" },
    { name: "Negotiation", importance: 4, willBeScoredByAi: true },
  ]);
  eq("the added competency joins the snapshot", merged.length, 4);
  eq(
    "existing entries keep their position",
    merged.map((c) => c.name).join(","),
    "TypeScript,Communication,System Design,Negotiation",
  );
  eq("an existing entry is refreshed in place", merged[1]?.description, "reworded by the recruiter");
  eq(
    "a competency absent from the incoming list is NOT removed",
    merged.find((c) => c.name === "System Design")?.id,
    "md_sysdes_003",
  );
}

// ===========================================================================
// 2. The live repro, at the store chokepoint
// ===========================================================================

section("REGRESSION — remove, then restore: the guard permits the round trip");

{
  const draft = draftStore.create("chat", {
    extractedFields: { role: "Backend Engineer", competencies: SEEDED },
  });
  eq("precondition — the anchor holds all three", draft.inheritedCompetencyKeys?.length, 3);
  eq("precondition — so does the snapshot", draft.inheritedCompetencies?.length, 3);

  // Turn 1: the recruiter asks for System Design to be removed. This already
  // worked live, and must keep working.
  const removed = draftStore.setExtractedFields(draft.draftId, {
    ...draft.extractedFields,
    competencies: without("System Design"),
    questions: oneQuestion(["TypeScript"]),
  });
  eq("the removal is applied", removed?.extractedFields.competencies?.length, 2);
  eq(
    "removal does NOT shrink the anchor — that is what makes the restore legal later",
    removed?.inheritedCompetencyKeys?.length,
    3,
  );
  eq("nor the snapshot", removed?.inheritedCompetencies?.length, 3);

  // Turn 2: "actually, put System Design back". The model can only send a name.
  const restored = draftStore.setExtractedFields(draft.draftId, {
    ...removed!.extractedFields,
    competencies: [...without("System Design"), bare("System Design")],
    questions: oneQuestion(["TypeScript", "System Design"]),
  });
  const back = restored?.extractedFields.competencies?.find(
    (c) => c.name === "System Design",
  );

  check("THE FIX — the restored competency is accepted, not stripped", back !== undefined);
  eq("the scorecard is whole again", restored?.extractedFields.competencies?.length, 3);
  eq("it comes back as itself — same catalog id", back?.id, "md_sysdes_003");
  eq("…same provenance", back?.source, "create");
  eq("…same classification", back?.classification, "hard");
  check(
    "…same definition",
    (back?.description ?? "").includes("stay understandable"),
    back?.description ?? "(absent)",
  );
  eq(
    "and the question may measure it again",
    // ZEN-319 inserts the fixed demo question at index 0 — read the default
    // question the fixture actually wrote.
    restored?.extractedFields.questions
      ?.find((x) => x.group === "default")
      ?.competenciesMeasured.join(","),
    "TypeScript,System Design",
  );

  await sleep(150);
  const events = readEvents(draft.draftId);
  eq(
    "the restore is logged, so a replay shows it happened",
    events.filter((e) => e.type === "competency.restored").length,
    1,
  );
  eq(
    "the restored name is on the log line",
    events.find((e) => e.type === "competency.restored")?.name,
    "System Design",
  );
  eq(
    "and NOTHING was reported as invented — a restore is not an invention",
    events.filter((e) => e.type === "competency.invented").length,
    0,
  );
}

section("REGRESSION — a name the position NEVER sent is still rejected");

// This is the one that matters. Loosening "never add" must not loosen it into
// "add whatever you like": the ZEN-322 hole must stay shut.
{
  const draft = draftStore.create("chat", {
    extractedFields: { role: "Backend Engineer", competencies: without("System Design") },
  });
  eq("precondition — System Design was never inherited here", draft.inheritedCompetencyKeys?.length, 2);

  const updated = draftStore.setExtractedFields(draft.draftId, {
    ...draft.extractedFields,
    // Same emission the restore case produces — the ONLY difference is that this
    // name is not in the inherited set.
    competencies: [...without("System Design"), bare("System Design")],
    questions: oneQuestion(["TypeScript", "System Design"]),
  });

  eq("the never-inherited competency is stripped", updated?.extractedFields.competencies?.length, 2);
  check(
    "it is nowhere in the set",
    !(updated?.extractedFields.competencies ?? []).some((c) => c.name === "System Design"),
    JSON.stringify(updated?.extractedFields.competencies?.map((c) => c.name)),
  );
  eq(
    "and the mapping that pointed at it goes too",
    updated?.extractedFields.questions
      ?.find((x) => x.group === "default")
      ?.competenciesMeasured.join(","),
    "TypeScript",
  );
  eq(
    "the orphan rubric goes with it",
    updated?.extractedFields.questions?.find((x) => x.group === "default")?.rubrics?.length,
    1,
  );
  eq(
    "the anchor was not widened by the attempt",
    updated?.inheritedCompetencyKeys?.length,
    2,
  );

  await sleep(150);
  const events = readEvents(draft.draftId);
  const invented = events.filter((e) => e.type === "competency.invented");
  check("the defect is logged", invented.length >= 1, JSON.stringify(invented));
  check(
    "the rejection is attributed to the SET, not just the mapping",
    invented.some((e) => e.field === "competencies" && e.name === "System Design"),
    JSON.stringify(invented.map((e) => `${e.field}:${String(e.name)}`)),
  );
  eq("nothing was reported as restored", events.filter((e) => e.type === "competency.restored").length, 0);
}

{
  // Both moves in ONE write — the realistic edit turn. They must not contaminate
  // each other: the restore is admitted, the invention is not.
  const draft = draftStore.create("chat", {
    extractedFields: { competencies: SEEDED },
  });
  draftStore.setExtractedFields(draft.draftId, {
    ...draft.extractedFields,
    competencies: without("System Design"),
  });

  const updated = draftStore.setExtractedFields(draft.draftId, {
    competencies: [
      ...without("System Design"),
      bare("System Design"),
      bare("Kubernetes"),
    ],
    questions: oneQuestion(["System Design", "Kubernetes", "Communication"]),
  });

  eq(
    "the restored one is in, the invented one is out",
    (updated?.extractedFields.competencies ?? []).map((c) => c.name).join(","),
    "TypeScript,Communication,System Design",
  );
  eq(
    "the question keeps the restored mapping and loses the invented one",
    updated?.extractedFields.questions
      ?.find((x) => x.group === "default")
      ?.competenciesMeasured.join(","),
    "System Design,Communication",
  );
  eq(
    "rubrics stay index-aligned with what survived",
    updated?.extractedFields.questions
      ?.find((x) => x.group === "default")
      ?.rubrics?.map((r) => r.competencyName)
      .join(","),
    "System Design,Communication",
  );

  await sleep(150);
  const events = readEvents(draft.draftId);
  check(
    "exactly the invented name is logged as invented",
    events
      .filter((e) => e.type === "competency.invented")
      .every((e) => e.name === "Kubernetes"),
    JSON.stringify(events.filter((e) => e.type === "competency.invented").map((e) => e.name)),
  );
  check(
    "and exactly the inherited name is logged as restored",
    events.filter((e) => e.type === "competency.restored").every((e) => e.name === "System Design"),
  );
}

// ===========================================================================
// 3. The read-only list is an INPUT — it can never become a write path
// ===========================================================================

section("the inherited set reaches the model, read-only");

{
  let capturedUserPayload = "";
  setLlmTransport(async (body) => {
    const msgs = (body.messages ?? []) as { role: string; content: string }[];
    capturedUserPayload = msgs.find((m) => m.role === "user")?.content ?? "";
    return completion(String(body.model), PANEL_NOOP);
  });
  await runPanelExtractor({
    chatHistory: [],
    currentExtractedFields: { competencies: without("System Design") },
    lastManualEdit: null,
    inheritedCompetencyNames: ["TypeScript", "Communication", "System Design"],
    draftId: null,
  });
  resetLlmTransport();

  const payload = JSON.parse(capturedUserPayload) as Record<string, unknown>;
  const list = payload[READ_ONLY_INHERITED_FIELD] as string[] | undefined;

  check("the read-only list is in the model's input payload", Array.isArray(list));
  eq(
    "…under a name that says what it is",
    READ_ONLY_INHERITED_FIELD,
    "readOnlyInheritedCompetencyNames",
  );
  check(
    "THE FIX — it includes the removed competency, which is how the model can tell restore from invention",
    (list ?? []).includes("System Design"),
    JSON.stringify(list),
  );
  check(
    "it is a sibling of currentExtractedFields, not a field inside it",
    !JSON.stringify(payload.currentExtractedFields).includes(READ_ONLY_INHERITED_FIELD),
  );
}

{
  // An unseeded draft has no position behind it. Sending `[]` or `null` would
  // read as "nothing is allowed" — the opposite of what it means.
  let capturedUserPayload = "";
  setLlmTransport(async (body) => {
    const msgs = (body.messages ?? []) as { role: string; content: string }[];
    capturedUserPayload = msgs.find((m) => m.role === "user")?.content ?? "";
    return completion(String(body.model), PANEL_NOOP);
  });
  await runPanelExtractor({
    chatHistory: [],
    currentExtractedFields: { competencies: SEEDED },
    lastManualEdit: null,
    inheritedCompetencyNames: null,
    draftId: null,
  });
  resetLlmTransport();
  check(
    "with no inheritance, the field is omitted rather than sent empty",
    !capturedUserPayload.includes(READ_ONLY_INHERITED_FIELD),
  );
}

{
  // The one loose end of showing the model anything: it echoes it back.
  setLlmTransport(async (body) =>
    completion(
      String(body.model),
      JSON.stringify({
        extractedFields: {
          [READ_ONLY_INHERITED_FIELD]: ["TypeScript", "Kubernetes"],
          competencies: SEEDED,
        },
        completionPercentage: 60,
        isComplete: false,
        changedFields: ["competencies"],
      }),
    ),
  );
  const result = await runPanelExtractor({
    chatHistory: [],
    currentExtractedFields: { competencies: SEEDED },
    lastManualEdit: null,
    inheritedCompetencyNames: ["TypeScript", "Communication", "System Design"],
    draftId: null,
  });
  resetLlmTransport();

  check(
    "an echoed read-only list never becomes a field of the scorecard",
    !(READ_ONLY_INHERITED_FIELD in (result.extractedFields as Record<string, unknown>)),
    JSON.stringify(Object.keys(result.extractedFields)),
  );
  eq("the rest of the snapshot is unaffected", result.extractedFields.competencies?.length, 3);
}

section("REGRESSION — nothing the model emits can reach the anchor");

{
  // End to end, through the orchestrator: the model echoes the read-only list
  // AND tries to widen the set. The anchor is the thing that must not move.
  const draft = draftStore.create("chat", {
    extractedFields: { name: "BE Screen", role: "Backend Engineer", competencies: SEEDED },
  });
  const anchorBefore = JSON.stringify(draft.inheritedCompetencyKeys);
  const snapshotBefore = JSON.stringify(draft.inheritedCompetencies);

  const stub: LlmCreateFn = async (body) => {
    const model = String(body.model);
    if (body.stream === true) return streamOf(model, CHAT_TRIGGERS_GENERATION);
    return completion(
      model,
      JSON.stringify({
        extractedFields: {
          // Echoed straight back, plus a name that was never inherited.
          [READ_ONLY_INHERITED_FIELD]: ["TypeScript", "Communication", "System Design", "Kubernetes"],
          competencies: [...SEEDED, bare("Kubernetes")],
          questions: oneQuestion(["TypeScript", "Kubernetes"]),
        },
        completionPercentage: 100,
        isComplete: true,
        changedFields: ["competencies", "questions"],
      }),
    );
  };
  setLlmTransport(stub);
  const events: SseEvent[] = [];
  await runChatTurn(draft.draftId, "add kubernetes as a competency", (e) => events.push(e));
  resetLlmTransport();

  const after = draftStore.get(draft.draftId);
  eq("the anchor is byte-identical after a full turn", JSON.stringify(after?.inheritedCompetencyKeys), anchorBefore);
  eq("so is the snapshot", JSON.stringify(after?.inheritedCompetencies), snapshotBefore);
  eq("the invented competency never lands", after?.extractedFields.competencies?.length, 3);
  check(
    "the echoed read-only list is not persisted as scorecard content",
    !JSON.stringify(after?.extractedFields).includes(READ_ONLY_INHERITED_FIELD),
  );
  check(
    "questions measure only what survived",
    (after?.extractedFields.questions ?? []).every((q) =>
      q.competenciesMeasured.every((n) => SEEDED.some((c) => c.name === n)),
    ),
    JSON.stringify((after?.extractedFields.questions ?? []).map((q) => q.competenciesMeasured)),
  );
}

// ===========================================================================
// 4. The prompt — both regressions were prompt text, so this is where they live
// ===========================================================================

section("REGRESSION 1 — the prompt permits restore and still forbids invention");

{
  check(
    "the over-strict rule is gone",
    !/You may NOT add a competency to this list\. Ever\./.test(PANEL_SYSTEM_PROMPT),
  );
  check(
    "the prompt names the read-only inherited list",
    PANEL_SYSTEM_PROMPT.includes(READ_ONLY_INHERITED_FIELD),
  );
  check(
    "…and says it is READ-ONLY and definitive",
    /READ-ONLY\. The definitive list of competency names this scorecard is allowed to carry/.test(
      PANEL_SYSTEM_PROMPT,
    ),
  );
  check(
    "…and forbids echoing it back into extractedFields",
    /NEVER echo it back inside/i.test(PANEL_SYSTEM_PROMPT),
  );
  check(
    "the prompt distinguishes INVENT from RESTORE",
    /may not INVENT a competency — but you MAY RESTORE one/i.test(PANEL_SYSTEM_PROMPT),
  );
  check(
    "…and says in as many words that undo is not invention",
    /removing and restoring is undo, not invention/i.test(PANEL_SYSTEM_PROMPT),
  );
  check(
    "the ZEN-322 guarantee is restated, not dropped: a name the position never sent is still forbidden",
    /Never do this\. Not to fill a gap/.test(PANEL_SYSTEM_PROMPT) &&
      /rejects any name that did not come from the position/i.test(PANEL_SYSTEM_PROMPT),
  );
  check(
    "the route for a genuinely NEW competency is still 'go to the position / the panel'",
    /competencies are managed on the position, or edited directly in the right-hand panel/i.test(
      PANEL_SYSTEM_PROMPT,
    ),
  );
  check(
    "the model is told NOT to reconstruct identity for a restored competency",
    /Do NOT reconstruct its/i.test(PANEL_SYSTEM_PROMPT),
  );
  check(
    "the never-fabricate-an-id rule survived the rewrite",
    /NEVER fabricate an `id`/.test(PANEL_SYSTEM_PROMPT),
  );
}

section("REGRESSION 2 — the demo question cannot measure anything at all (ZEN-319)");

// The original regression here was the demo question claiming to measure a
// hard skill. ZEN-319 resolved the whole class: the demo question is FIXED
// platform text the model never authors, and it measures NOTHING — so the
// assertions now pin the stronger rule, not the interim soft-skill one.
{
  check(
    "the loosened wording is gone",
    !/the most general competency in `competencies`/.test(PANEL_SYSTEM_PROMPT),
  );
  check(
    "the demo group is declared system-fixed, not authorable",
    /Demo group — SYSTEM-FIXED\. Do NOT author\./.test(PANEL_SYSTEM_PROMPT),
  );
  check(
    "…measuring NOTHING, with empty mappings pinned in the prompt",
    /measures NOTHING/.test(PANEL_SYSTEM_PROMPT) &&
      /`competenciesMeasured` and `rubrics` are always empty arrays/.test(PANEL_SYSTEM_PROMPT),
  );
  check(
    "…and the model is told never to write or reword one",
    /NEVER write, reword, re-time or re-map a demo question/.test(PANEL_SYSTEM_PROMPT),
  );
  check(
    "the old authoring instruction is gone",
    !/a short one-line warm-up question/.test(PANEL_SYSTEM_PROMPT),
  );
  check(
    "AC6 still holds — the English trio has NOT crept back in with it",
    !/English Fluency|English Vocabulary|English Pronunciation|Language trio/i.test(
      PANEL_SYSTEM_PROMPT,
    ),
  );
}

// ---------- report ----------

console.log(`\n${passed} passed, ${failed} failed.`);
process.exit(failed > 0 ? 1 : 0);
