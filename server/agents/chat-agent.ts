// SPEC.md §9 — Agent 1 (Chat).
//
// Implementation note: this diverges from spec §9's `record_chat_meta` tool
// approach. We use OpenAI strict JSON Schema (response_format: json_schema)
// because the tool-call path lets the model emit only a tool call with no
// accompanying text on "thin" turns, leaving the bubble empty. Strict JSON
// schema makes `text` a required field — the model literally cannot skip it.
//
// Streaming: the model still streams tokens. We extract the `text` field
// incrementally via JsonTextStreamer so deltas reach the UI as fast as
// before. The remaining fields (quickReplies, mode, nextField) are parsed
// from the full JSON once the stream completes.

import { gateway, MODELS, extractJsonObject } from "../lib/gateway.js";
import {
  CHAT_SYSTEM_PROMPT,
  CHAT_RESPONSE_SCHEMA,
} from "../prompts/chat.prompt.js";
import { ChatMessage } from "../types.js";
import { JsonTextStreamer } from "../lib/json-text-streamer.js";

export interface ChatAgentMeta {
  quickReplies: string[];
  quickRepliesMode: "single" | "multi";
  nextField: string;
}

export interface ChatAgentResult {
  text: string;
  meta: ChatAgentMeta;
  diag: {
    model: string;
    latencyMs: number;
    chunks: number;
    textDeltaCount: number;
    rawResponse: string;
    fallbackUsed: boolean;
    requestMessages: { role: string; content: string }[];
  };
}

export interface RunChatAgentArgs {
  stateRecap: string;
  chatHistory: ChatMessage[];
  onDelta?: (delta: string) => void;
}

const FALLBACK_QUESTIONS: Record<string, string> = {
  name: "Got it. What's the job title?",
  hiringLimit: "Got it. How many people are you hiring for this role?",
  employmentType:
    "Is this full-time, part-time, contract, temporary, or an internship?",
  workingFrom: "On-site, remote, or hybrid?",
  location: "Which city will this role be based in?",
  industry: "What industry is this in — Tech, Healthcare, Finance…?",
  workExperience: "How many years of experience are required for this role?",
  education: "What's the minimum education level required?",
  skills: "And what are the key skills needed for this role?",
  salary:
    "Want to publish a salary range for this role, or keep it private?",
  licenses: "Any specific licenses or certifications required?",
  reportsTo: "Who will this person report to?",
  keyResponsibilities: "What are the key day-to-day responsibilities?",
  successCriteria: "What does success look like in this role at 6–12 months?",
  jobSummary: "Want a short 1–2 sentence summary for the job listing?",
  done: "All set — you can keep refining the pills, or hit Continue when ready.",
};

export async function runChatAgent(args: RunChatAgentArgs): Promise<ChatAgentResult> {
  const { stateRecap, chatHistory, onDelta } = args;

  // State-recap goes LAST (after chat history) so the model treats it as the
  // most recent system instruction. Previously the recap sat right after the
  // main prompt and the model would still follow the priority-order narrative
  // (step 8 education → step 9 skills) instead of the recap's "ask about
  // licenses" directive on JD-seeded flows where skills was already filled.
  const messages: { role: "system" | "user" | "assistant"; content: string }[] = [
    { role: "system", content: CHAT_SYSTEM_PROMPT },
    ...chatHistory.map((m) => ({ role: m.role, content: m.content })),
    { role: "system", content: stateRecap },
  ];

  const t0 = Date.now();
  const stream = await gateway.chat.completions.create({
    model: MODELS.chat,
    messages,
    response_format: CHAT_RESPONSE_SCHEMA,
    stream: true,
    temperature: 0.4,
    max_tokens: 800,
  });

  const streamer = new JsonTextStreamer();
  let rawResponse = "";
  let chunkCount = 0;
  let textDeltaCount = 0;

  for await (const chunk of stream) {
    chunkCount++;
    const delta = chunk.choices?.[0]?.delta?.content;
    if (typeof delta !== "string" || delta.length === 0) continue;
    rawResponse += delta;
    const newText = streamer.feed(delta);
    if (newText.length > 0) {
      textDeltaCount++;
      onDelta?.(newText);
    }
  }

  // Parse the full JSON for meta fields.
  let meta: ChatAgentMeta = {
    quickReplies: [],
    quickRepliesMode: "single",
    nextField: "name",
  };
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = extractJsonObject(rawResponse) as Record<string, unknown>;
    meta = {
      quickReplies: Array.isArray(parsed.quickReplies)
        ? (parsed.quickReplies as string[])
        : [],
      quickRepliesMode:
        parsed.quickRepliesMode === "multi" ? "multi" : "single",
      nextField:
        typeof parsed.nextField === "string"
          ? (parsed.nextField as string)
          : "name",
    };
  } catch (e) {
    console.warn("[chat-agent] failed to parse final JSON response", e);
  }

  // Prefer the streamed text; fall back to the parsed JSON's `text` field if
  // the streamer didn't capture it (shouldn't happen with strict mode).
  let finalText = streamer.fullText.trim();
  if (finalText.length === 0 && parsed && typeof parsed.text === "string") {
    finalText = (parsed.text as string).trim();
    if (finalText.length > 0) onDelta?.(finalText);
  }

  // Defence-in-depth: if somehow still empty, synthesize from nextField.
  let fallbackUsed = false;
  if (finalText.length === 0) {
    finalText = FALLBACK_QUESTIONS[meta.nextField] ?? "Got it. What's next?";
    fallbackUsed = true;
    onDelta?.(finalText);
    console.warn(
      `[chat-agent] empty text — synthesized fallback for nextField=${meta.nextField}`,
    );
  }

  return {
    text: finalText,
    meta,
    diag: {
      model: MODELS.chat,
      latencyMs: Date.now() - t0,
      chunks: chunkCount,
      textDeltaCount,
      rawResponse,
      fallbackUsed,
      requestMessages: messages,
    },
  };
}
