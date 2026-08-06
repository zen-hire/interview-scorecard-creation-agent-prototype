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
  /**
   * ZEN-322 (restore) — the names the scorecard is allowed to carry, shown to
   * the model READ-ONLY. See `READ_ONLY_INHERITED_FIELD` for why it is shown at
   * all and what stops it becoming a write path.
   *
   * `null` / omitted on an unseeded draft, which has no position behind it and
   * therefore no inherited set to be definitive about.
   */
  inheritedCompetencyNames?: string[] | null;
  /** ZEN-317 — billing/logging context. Optional for standalone smoke scripts. */
  draftId?: string | null;
  turnIdx?: number;
}

/**
 * ZEN-322 (restore) — the payload key carrying the inherited names.
 *
 * WHY THE MODEL IS SHOWN THE SET AT ALL. The guard rejects names that were never
 * inherited, but the anchor never SHRINKS — so a competency the position sent and
 * the recruiter later removed is still allowed back. The model could not tell
 * those two cases apart: both look like "a name that is not in
 * `currentExtractedFields.competencies`". Told only "never add", it never tried,
 * and a restore request did nothing at all. Given the list, restoring is a
 * deliberate move against a known set instead of a guess.
 *
 * WHY IT IS STILL NOT A WRITE PATH. Showing is not writing. The anchor and its
 * snapshot live on the draft and are written in exactly two places — seed time
 * and a recruiter's PATCH — neither of which a model can reach. What the model
 * returns goes through `draftStore.setExtractedFields`, which never touches
 * either. The one loose end is the model ECHOING this key back inside
 * `extractedFields`, where it would be persisted and then served to the position
 * as if it were scorecard content; that is stripped below rather than argued
 * about in the prompt.
 */
export const READ_ONLY_INHERITED_FIELD = "readOnlyInheritedCompetencyNames";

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
    // Omitted entirely rather than sent as `null` on an unseeded draft: an empty
    // or null "definitive list" reads as "nothing is allowed", which is the
    // opposite of what an unseeded draft means.
    ...(Array.isArray(args.inheritedCompetencyNames)
      ? { [READ_ONLY_INHERITED_FIELD]: args.inheritedCompetencyNames }
      : {}),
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

  // The read-only list is INPUT, not scorecard content. A model that echoes it
  // back inside `extractedFields` would have it merged in, persisted, and handed
  // to the final extractor and the position as if it were a field of the
  // scorecard. Dropped here, before the merge, so it cannot become one — the
  // prompt says not to echo it, and this is what makes that true.
  if (parsed?.extractedFields && typeof parsed.extractedFields === "object") {
    delete (parsed.extractedFields as Record<string, unknown>)[READ_ONLY_INHERITED_FIELD];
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
