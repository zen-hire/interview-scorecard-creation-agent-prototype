// AssemblyAI LLM Gateway client — OpenAI-compatible.
// All three agents (Chat, Final Extractor, Panel Extractor) share this client.
// Auth: raw key in Authorization header (no "Bearer " prefix, per AssemblyAI docs).

import OpenAI from "openai";

const apiKey = process.env.ASSEMBLY_API_KEY;
const baseURL = process.env.ASSEMBLY_BASE_URL ?? "https://llm-gateway.assemblyai.com/v1";

if (!apiKey) {
  console.warn(
    "[gateway] ASSEMBLY_API_KEY is not set. Agents will fail until it is provided in .env.",
  );
}

export const gateway = new OpenAI({
  apiKey: apiKey ?? "missing",
  baseURL,
  // Override the SDK's default `Authorization: Bearer <key>` with the raw key
  // that the AssemblyAI LLM Gateway expects.
  defaultHeaders: {
    Authorization: apiKey ?? "",
  },
});

export const MODELS = {
  // ZEN-317: was `gpt-4.1`. On 2026-08-04 the gateway began rejecting
  // `response_format` for gpt-4.1 ("model gpt-4.1 does not support
  // response_format"), which breaks this agent outright — it depends on
  // strict json_schema mode. gpt-5.1 accepts the identical request,
  // streaming included, and is verified working. Before changing this, hit
  // `GET /api/health` — it probes each model with the exact request shape its
  // agent sends, which is the only check that would have caught the outage.
  chat: process.env.CHAT_MODEL ?? "gpt-5.1",
  // Sonnet for the panel extractor — this agent does the heavy
  // scorecard generation (7 competencies + 6 questions + scenarios +
  // ~12 per-(Q,C) rubrics in one shot). Haiku produced coherent output
  // but Sonnet writes meaningfully tighter scenarios and more specific
  // rubrics. Latency ~12s -> ~18s; mitigated by the orchestrator
  // skipping Agent 3 on no-edit-intent turns once the scorecard is
  // fully generated.
  panel: process.env.PANEL_MODEL ?? "claude-sonnet-4-6",
  final: process.env.FINAL_MODEL ?? "claude-sonnet-4-6",
  // Polished job-description generation for the confirm modal — not
  // currently used in the scorecard wizard (the JD generator is stubbed).
  // Moved off gpt-4.1 for the same reason as `chat` above.
  jobDescription: process.env.JD_MODEL ?? "gpt-5.1",
} as const;

/**
 * Per-agent alternative model, used when the PRIMARY rejects the request shape
 * (ZEN-317 AC3).
 *
 * WHY a second model rather than a retry: the 2026-08-04 outage was not
 * transient. The gateway stopped accepting `response_format` for one specific
 * model, permanently; retrying the same model would have failed forever, while
 * any of the models below would have worked on the first try. That is the only
 * failure class this list is for — `llm-client.ts` will not reach for a
 * fallback on a 5xx or a dropped socket, because a fallback that fires on an
 * outage hides the outage.
 *
 * Choosing the entries: each fallback is from a DIFFERENT model family than
 * its primary. A provider-side change that breaks `gpt-*` is unlikely to break
 * `claude-*` in the same minute, which is the whole point of having one.
 * Every model named here was verified against this gateway on 2026-08-04 with
 * the exact request shape its agent sends.
 *
 * Set the env var to an empty string to disable fallback for an agent.
 */
export const MODEL_FALLBACKS: Record<"chat" | "panel" | "final", string | null> = {
  // Chat needs strict `json_schema` + `stream: true`. Sonnet accepts both.
  chat: envFallback("CHAT_MODEL_FALLBACK", "claude-sonnet-4-6"),
  // Panel/final need `response_format: json_object` only. Haiku is the cheap,
  // fast alternative and is already proven in this repo (it was the panel
  // model before Sonnet).
  panel: envFallback("PANEL_MODEL_FALLBACK", "claude-haiku-4-5-20251001"),
  final: envFallback("FINAL_MODEL_FALLBACK", "gpt-5.1"),
};

function envFallback(varName: string, dflt: string): string | null {
  const raw = process.env[varName];
  if (raw === undefined) return dflt;
  const trimmed = raw.trim();
  return trimmed === "" ? null : trimmed;
}

/** Primary + alternative for one agent. */
export interface ModelPlan {
  agent: "chat" | "panel" | "final";
  primary: string;
  fallback: string | null;
}

export function modelPlanFor(agent: "chat" | "panel" | "final"): ModelPlan {
  const primary = MODELS[agent];
  const fallback = MODEL_FALLBACKS[agent];
  return {
    agent,
    primary,
    // A fallback identical to the primary is not a fallback. This happens the
    // moment someone pins CHAT_MODEL to the same value as CHAT_MODEL_FALLBACK.
    fallback: fallback && fallback !== primary ? fallback : null,
  };
}

// Try to recover a JSON object from text that may contain prose or code fences.
// Used as a fallback when an Anthropic model ignores response_format=json_object.
export function extractJsonObject(text: string): unknown {
  // Strip Markdown code fences.
  const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) {
    try {
      return JSON.parse(fenceMatch[1]!.trim());
    } catch {
      /* fall through */
    }
  }
  // First brace to matching last brace.
  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  if (first !== -1 && last !== -1 && last > first) {
    try {
      return JSON.parse(text.slice(first, last + 1));
    } catch {
      /* fall through */
    }
  }
  return JSON.parse(text);
}
