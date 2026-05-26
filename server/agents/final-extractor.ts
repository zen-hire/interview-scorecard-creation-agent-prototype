// Agent 2 (Final Extractor) — interview scorecard wizard.
// Runs ONCE on POST /api/finalize. Produces the canonical JSON.
//
// V1 simplification: no strict schema validation pass (scorecard schema
// will be added later). We do one LLM call, parse, normalize, and
// return. If parsing fails we return an error.

import { gateway, MODELS, extractJsonObject } from "../lib/gateway.js";
import { FINAL_EXTRACTOR_SYSTEM_PROMPT } from "../prompts/final-extractor.prompt.js";
import { ChatMessage, PartialScorecard, ScorecardOutput } from "../types.js";
import { normalizeFinal } from "../lib/normalize-final.js";

export interface RunFinalExtractorArgs {
  chatHistory: ChatMessage[];
  panelEditedFields: PartialScorecard;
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

  const t0 = Date.now();
  const raw = await callFinal(messages);
  const latencyMs = Date.now() - t0;

  const parsed = safeParse(raw);
  if (!parsed) {
    return {
      ok: false,
      errors: ["Final extractor did not return parseable JSON"],
      diag: { model: MODELS.final, attempts: [{ raw, parseOk: false, latencyMs }] },
    };
  }

  const normalized = normalizeFinal(parsed) as ScorecardOutput;
  return {
    ok: true,
    json: normalized,
    diag: { model: MODELS.final, attempts: [{ raw, parseOk: true, latencyMs }] },
  };
}

async function callFinal(
  messages: Array<{ role: "system" | "user" | "assistant"; content: string }>,
): Promise<string> {
  const res = await gateway.chat.completions.create({
    model: MODELS.final,
    messages,
    temperature: 0.0,
    max_tokens: 8000, // scorecard JSON with questions + rubrics can be long
    response_format: { type: "json_object" },
  });
  return res.choices?.[0]?.message?.content ?? "";
}

function safeParse(raw: string): unknown | null {
  if (!raw || raw.trim().length === 0) return null;
  try {
    return extractJsonObject(raw);
  } catch {
    return null;
  }
}
