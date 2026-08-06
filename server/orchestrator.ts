// SPEC.md §4 Phase 3, §5 — the brain. Coordinates Agents 1, 2, 3.
// Each per-turn invocation runs Agent 1 (Chat) and then Agent 3 (Panel).
// Finalize runs Agent 2 (Final Extractor).

import { draftStore } from "./draft-store.js";
import { buildStateRecap } from "./lib/state-recap.js";
import { runChatAgent } from "./agents/chat-agent.js";
import { runPanelExtractor } from "./agents/panel-extractor.js";
import { runFinalExtractor } from "./agents/final-extractor.js";
import { logEvent } from "./lib/session-log.js";
import { tryApplyChip } from "./lib/chip-applier.js";
import { enforceTimeBudget, BudgetEnforcementResult } from "./lib/time-budget.js";
import {
  asLlmCallError,
  LlmErrorCode,
  normalizeLlmError,
  SseErrorAgent,
} from "./lib/llm-errors.js";
import { toAtsSaveScorecardPayload } from "./lib/ats-payload.js";
import { resolveInheritedSet } from "./lib/competency.js";
import { enforceDemoQuestion } from "./lib/demo-question.js";
import {
  claimsChangeInPastTense,
  computeTurnDiff,
  renderTurnDiff,
} from "./lib/turn-diff.js";
import { DraftState, PartialScorecard } from "./types.js";

/**
 * ZEN-319 — insert/pin the fixed demo question BEFORE the time-budget clamp
 * runs, so the clamp arithmetic sees the true question set (the server-
 * supplied demo consumes budget like any other question). The draft-store
 * chokepoint still re-enforces it afterwards as the guarantee; this just
 * feeds the clamp honest numbers.
 */
function withDemoQuestion(fields: PartialScorecard): PartialScorecard {
  if (fields.questions === undefined) return fields;
  const demo = enforceDemoQuestion(fields.questions);
  return demo.changed ? { ...fields, questions: demo.questions } : fields;
}

export type SseEvent =
  | { type: "delta"; delta: string }
  | { type: "user-saved" }
  | { type: "chat-meta"; payload: ChatMeta }
  | { type: "panel-meta"; payload: PanelMeta }
  // Emitted right before the auto-fire Agent 3 pass kicks off, so the
  // client can show a "drafting…" overlay on the right panel while the
  // 5-10s generation runs. Next panel-meta clears the overlay.
  | { type: "panel-generating"; payload: { status: string } }
  | { type: "done" }
  | SseErrorEvent;

/**
 * ZEN-317 — the SSE `error` event, and a cross-repo contract.
 *
 * The position app relays our chat stream to the browser BYTE FOR BYTE
 * (`interview-service-client.ts` `relayChat()`), so this shape is what its chat
 * UI receives. Treat changes to it as a breaking API change, not a refactor.
 *
 * `message` keeps its old name and its old position so nothing that already
 * renders it breaks — what changed is its CONTENT. It used to be the raw SDK
 * string ("Chat agent failed: 400 status code (no body)"), which the recruiter
 * read as "I did something wrong". It is now a plain-language sentence that is
 * always safe to render verbatim: no HTTP status, no SDK wrapper text, no
 * stack, no provider body. Those go to the session log only.
 *
 * The three new fields let the UI do something useful instead of just printing:
 *   `code`      — switch on the failure class (stable machine string)
 *   `retryable` — whether to offer a retry button at all
 *   `agent`     — which of the three agents died
 */
export interface SseErrorEvent {
  type: "error";
  message: string;
  code: LlmErrorCode;
  retryable: boolean;
  agent: SseErrorAgent;
}

// Fired immediately when Agent 1 finishes — carries the chip metadata so the
// reply buttons can render as soon as the bot is done talking, without
// waiting for Agent 3.
export interface ChatMeta {
  quickReplies: string[];
  quickRepliesMode: "single" | "multi";
  nextField: string;
  assistantMessageIndex: number;
}

// Fired when Agent 3 (panel extractor) finishes — carries the right-panel
// updates. Lags chat-meta by however long Agent 3 takes after Agent 1.
export interface PanelMeta {
  extractedFields: DraftState["extractedFields"];
  completionPercentage: number;
  isComplete: boolean;
}

/**
 * ZEN-317 — log the time-budget clamp (AC6).
 *
 * `enforceTimeBudget()` already computes exactly the payload the ticket asks
 * for; it was just being printed to the console and thrown away, so a scorecard
 * that came back with a question silently deleted left no record of why. This
 * only wires the existing `diag` into the session log — the enforcer's
 * arithmetic is untouched.
 */
function logTimeBudget(
  draftId: string,
  budgetCheck: BudgetEnforcementResult,
  ctx: { turnIdx: number; pass: "post-user" | "autofire" },
): void {
  if (!budgetCheck.diag.enforced) return;
  const d = budgetCheck.diag;
  console.log(
    `[orchestrator] time-budget enforced (${ctx.pass} pass): ${d.initialSumSeconds}s → ${d.finalSumSeconds}s vs budget ${d.budgetSeconds}s (${d.shrinks} shrinks, ${d.droppedCount} dropped)`,
  );
  void logEvent(draftId, "timebudget.clamped", {
    draftId,
    turnIdx: ctx.turnIdx,
    pass: ctx.pass,
    budget: d.budgetSeconds,
    initialSum: d.initialSumSeconds,
    finalSum: d.finalSumSeconds,
    shrinks: d.shrinks,
    dropped: d.droppedCount,
    droppedSummary: d.droppedSummary,
  });
}

/**
 * ZEN-322 (restore) — the read-only inherited names handed to the panel agent.
 *
 * Resolved fresh on each pass rather than cached, because the recruiter can add
 * a competency by hand mid-turn and the anchor learns it immediately; a stale
 * list would tell the model that the recruiter's own addition is not allowed.
 *
 * `null` for an unseeded draft — no position, so nothing to be definitive about.
 */
function inheritedNamesFor(draft: DraftState): string[] | null {
  const resolved = resolveInheritedSet(
    draft.inheritedCompetencyKeys,
    draft.inheritedCompetencies,
    draft.extractedFields.competencies,
  );
  return resolved ? resolved.map((c) => c.name) : null;
}

export async function runChatTurn(
  draftId: string,
  userMessage: string,
  emit: (e: SseEvent) => void,
): Promise<void> {
  const draft = draftStore.get(draftId);
  if (!draft) {
    // Not an agent failure, but the SSE error contract has no non-agent bucket
    // — attribute it to the surface it happened on (the chat turn) and use the
    // generic code. Not retryable: the same draft id will be missing next time.
    emit({
      type: "error",
      message:
        "We couldn't find this draft. Please start a new scorecard — nothing you've done since is lost.",
      code: "unknown",
      retryable: false,
      agent: "chat",
    });
    emit({ type: "done" });
    return;
  }

  const turnIdx = draft.chatHistory.filter((m) => m.role === "user").length + 1;

  // 1. Persist user message.
  draftStore.appendMessage(draftId, {
    role: "user",
    content: userMessage,
    timestamp: new Date().toISOString(),
  });
  void logEvent(draftId, "user-message", { turnIdx, content: userMessage });
  emit({ type: "user-saved" });

  const draftAfterUser = draftStore.get(draftId)!;

  // 2. Extraction phase — deterministic chip applier first, LLM fallback.
  //
  // Earlier iterations of this orchestrator kicked Agent 3 off in PARALLEL
  // with Agent 1 to save ~1.5–2s per turn. That produced a structural race
  // condition (S-Bus / "stale read"): the state-recap fed to Agent 1 was
  // built from extractedFields as of the END of the PREVIOUS turn, so when
  // the user's current message already answered the recap's "next field"
  // (e.g. user clicks "Full-time" chip in response to the employmentType
  // question), Agent 1 dutifully re-asked the same question because its
  // recap still said the field was missing. Agent 3 would then extract the
  // value, but only AFTER Agent 1's reply had already been streamed.
  //
  // Serializing makes the recap correct by construction. Every production
  // form-filling platform (Dialogflow CX, Rasa, OpenAI Assistants tool
  // loop) follows the same extract→update-state→respond order — parallel
  // is only safe when the parallel branches write disjoint state, which
  // is not the case here (both agents conceptually mutate `extractedFields`).
  //
  // To claw back the latency cost on chip-click turns (~80% of turns), we
  // try a deterministic chip applier first: if the user's message exactly
  // matches a chip the bot offered AND the field is one we can apply
  // deterministically, we skip Agent 3 entirely. Free-text, multi-select,
  // and meta-chips fall through to the LLM path.
  let draftAfterPanel = draftAfterUser;
  const prevAssistant =
    [...draftAfterUser.chatHistory].reverse().find((m) => m.role === "assistant") ??
    null;
  const chipApplied = tryApplyChip({
    userMessage,
    prevAssistantMsg: prevAssistant,
    currentFields: draftAfterUser.extractedFields,
  });

  if (chipApplied) {
    // Fast path: deterministic update, no LLM call.
    draftAfterPanel = draftStore.setExtractedFields(
      draftId,
      chipApplied.extractedFields,
    )!;
    console.log(
      "[orchestrator] chip applier hit, completion=" +
        draftAfterPanel.completionPercentage +
        "%",
    );
    void logEvent(draftId, "agent3-response", {
      turnIdx,
      extractedFields: draftAfterPanel.extractedFields,
      completionPercentage: draftAfterPanel.completionPercentage,
      isComplete: draftAfterPanel.isComplete,
      changedFields: chipApplied.changedFields,
      model: "chip-applier",
      latencyMs: 0,
      rawResponse: "(deterministic chip-applier fast-path)",
      parseOk: true,
    });
    void logEvent(draftId, "extracted-fields-after-turn", {
      turnIdx,
      extractedFields: draftAfterPanel.extractedFields,
      serverCompletionPercentage: draftAfterPanel.completionPercentage,
      isComplete: draftAfterPanel.isComplete,
    });
  } else if (
    scorecardLooksGenerated(draftAfterUser.extractedFields) &&
    !looksLikeEditIntent(userMessage)
  ) {
    // Fast-skip path: the scorecard is already fully drafted AND the
    // user's message contains no edit-intent keywords (add / remove /
    // change / etc.) — it's just conversational chat ("looks good",
    // "thanks", "what about X?"). Running Agent 3 on Sonnet would burn
    // ~18s returning empty changedFields. Skip it; Agent 1 still runs
    // and replies naturally.
    console.log(
      "[orchestrator] skipping Agent 3 — scorecard generated, no edit intent in user message",
    );
    void logEvent(draftId, "agent3-response", {
      turnIdx,
      skipped: true,
      reason: "scorecard-generated-no-edit-intent",
      model: "skip",
      latencyMs: 0,
      rawResponse: "(skipped — no edit intent)",
      parseOk: true,
      changedFields: [],
    });
  } else {
    // Slow path: run the LLM panel extractor (Agent 3).
    let panelResult: Awaited<ReturnType<typeof runPanelExtractor>> | null = null;
    try {
      panelResult = await runPanelExtractor({
        chatHistory: draftAfterUser.chatHistory,
        currentExtractedFields: draftAfterUser.extractedFields,
        lastManualEdit: draftAfterUser.lastManualEdit ?? null,
        inheritedCompetencyNames: inheritedNamesFor(draftAfterUser),
        draftId,
        turnIdx,
      });
    } catch (e) {
      // ZEN-317: the chokepoint has already written the full
      // `llm.call.failed` record (agent, model, status, provider body,
      // latency). This line keeps the legacy `error` event for session-replay
      // continuity, but no longer has to carry the diagnosis itself.
      const n = asLlmCallError(e)?.normalized ??
        normalizeLlmError(e, { agent: "panel", model: "unknown" });
      console.error(`[orchestrator] panel extractor failed (${n.kind})`);
      void logEvent(draftId, "error", {
        turnIdx,
        stage: "agent3",
        code: n.code,
        detail: `${n.kind}: ${n.model}${n.status !== null ? ` status ${n.status}` : ""}`,
      });
      // Fall through — Agent 1 will run with stale state-recap. Bad turn,
      // but better than no reply at all. Deliberately NOT surfaced to the UI:
      // the turn still produces a chat reply, so an error bubble here would
      // claim a failure the recruiter can't see and can't act on.
    }
    if (panelResult) {
      console.log(
        "[orchestrator] panel extractor done, completion=" +
          panelResult.completionPercentage +
          "%",
      );
      // Deterministic time-budget enforcement — Sonnet drifts past
      // totalTimeLimit on edits; clamp it here so the right panel always
      // shows a sum-of-durations within budget.
      const budgetCheck = enforceTimeBudget(withDemoQuestion(panelResult.extractedFields));
      logTimeBudget(draftId, budgetCheck, { turnIdx, pass: "post-user" });
      void logEvent(draftId, "agent3-response", {
        turnIdx,
        extractedFields: budgetCheck.fields,
        completionPercentage: panelResult.completionPercentage,
        isComplete: panelResult.isComplete,
        changedFields: panelResult.changedFields,
        timeBudget: budgetCheck.diag,
        ...panelResult.diag,
      });
      draftAfterPanel = draftStore.setExtractedFields(
        draftId,
        budgetCheck.fields,
      )!;
      void logEvent(draftId, "extracted-fields-after-turn", {
        turnIdx,
        extractedFields: draftAfterPanel.extractedFields,
        serverCompletionPercentage: draftAfterPanel.completionPercentage,
        isComplete: draftAfterPanel.isComplete,
      });
    }
  }

  // 3. Emit panel-meta NOW, before the chat reply streams. The right pane
  // updates first, giving the user a visual ack that the system heard
  // them; then the bot's text types out.
  emit({
    type: "panel-meta",
    payload: {
      extractedFields: draftAfterPanel.extractedFields,
      completionPercentage: draftAfterPanel.completionPercentage,
      isComplete: draftAfterPanel.isComplete,
    },
  });

  // 4. Build state-recap from the FRESH state (post-Agent-3 merge).
  //
  // ZEN-331 AC4/AC7 — once the scorecard exists, the recap carries THIS
  // TURN'S ACTUAL CHANGES, computed from state, and the chat prompt binds the
  // agent to report only from that block. Scoped to post-generation turns on
  // purpose: before generation the turns capture basics (name, role…), which
  // the competency/question diff cannot see, and a "NOTHING changed" banner
  // over a captured name would itself be a lie.
  const editPhase = scorecardLooksGenerated(draftAfterUser.extractedFields);
  const turnDiff = editPhase
    ? computeTurnDiff(
        draftAfterUser.extractedFields,
        draftAfterPanel.extractedFields,
      )
    : null;
  const stateRecap = buildStateRecap(
    draftAfterPanel,
    turnDiff ? renderTurnDiff(turnDiff) : null,
  );
  void logEvent(draftId, "state-recap", { turnIdx, stateRecap });

  // 5. Run Agent 1 (Chat agent, streaming) with an honest, current recap.
  let chatResult;
  try {
    chatResult = await runChatAgent({
      stateRecap,
      chatHistory: draftAfterPanel.chatHistory,
      onDelta: (d) => emit({ type: "delta", delta: d }),
      draftId,
      turnIdx,
    });
  } catch (e) {
    // ZEN-317. Two things happen here that did not before.
    //
    // 1. The error is NORMALIZED rather than stringified. The cause-chain walk
    //    that used to be inlined in this block now lives in lib/llm-errors.ts
    //    and runs for all three agents; the chokepoint has already written the
    //    full `llm.call.failed` record with agent, model, status and provider
    //    body. What reaches the recruiter is a plain sentence — never the SDK's
    //    "400 status code (no body)", which taught them nothing and taught us
    //    nothing either.
    //
    // 2. The user's message is ROLLED BACK. This turn is dead; without the
    //    rollback the draft keeps a user message that never got a reply, and
    //    the recruiter's retry appends the same text a SECOND time — so the
    //    model sees it twice and the transcript shows it twice. Rolling it
    //    back makes a failed turn a true no-op on chat history, which is what
    //    "retry loses nothing" has to mean. Panel extraction from earlier in
    //    this turn is deliberately KEPT: it is real information the recruiter
    //    can see in the right panel, and re-running it on retry is harmless.
    const n =
      asLlmCallError(e)?.normalized ??
      normalizeLlmError(e, { agent: "chat", model: "unknown" });
    console.error(`[orchestrator] chat agent failed (${n.kind}) — turn rolled back`);
    void logEvent(draftId, "error", {
      turnIdx,
      stage: "agent1",
      code: n.code,
      retryable: n.retryable,
      detail: n.detail,
    });

    const rollback = draftStore.removeLastMessageIfMatches(draftId, {
      role: "user",
      content: userMessage,
    });
    if (!rollback.removed) {
      // Not fatal, but worth knowing: it means something else appended to the
      // history mid-turn, so a retry WILL duplicate the message.
      console.warn(
        "[orchestrator] could not roll back the failed turn's user message — history changed underneath us",
      );
    }
    void logEvent(draftId, "error", {
      turnIdx,
      stage: "agent1-rollback",
      userMessageRolledBack: rollback.removed,
    });

    emit({
      type: "error",
      message: n.userMessage,
      code: n.code,
      retryable: n.retryable,
      agent: "chat",
    });
    emit({ type: "done" });
    return;
  }
  void logEvent(draftId, "agent1-response", {
    turnIdx,
    text: chatResult.text,
    meta: chatResult.meta,
    ...chatResult.diag,
  });

  // ZEN-331 AC4 — the mismatch guard. The panel changed nothing this turn,
  // yet the reply claims a change in the past tense: the exact live failure
  // ("System Design is back in the mix" over a no-op). Warn-level defect
  // signal — the prompt should make this unreachable; the log tells us when
  // it isn't.
  if (turnDiff?.isEmpty && claimsChangeInPastTense(chatResult.text)) {
    console.warn(
      "[orchestrator] chat reply claims a change but the panel made none — see chat.change.reported_mismatch",
    );
    void logEvent(draftId, "chat.change.reported_mismatch", {
      draftId,
      turnIdx,
      claimed: chatResult.text.slice(0, 300),
      actual: "no panel change this turn",
    });
  }

  // 6. Persist assistant message.
  const assistantMsg = {
    role: "assistant" as const,
    content: chatResult.text,
    quickReplies: chatResult.meta.quickReplies,
    quickRepliesMode: chatResult.meta.quickRepliesMode,
    nextField: chatResult.meta.nextField,
    timestamp: new Date().toISOString(),
  };
  draftStore.appendMessage(draftId, assistantMsg);
  const draftAfterAssistant = draftStore.get(draftId)!;
  const assistantMessageIndex = draftAfterAssistant.chatHistory.length - 1;

  // 7. Emit chat-meta.
  emit({
    type: "chat-meta",
    payload: {
      quickReplies: chatResult.meta.quickReplies,
      quickRepliesMode: chatResult.meta.quickRepliesMode,
      nextField: chatResult.meta.nextField,
      assistantMessageIndex,
    },
  });

  // 8. Auto-fire Agent 3 a SECOND time if the chat agent just emitted a
  // trigger turn. Two cases that warrant an inline second pass:
  //   - "questions" + scorecard not yet generated → full scorecard draft
  //   - "addQuestion.finalize" → append one new question (sub-flow end)
  // Without this, the user would have to send another message to make
  // Agent 3 actually do the work after the bot announced it.
  const isInitialGenerationTrigger =
    chatResult.meta.nextField === "questions" &&
    !scorecardLooksGenerated(draftAfterAssistant.extractedFields);
  const isAddQuestionFinalizeTrigger =
    chatResult.meta.nextField === "addQuestion.finalize";
  // ZEN-368 — record the ask step actually firing (Flow A's defining turn).
  if (
    chatResult.meta.nextField === "competencies" &&
    draftAfterAssistant.entry === "test-library"
  ) {
    void logEvent(draftId, "flowA.competencies.asked", {
      draftId,
      roleContext: typeof draftAfterAssistant.extractedFields.role === "string" &&
        draftAfterAssistant.extractedFields.role.trim().length > 0,
    });
  }

  if (isInitialGenerationTrigger || isAddQuestionFinalizeTrigger) {
    // ZEN-322 AC5 — the competency gate, checked before a single token is spent.
    const gate = checkCompetencyGate(draftAfterAssistant);
    if (gate.refuse) {
      emit({
        type: "error",
        message:
          draftAfterAssistant.entry === "test-library"
            ? // ZEN-368 AC6 — Flow A cannot generate on an empty set, but the
              // copy must send the recruiter to the PICK step, not to a
              // position that does not exist.
              "I can't draft the questions yet — first pick which competencies this test should measure (or create new ones) in the picker under the chat."
            : "I can't draft this scorecard yet — it arrived without any competencies. " +
              "Competencies come from the position, so please add them there and start the scorecard again.",
        // Not an LLM failure, and the SSE contract has no non-agent bucket — so
        // it follows the same convention the missing-draft case above already
        // uses: the generic code, attributed to the surface it happened on.
        // Growing `LlmErrorCode` for this would change a pinned cross-repo
        // contract to describe something that is not an LLM error at all.
        code: "unknown",
        retryable: false,
        agent: "panel",
      });
      emit({ type: "done" });
      return;
    }
    emit({ type: "panel-generating", payload: { status: "drafting" } });
    let genResult: Awaited<ReturnType<typeof runPanelExtractor>> | null = null;
    try {
      genResult = await runPanelExtractor({
        // Pass the assistant message we just appended (with nextField=questions)
        // so the panel extractor recognizes the trigger.
        chatHistory: draftAfterAssistant.chatHistory,
        currentExtractedFields: draftAfterAssistant.extractedFields,
        lastManualEdit: draftAfterAssistant.lastManualEdit ?? null,
        inheritedCompetencyNames: inheritedNamesFor(draftAfterAssistant),
        draftId,
        turnIdx,
      });
    } catch (e) {
      // As above: the chokepoint owns the diagnosis; this keeps the legacy
      // replay event. Still non-fatal — the chat reply already streamed.
      const n =
        asLlmCallError(e)?.normalized ??
        normalizeLlmError(e, { agent: "panel", model: "unknown" });
      console.error(`[orchestrator] auto-fire panel extractor failed (${n.kind})`);
      void logEvent(draftId, "error", {
        turnIdx,
        stage: "agent3-autofire",
        code: n.code,
        detail: `${n.kind}: ${n.model}${n.status !== null ? ` status ${n.status}` : ""}`,
      });
    }
    if (genResult) {
      console.log(
        "[orchestrator] auto-fire panel done, completion=" +
          genResult.completionPercentage +
          "%",
      );
      // Same deterministic time-budget clamp as the post-user pass.
      // Sonnet's INITIAL generation is the most common offender — it
      // picks 90+60 per default question regardless of budget.
      const budgetCheck = enforceTimeBudget(withDemoQuestion(genResult.extractedFields));
      logTimeBudget(draftId, budgetCheck, { turnIdx, pass: "autofire" });
      void logEvent(draftId, "agent3-response", {
        turnIdx,
        autofire: true,
        extractedFields: budgetCheck.fields,
        completionPercentage: genResult.completionPercentage,
        isComplete: genResult.isComplete,
        changedFields: genResult.changedFields,
        timeBudget: budgetCheck.diag,
        ...genResult.diag,
      });
      const updated = draftStore.setExtractedFields(
        draftId,
        budgetCheck.fields,
      )!;
      void logEvent(draftId, "extracted-fields-after-turn", {
        turnIdx,
        autofire: true,
        extractedFields: updated.extractedFields,
        serverCompletionPercentage: updated.completionPercentage,
        isComplete: updated.isComplete,
      });
      emit({
        type: "panel-meta",
        payload: {
          extractedFields: updated.extractedFields,
          completionPercentage: updated.completionPercentage,
          isComplete: updated.isComplete,
        },
      });
    } else {
      // Generation failed. Tell the client to stop showing the loading
      // overlay so it doesn't hang forever — emit a panel-meta with the
      // existing state.
      emit({
        type: "panel-meta",
        payload: {
          extractedFields: draftAfterAssistant.extractedFields,
          completionPercentage: draftAfterAssistant.completionPercentage,
          isComplete: draftAfterAssistant.isComplete,
        },
      });
    }
  }

  emit({ type: "done" });
}

/**
 * ZEN-322 AC5 — decide whether scorecard generation may proceed.
 *
 * The prototype used to invent competencies from the role name and interview
 * type. It must not: competencies are the position's, and a scorecard that
 * measures a set nobody chose is worse than no scorecard, because it looks
 * finished. So when they are missing, the two ways a draft can be born get
 * genuinely different answers:
 *
 *   - SEEDED but with no competencies → REFUSE. The recruiter came from a
 *     position, so competencies were supposed to arrive and did not. Falling
 *     back to role-name invention here would paper over a real upstream
 *     breakage with plausible-looking output — the failure mode that is hardest
 *     to ever notice. In the real flow a recruiter always arrives from a
 *     position, so this should never fire in practice; if it does, something
 *     upstream is broken and saying so is the whole point.
 *
 *   - NOT SEEDED at all → allow, but WARN. There is no position to inherit
 *     from, so refusing would break this repo's own smoke and canned-scenario
 *     tests and the standalone client for no safety gain. The warning is what
 *     keeps it from being silent.
 */
function checkCompetencyGate(draft: DraftState): { refuse: boolean } {
  const seeded = draft.seeded === true;
  // ZEN-368 AC6 — a test-library draft is ANCHORED like a seeded one (the
  // anchor starts empty and the recruiter's picks fill it), and it refuses to
  // generate on an empty set for the same reason: falling back to invention
  // would produce a scorecard measuring what a model guessed, which is worse
  // than no scorecard because it looks finished. "Empty" here is a NORMAL
  // state (the recruiter simply hasn't picked yet — the ask step precedes
  // generation in the ask order), so the refusal gates generation, not entry.
  const anchored = seeded || draft.entry === "test-library";
  const anchor = draft.inheritedCompetencyKeys;

  // On an anchored draft the ANCHOR decides, not `extractedFields.competencies`.
  // Reading the live array here is what let the refusal be bypassed: it fired on
  // turn 2, the model authored four competencies on turn 3, and by turn 4 the
  // array was non-empty so the gate cheerfully stood down — using the model's
  // own invention as proof that inheritance had happened.
  const hasCompetencies =
    anchored && anchor !== undefined
      ? anchor.length > 0
      : Array.isArray(draft.extractedFields.competencies) &&
        draft.extractedFields.competencies.some(
          (c) => typeof c?.name === "string" && c.name.trim().length > 0,
        );
  if (hasCompetencies) return { refuse: false };

  console.warn(
    `[orchestrator] generation attempted with no competencies (seeded=${seeded}, entry=${draft.entry ?? "bare"})` +
      (anchored ? " — refusing" : " — allowing, bare draft"),
  );
  void logEvent(draft.draftId, "competencies.missing", {
    draftId: draft.draftId,
    seeded,
    entry: draft.entry ?? null,
    refused: anchored,
  });
  return { refuse: anchored };
}

// Heuristic: has Agent 3 already produced a full scorecard? Used to avoid
// re-firing the auto-generation on every "questions" trigger (e.g. when
// the user asks the bot to regenerate, we DO want to re-fire; when the
// recap re-issues the trigger after a manual edit, we don't).
function scorecardLooksGenerated(fields: PartialScorecard): boolean {
  const competencies = (fields as Record<string, unknown>).competencies;
  const questions = (fields as Record<string, unknown>).questions;
  const hasCompetencies = Array.isArray(competencies) && competencies.length > 0;
  const hasQuestions = Array.isArray(questions) && questions.length > 0;
  return hasCompetencies && hasQuestions;
}

// Heuristic: does the user's message look like they want to EDIT the
// scorecard? Used by the orchestrator to skip the (now-expensive Sonnet)
// Agent 3 call on routine conversational replies once the scorecard is
// fully generated. Conservative — when in doubt, return true so we don't
// silently drop a real edit request.
//
// Keywords are matched against word boundaries (case-insensitive) so
// "added" matches but "ladder" doesn't.
const EDIT_INTENT_REGEX = /\b(add|added|adding|remove|removed|removing|delete|deleting|change|changing|swap|swapping|replace|replacing|make|making|update|updating|edit|editing|drop|dropping|insert|inserting|tweak|tweaking|adjust|adjusting|fix|fixing|redo|redoing|regenerate|regen|more|another|fewer|less|shorter|longer|broader|narrower|different|else|instead|ask|question|questions|include|including|cover|covering|rename|remap|reword|rephrase|want|wanna)\b/i;
function looksLikeEditIntent(userMessage: string): boolean {
  if (!userMessage || userMessage.trim().length === 0) return false;
  return EDIT_INTENT_REGEX.test(userMessage);
}

export async function finalizeDraft(draftId: string) {
  const draft = draftStore.get(draftId);
  if (!draft) {
    return { ok: false as const, status: 404, errors: ["Draft not found"] };
  }
  if (!draft.isComplete) {
    return {
      ok: false as const,
      status: 400,
      errors: [
        `Cannot finalize: ${
          7 - Math.round((draft.completionPercentage / 100) * 7)
        } required field(s) still missing.`,
      ],
    };
  }

  void logEvent(draftId, "finalize-request", {
    panelEditedFields: draft.extractedFields,
    chatTurnCount: draft.chatHistory.filter((m) => m.role === "user").length,
  });

  // ZEN-317: the final extractor can now throw a normalized `LlmCallError`
  // (gateway down, model rejected our request, draft over its cost cap). It
  // could always throw in practice — but nothing caught it, and Express 4 does
  // not catch async route errors, so a finalize failure left the request
  // hanging with no response and no log line. Now it answers with the same
  // structured code/retryable/message vocabulary the SSE stream uses.
  let result: Awaited<ReturnType<typeof runFinalExtractor>>;
  try {
    result = await runFinalExtractor({
      chatHistory: draft.chatHistory,
      panelEditedFields: draft.extractedFields,
      draftId,
    });
  } catch (e) {
    const n =
      asLlmCallError(e)?.normalized ??
      normalizeLlmError(e, { agent: "final", model: "unknown" });
    void logEvent(draftId, "finalize-response", {
      ok: false,
      code: n.code,
      retryable: n.retryable,
      detail: n.detail,
    });
    return {
      ok: false as const,
      // 402 would be more precise for the cost cap, but the client only
      // distinguishes "worked / didn't"; the machine-readable answer is `code`.
      status: 503,
      errors: [n.userMessage],
      code: n.code,
      retryable: n.retryable,
      agent: "final" as const,
    };
  }

  void logEvent(draftId, "finalize-response", {
    ok: result.ok,
    ...(result.ok ? { json: result.json } : { errors: result.errors, rawJson: result.rawJson }),
    ...result.diag,
  });

  if (!result.ok) {
    return { ok: false as const, status: 422, errors: result.errors };
  }

  return {
    ok: true as const,
    status: 200,
    positionId: `pos_${draft.draftId.slice(0, 8)}`,
    finalJson: result.json,
    // ZEN-323 — the body Phase B actually POSTs to the ATS's save door
    // (the fixed-up SaveScorecardTestDto; see lib/ats-payload.ts and
    // docs/ats-contract-gaps.md). `finalJson` stays the internal working
    // shape the UIs render; this is the wire artifact.
    atsPayload: toAtsSaveScorecardPayload(result.json, { draftId }),
  };
}
