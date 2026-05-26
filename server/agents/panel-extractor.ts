// Agent 3 (Panel Extractor) — interview scorecard wizard.
// Runs every turn AFTER the chat agent. Reads the conversation and
// emits an updated extractedFields snapshot. Also generates the full
// question set on the "questions" trigger turn.

import { gateway, MODELS, extractJsonObject } from "../lib/gateway.js";
import { PANEL_SYSTEM_PROMPT } from "../prompts/panel-extractor.prompt.js";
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
  };
}

export interface RunPanelExtractorArgs {
  chatHistory: ChatMessage[];
  currentExtractedFields: PartialScorecard;
  lastManualEdit: ManualEdit | null;
}

export async function runPanelExtractor(
  args: RunPanelExtractorArgs,
): Promise<PanelExtractorResult> {
  const userPayload = JSON.stringify({
    chatHistory: args.chatHistory.map((m) => ({ role: m.role, content: m.content })),
    currentExtractedFields: args.currentExtractedFields,
    lastManualEdit: args.lastManualEdit ?? null,
  });

  const t0 = Date.now();
  const res = await gateway.chat.completions.create({
    model: MODELS.panel,
    messages: [
      { role: "system", content: PANEL_SYSTEM_PROMPT },
      { role: "user", content: userPayload },
    ],
    temperature: 0.0,
    // Generated questions with rubrics can push the JSON well past 4000
    // tokens — give it ample room so the JSON closes cleanly.
    max_tokens: 8000,
    response_format: { type: "json_object" },
  });
  const latencyMs = Date.now() - t0;

  const raw = res.choices?.[0]?.message?.content ?? "";
  let parsed: PanelExtractorResult;
  try {
    parsed = extractJsonObject(raw) as PanelExtractorResult;
  } catch (e) {
    console.warn("[panel-extractor] failed to parse JSON, returning previous state", e);
    return {
      extractedFields: args.currentExtractedFields,
      completionPercentage: 0,
      isComplete: false,
      changedFields: [],
      diag: { model: MODELS.panel, latencyMs, rawResponse: raw, parseOk: false },
    };
  }

  // Conservation: never drop fields the model didn't re-emit. Shallow
  // merge with the current state — for arrays the model SHOULD include
  // them in full; if it accidentally returns a partial array we'd lose
  // data, but the prompt is clear and this is defence-in-depth only.
  parsed.extractedFields = mergePreserve(
    args.currentExtractedFields,
    parsed.extractedFields ?? {},
  );

  parsed.diag = { model: MODELS.panel, latencyMs, rawResponse: raw, parseOk: true };
  return parsed;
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
