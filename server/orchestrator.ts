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
import { enforceTimeBudget } from "./lib/time-budget.js";
import { DraftState, PartialScorecard } from "./types.js";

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
  | { type: "error"; message: string };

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

export async function runChatTurn(
  draftId: string,
  userMessage: string,
  emit: (e: SseEvent) => void,
): Promise<void> {
  const draft = draftStore.get(draftId);
  if (!draft) {
    emit({ type: "error", message: `Draft not found: ${draftId}` });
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
      });
    } catch (e) {
      console.error("[orchestrator] panel extractor failed", e);
      void logEvent(draftId, "error", {
        turnIdx,
        stage: "agent3",
        detail: e instanceof Error ? `${e.name}: ${e.message}` : String(e),
      });
      // Fall through — Agent 1 will run with stale state-recap. Bad turn,
      // but better than no reply at all.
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
      const budgetCheck = enforceTimeBudget(panelResult.extractedFields);
      if (budgetCheck.diag.enforced) {
        console.log(
          `[orchestrator] time-budget enforced (post-user pass): ${budgetCheck.diag.initialSumSeconds}s → ${budgetCheck.diag.finalSumSeconds}s vs budget ${budgetCheck.diag.budgetSeconds}s (${budgetCheck.diag.shrinks} shrinks, ${budgetCheck.diag.droppedCount} dropped)`,
        );
      }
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
  const stateRecap = buildStateRecap(draftAfterPanel);
  void logEvent(draftId, "state-recap", { turnIdx, stateRecap });

  // 5. Run Agent 1 (Chat agent, streaming) with an honest, current recap.
  let chatResult;
  try {
    chatResult = await runChatAgent({
      stateRecap,
      chatHistory: draftAfterPanel.chatHistory,
      onDelta: (d) => emit({ type: "delta", delta: d }),
    });
  } catch (e) {
    // The OpenAI SDK wraps the real error inside `.cause` (and sometimes
    // `.cause.cause`) when it converts a fetch failure into the generic
    // APIConnectionError "Connection error.". Surface the full chain so
    // we can actually diagnose what's wrong (TLS handshake, DNS, 5xx
    // body, etc.) instead of staring at the wrapper message.
    function walkCauses(err: unknown): string {
      const parts: string[] = [];
      let cur: any = err;
      let depth = 0;
      while (cur && depth < 5) {
        const name = (cur && cur.name) ?? "?";
        const msg = (cur && cur.message) ?? String(cur);
        const code = cur?.code ? ` code=${cur.code}` : "";
        const status = cur?.status ? ` status=${cur.status}` : "";
        const errno = cur?.errno ? ` errno=${cur.errno}` : "";
        parts.push(`  [${depth}] ${name}: ${msg}${code}${status}${errno}`);
        cur = cur?.cause;
        depth++;
      }
      return parts.join("\n");
    }
    const detail =
      e instanceof Error
        ? `${e.name}: ${e.message}\n--- cause chain ---\n${walkCauses(e)}\n--- stack ---\n${e.stack ?? ""}`
        : String(e);
    console.error("[orchestrator] chat agent failed:\n" + detail);
    void logEvent(draftId, "error", { turnIdx, stage: "agent1", detail });
    emit({
      type: "error",
      message:
        e instanceof Error
          ? `Chat agent failed: ${e.message}`
          : "Chat agent failed.",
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
  if (isInitialGenerationTrigger || isAddQuestionFinalizeTrigger) {
    emit({ type: "panel-generating", payload: { status: "drafting" } });
    let genResult: Awaited<ReturnType<typeof runPanelExtractor>> | null = null;
    try {
      genResult = await runPanelExtractor({
        // Pass the assistant message we just appended (with nextField=questions)
        // so the panel extractor recognizes the trigger.
        chatHistory: draftAfterAssistant.chatHistory,
        currentExtractedFields: draftAfterAssistant.extractedFields,
        lastManualEdit: draftAfterAssistant.lastManualEdit ?? null,
      });
    } catch (e) {
      console.error("[orchestrator] auto-fire panel extractor failed", e);
      void logEvent(draftId, "error", {
        turnIdx,
        stage: "agent3-autofire",
        detail: e instanceof Error ? `${e.name}: ${e.message}` : String(e),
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
      const budgetCheck = enforceTimeBudget(genResult.extractedFields);
      if (budgetCheck.diag.enforced) {
        console.log(
          `[orchestrator] time-budget enforced (autofire): ${budgetCheck.diag.initialSumSeconds}s → ${budgetCheck.diag.finalSumSeconds}s vs budget ${budgetCheck.diag.budgetSeconds}s (${budgetCheck.diag.shrinks} shrinks, ${budgetCheck.diag.droppedCount} dropped)`,
        );
      }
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

  const result = await runFinalExtractor({
    chatHistory: draft.chatHistory,
    panelEditedFields: draft.extractedFields,
  });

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
  };
}
