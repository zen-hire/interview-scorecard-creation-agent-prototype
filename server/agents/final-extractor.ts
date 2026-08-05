// Agent 2 (Final Extractor) — interview scorecard wizard.
// Runs ONCE on POST /api/finalize. Produces the canonical JSON.
//
// V1 simplification: no strict schema validation pass (scorecard schema
// will be added later). We do one LLM call, parse, normalize, and
// return. If parsing fails we return an error.

import { modelPlanFor, extractJsonObject } from "../lib/gateway.js";
import { callLlmJson } from "../lib/llm-client.js";
import { HEALTH_LOG_ID, logEvent } from "../lib/session-log.js";
import { FINAL_EXTRACTOR_SYSTEM_PROMPT } from "../prompts/final-extractor.prompt.js";
import { ChatMessage, PartialScorecard, ScorecardOutput } from "../types.js";
import { normalizeFinal } from "../lib/normalize-final.js";

export interface RunFinalExtractorArgs {
  chatHistory: ChatMessage[];
  panelEditedFields: PartialScorecard;
  /** ZEN-317 — billing/logging context. Optional for standalone smoke scripts. */
  draftId?: string | null;
}

export interface FinalAttemptDiag {
  raw: string;
  parseOk: boolean;
  latencyMs: number;
}

export interface FinalExtractorResult {
  ok: true;
  json: ScorecardOutput;
  diag: { model: string; attempts: FinalAttemptDiag[] };
}

export interface FinalExtractorError {
  ok: false;
  errors: string[];
  rawJson?: unknown;
  diag: { model: string; attempts: FinalAttemptDiag[] };
}

export async function runFinalExtractor(
  args: RunFinalExtractorArgs,
): Promise<FinalExtractorResult | FinalExtractorError> {
  const userPayload = JSON.stringify({
    chatHistory: args.chatHistory.map((m) => ({ role: m.role, content: m.content })),
    panelEditedFields: args.panelEditedFields,
  });

  const messages = [
    { role: "system" as const, content: FINAL_EXTRACTOR_SYSTEM_PROMPT },
    { role: "user" as const, content: userPayload },
  ];

  // ZEN-317: routed through the LLM chokepoint. A thrown `LlmCallError` reaches
  // `finalizeDraft`, which now catches it and returns a structured error to the
  // client instead of leaving the request hanging on an unhandled rejection.
  const res = await callLlmJson(
    { agent: "final", draftId: args.draftId ?? null },
    modelPlanFor("final"),
    {
      messages,
      temperature: 0.0,
      max_tokens: 8000, // scorecard JSON with questions + rubrics can be long
      response_format: { type: "json_object" },
    },
  );
  const raw = res.content;
  const latencyMs = res.latencyMs;

  const parsed = safeParse(raw, {
    draftId: args.draftId ?? null,
    model: res.model,
  });
  if (!parsed) {
    return {
      ok: false,
      errors: ["Final extractor did not return parseable JSON"],
      diag: { model: res.model, attempts: [{ raw, parseOk: false, latencyMs }] },
    };
  }

  const normalized = normalizeFinal(parsed) as ScorecardOutput;
  return {
    ok: true,
    json: normalized,
    diag: { model: res.model, attempts: [{ raw, parseOk: true, latencyMs }] },
  };
}

/**
 * ZEN-317: this used to be a bare `catch {}` that discarded the error object
 * entirely — the single worst line in the repo for diagnosability, because a
 * finalize that returned "did not return parseable JSON" gave no clue whether
 * the model had emitted prose, a truncated object, or nothing at all.
 */
function safeParse(
  raw: string,
  ctx: { draftId: string | null; model: string },
): unknown | null {
  if (!raw || raw.trim().length === 0) {
    void logEvent(ctx.draftId ?? HEALTH_LOG_ID, "llm.extraction.invalid", {
      agent: "final",
      model: ctx.model,
      reason: "empty response body",
      rawResponse: "",
    });
    return null;
  }
  try {
    return extractJsonObject(raw);
  } catch (e) {
    console.warn("[final-extractor] failed to parse JSON response", e);
    void logEvent(ctx.draftId ?? HEALTH_LOG_ID, "llm.extraction.invalid", {
      agent: "final",
      model: ctx.model,
      reason: e instanceof Error ? `${e.name}: ${e.message}` : String(e),
      rawResponse: truncateForLog(raw),
    });
    return null;
  }
}

/** See the twin in chat-agent.ts — keep log lines readable. */
function truncateForLog(s: string, max = 2000): string {
  if (s.length <= max) return s;
  return `${s.slice(0, max)}… [truncated, ${s.length} chars total]`;
}
