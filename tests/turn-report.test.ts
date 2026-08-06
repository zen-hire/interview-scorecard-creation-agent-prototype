// ZEN-331 unit + integration tests — truthful change reporting + the panel
// restore surface.
//
// NO NETWORK, NO API SPEND. Stubbed transport, free layer of run-all.
//
// What is under test:
//   AC4 — the chat agent is handed a deterministic "what actually changed"
//         block (turn-diff), and a no-change turn says NOTHING changed.
//   AC4 guard — a reply claiming a change over a no-op turn logs
//         chat.change.reported_mismatch (the live "System Design is back in
//         the mix" failure).
//   AC7 — the diff names the specific changes (competency, direction,
//         measured counts) so the recruiter can undo by hand.
//   AC1/AC2 adjacent — a panel re-add of an inherited competency logs
//         competency.restored with surface "panel" (the chat path logs
//         surface "chat"; asserted in competency-restore.test.ts).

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
  claimsChangeInPastTense,
  computeTurnDiff,
  renderTurnDiff,
} from "../server/lib/turn-diff.js";
import { buildStateRecap } from "../server/lib/state-recap.js";
import { CompetencyItem, PartialScorecard, QuestionItem } from "../server/types.js";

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

function comp(name: string): CompetencyItem {
  return {
    id: `md_${name.toLowerCase().replace(/\W+/g, "")}`,
    name,
    category: "Job Related Skills - Hard",
    classification: "hard",
    source: "match",
    importance: 3,
    willBeScoredByAi: true,
  };
}

function q(text: string, measured: string[], group: QuestionItem["group"] = "default"): QuestionItem {
  return {
    text,
    category: "scenario",
    timeLimit: 120,
    preparationTime: 90,
    importance: 5,
    group,
    isSpeechProcessing: false,
    competenciesMeasured: measured,
    rubrics: measured.map((n) => ({ competencyName: n, context: null })),
  };
}

const GENERATED: PartialScorecard = {
  name: "BE Screen",
  role: "Backend Engineer",
  interviewType: "1-way-audio",
  totalTimeLimit: 600,
  competencies: [comp("TypeScript"), comp("System Design"), comp("AWS")],
  questions: [
    q("Warm-up.", ["TypeScript"], "demo"),
    q("Design a rate limiter.", ["System Design", "AWS"]),
    q("Debug a slow endpoint.", ["TypeScript", "System Design"]),
  ],
};

// ===========================================================================
// 1. The diff itself (pure)
// ===========================================================================

section("AC4/AC7 — computeTurnDiff");

{
  const same = computeTurnDiff(GENERATED, GENERATED);
  eq("identical states → empty diff", same.isEmpty, true);
  check("empty diff renders the NOTHING-changed banner", renderTurnDiff(same).includes("NOTHING changed"));

  // System Design removed from the scorecard AND all questions.
  const after: PartialScorecard = {
    ...GENERATED,
    competencies: GENERATED.competencies!.filter((c) => c.name !== "System Design"),
    questions: GENERATED.questions!.map((x) => ({
      ...x,
      competenciesMeasured: (x.competenciesMeasured ?? []).filter(
        (n) => n !== "System Design",
      ),
    })),
  };
  const diff = computeTurnDiff(GENERATED, after);
  eq("the removal is seen", diff.competenciesRemoved.join(","), "System Design");
  eq("nothing was added", diff.competenciesAdded.length, 0);
  const sd = diff.measuredChanges.find((m) => m.name === "System Design");
  check("the mapping change is counted (2 → 0)", sd?.before === 2 && sd?.after === 0, JSON.stringify(diff.measuredChanges));
  const rendered = renderTurnDiff(diff);
  check("AC7 — the rendered block names the competency and the direction", /REMOVED from the scorecard: System Design/.test(rendered));
  check("…and the measured count change", /no longer measured on any question \(was on 2\)/.test(rendered));

  // Unmap-only (the AC6 scope): competency stays, mappings go.
  const unmapped = computeTurnDiff(GENERATED, {
    ...GENERATED,
    questions: after.questions,
  });
  eq("unmap-only: no membership change", unmapped.competenciesRemoved.length, 0);
  check(
    "unmap-only: the measured change is still reported",
    unmapped.measuredChanges.some((m) => m.name === "System Design" && m.after === 0),
  );
}

{
  eq("past-tense claim detector — hits the live failure", claimsChangeInPastTense("System Design is back in the mix — added and mapped where it fits best."), true);
  eq("…and stays quiet on a plain answer", claimsChangeInPastTense("Which competency do you mean — PostgreSQL or SQL?"), false);
}

// ===========================================================================
// 2. The recap carries the block
// ===========================================================================

section("the recap appends the turn-diff block last");

{
  const draft = draftStore.create("chat", { extractedFields: GENERATED });
  const recap = buildStateRecap(draft, renderTurnDiff(computeTurnDiff(GENERATED, GENERATED)));
  check("the block is present", recap.includes("This turn's ACTUAL panel changes"));
  check("…at the very end", recap.trimEnd().endsWith("NEVER claim an add/remove/update happened this turn."));
  const bare = buildStateRecap(draft);
  check("without a diff, no block (pre-generation turns)", !bare.includes("ACTUAL panel changes"));
}

// ===========================================================================
// 3. The mismatch guard fires on the live failure shape
// ===========================================================================

section("AC4 guard — claim over a no-op logs chat.change.reported_mismatch");

const LYING_REPLY = JSON.stringify({
  text: "System Design is back in the mix and mapped where it fits best.",
  quickReplies: [],
  quickRepliesMode: "single",
  nextField: "done",
});

async function* streamOf(model: string, text: string): AsyncGenerator<OpenAI.ChatCompletionChunk> {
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

const guardDraft = draftStore.create("chat", { extractedFields: GENERATED });

{
  // Panel pass: echo the state back UNCHANGED (a no-op); chat: claim success.
  const stub: LlmCreateFn = async (body) => {
    const model = String(body.model);
    if (body.stream === true) return streamOf(model, LYING_REPLY);
    return {
      id: "cmpl_test",
      object: "chat.completion",
      created: 0,
      model,
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: JSON.stringify({
              extractedFields: GENERATED,
              completionPercentage: 100,
              isComplete: true,
              changedFields: [],
            }),
            refusal: null,
          },
          finish_reason: "stop",
          logprobs: null,
        },
      ],
      usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
    } as OpenAI.ChatCompletion;
  };
  setLlmTransport(stub);
  const events: SseEvent[] = [];
  await runChatTurn(guardDraft.draftId, "re-add system design", (e) => events.push(e));
  resetLlmTransport();
  check("the turn completed", events.some((e) => e.type === "done"));
}

await sleep(150);

{
  const events = readEvents(guardDraft.draftId);
  const mismatch = events.filter((e) => e.type === "chat.change.reported_mismatch");
  eq("the mismatch was logged, once", mismatch.length, 1);
  check(
    "…carrying the claimed text",
    String(mismatch[0]?.claimed ?? "").includes("back in the mix"),
    JSON.stringify(mismatch[0]),
  );
}

// ===========================================================================
// 4. Panel re-add logs the restore with surface "panel"
// ===========================================================================

section("panel re-add — competency.restored, surface panel");

const restoreDraft = draftStore.create("chat", { extractedFields: GENERATED });

{
  const without = GENERATED.competencies!.filter((c) => c.name !== "AWS");
  draftStore.patchField(restoreDraft.draftId, "competencies", without);
  // …and the recruiter changes their mind: re-add AWS via the panel.
  draftStore.patchField(restoreDraft.draftId, "competencies", [
    ...without,
    comp("AWS"),
  ]);
  const after = draftStore.get(restoreDraft.draftId)!;
  eq(
    "AWS is back exactly once",
    (after.extractedFields.competencies ?? []).filter((c) => c.name === "AWS").length,
    1,
  );
}

await sleep(150);

{
  const events = readEvents(restoreDraft.draftId);
  const restored = events.filter(
    (e) => e.type === "competency.restored" && e.surface === "panel",
  );
  eq("the panel restore was logged", restored.length, 1);
  eq("…for AWS", restored[0]?.name, "AWS");
}

// ---------- summary ----------

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
