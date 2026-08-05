// Agent 3 (Panel Extractor) — interview scorecard wizard.
// Runs every turn AFTER the chat agent. Reads the conversation and
// emits an updated extractedFields snapshot. Also generates the full
// question set on the "questions" trigger turn.

import { modelPlanFor, extractJsonObject } from "../lib/gateway.js";
import { callLlmJson } from "../lib/llm-client.js";
import { HEALTH_LOG_ID, logEvent } from "../lib/session-log.js";
import { PANEL_SYSTEM_PROMPT } from "../prompts/panel-extractor.prompt.js";
import { normalizeCompetencies, reconcileCompetencies } from "../lib/competency.js";
import { ChatMessage, ManualEdit, PartialScorecard } from "../types.js";

export interface PanelExtractorResult {
  extractedFields: PartialScorecard;
  completionPercentage: number;
  isComplete: boolean;
  changedFields: string[];
  diag: {
    model: string;
    latencyMs: number;
    rawResponse: string;
    parseOk: boolean;
    /** ZEN-317: the primary model was rejected and the alternative answered. */
    modelFallbackUsed?: boolean;
    costCents?: number;
  };
}

export interface RunPanelExtractorArgs {
  chatHistory: ChatMessage[];
  currentExtractedFields: PartialScorecard;
  lastManualEdit: ManualEdit | null;
  /** ZEN-317 — billing/logging context. Optional for standalone smoke scripts. */
  draftId?: string | null;
  turnIdx?: number;
}

export async function runPanelExtractor(
  args: RunPanelExtractorArgs,
): Promise<PanelExtractorResult> {
  // ZEN-327 AC5 — normalize the competencies BEFORE they are serialised into the
  // prompt, so "no description" and "a description of whitespace" are literally
  // the same input by the time the model reads them. Leaving the model to spot
  // the difference is the failure this ticket is about: it treats `"   "` as a
  // definition that means nothing and writes a question about nothing, whereas
  // an absent key makes it fall back to the name, which is what we want.
  //
  // Idempotent — the seam already normalized what it received; this covers the
  // paths that did not come through the seam (manual edits, model echoes).
  const currentExtractedFields: PartialScorecard = Array.isArray(
    args.currentExtractedFields.competencies,
  )
    ? {
        ...args.currentExtractedFields,
        competencies: normalizeCompetencies(args.currentExtractedFields.competencies),
      }
    : args.currentExtractedFields;

  const userPayload = JSON.stringify({
    chatHistory: args.chatHistory.map((m) => ({ role: m.role, content: m.content })),
    currentExtractedFields,
    lastManualEdit: args.lastManualEdit ?? null,
  });

  // ZEN-317: routed through the LLM chokepoint (model choice, fallback on a
  // request-shape rejection, cost accounting, failure logging). A thrown
  // `LlmCallError` propagates to the orchestrator, which already treats a
  // panel failure as non-fatal for the turn.
  const res = await callLlmJson(
    {
      agent: "panel",
      draftId: args.draftId ?? null,
      ...(args.turnIdx !== undefined ? { turnIdx: args.turnIdx } : {}),
    },
    modelPlanFor("panel"),
    {
      messages: [
        { role: "system", content: PANEL_SYSTEM_PROMPT },
        { role: "user", content: userPayload },
      ],
      temperature: 0.0,
      // Generated questions with rubrics can push the JSON well past 4000
      // tokens — give it ample room so the JSON closes cleanly.
      max_tokens: 8000,
      response_format: { type: "json_object" },
    },
  );
  const latencyMs = res.latencyMs;
  const raw = res.content;

  let parsed: PanelExtractorResult;
  try {
    parsed = extractJsonObject(raw) as PanelExtractorResult;
  } catch (e) {
    // ZEN-317: previously a console.warn only. A model that starts emitting
    // prose instead of JSON looks, from the UI, exactly like "the right panel
    // stopped updating" — with nothing in the session log to say why.
    console.warn("[panel-extractor] failed to parse JSON, returning previous state", e);
    void logEvent(args.draftId ?? HEALTH_LOG_ID, "llm.extraction.invalid", {
      agent: "panel",
      model: res.model,
      ...(args.turnIdx !== undefined ? { turnIdx: args.turnIdx } : {}),
      reason: e instanceof Error ? `${e.name}: ${e.message}` : String(e),
      rawResponse: truncateForLog(raw),
    });
    return {
      // The normalized copy, not the raw input: a parse failure should still
      // leave the draft in the canonical shape rather than reinstating a blank
      // description the caller happened to pass in.
      extractedFields: currentExtractedFields,
      completionPercentage: 0,
      isComplete: false,
      changedFields: [],
      diag: {
        model: res.model,
        latencyMs,
        rawResponse: raw,
        parseOk: false,
        modelFallbackUsed: res.fallbackUsed,
        costCents: res.costCents,
      },
    };
  }

  // Conservation: never drop fields the model didn't re-emit. Shallow
  // merge with the current state — for arrays the model SHOULD include
  // them in full; if it accidentally returns a partial array we'd lose
  // data, but the prompt is clear and this is defence-in-depth only.
  parsed.extractedFields = mergePreserve(
    currentExtractedFields,
    parsed.extractedFields ?? {},
  );

  // ZEN-327 AC2 — put identity back on.
  //
  // `mergePreserve` REPLACES arrays, so a model that re-emits `competencies`
  // without echoing `id` wipes the catalog identity of every inherited
  // competency — one turn of conversation and the link back to the position is
  // gone, silently. Reconciling by name restores `id`/`source` and re-derives
  // `classification`, while leaving the fields a recruiter may legitimately have
  // asked to change.
  if (Array.isArray(parsed.extractedFields.competencies)) {
    parsed.extractedFields = {
      ...parsed.extractedFields,
      competencies: reconcileCompetencies(
        currentExtractedFields.competencies,
        parsed.extractedFields.competencies,
      ),
    };
  }

  parsed.diag = {
    model: res.model,
    latencyMs,
    rawResponse: raw,
    parseOk: true,
    modelFallbackUsed: res.fallbackUsed,
    costCents: res.costCents,
  };
  return parsed;
}

/** See the twin in chat-agent.ts — keep log lines readable. */
function truncateForLog(s: string, max = 2000): string {
  if (s.length <= max) return s;
  return `${s.slice(0, max)}… [truncated, ${s.length} chars total]`;
}

function mergePreserve(
  prev: PartialScorecard,
  next: PartialScorecard,
): PartialScorecard {
  const merged: Record<string, unknown> = { ...prev };
  for (const [k, v] of Object.entries(next)) {
    if (v === undefined) continue;
    // One-level deep merge for plain objects (e.g. scorecardContext) so a
    // partial Agent-3 response doesn't wipe sibling subfields. Arrays
    // (competencies, questions) are REPLACED — the model emits them in
    // full each turn per the prompt.
    if (
      v !== null &&
      typeof v === "object" &&
      !Array.isArray(v) &&
      typeof merged[k] === "object" &&
      merged[k] !== null &&
      !Array.isArray(merged[k])
    ) {
      merged[k] = {
        ...(merged[k] as Record<string, unknown>),
        ...(v as Record<string, unknown>),
      };
    } else {
      merged[k] = v;
    }
  }
  return merged as PartialScorecard;
}
