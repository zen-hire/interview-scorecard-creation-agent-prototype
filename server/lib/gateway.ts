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
  chat: process.env.CHAT_MODEL ?? "gpt-4.1",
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
  jobDescription: process.env.JD_MODEL ?? "gpt-4.1",
} as const;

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
