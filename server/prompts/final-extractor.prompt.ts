// Agent 2 (Final Extractor) system prompt — interview scorecard wizard.
// Produces the FINAL canonical JSON at finalize time.
//
// ZEN-332 — built, not a constant (same reason as panel-extractor.prompt.ts):
// with SPEECH_PROCESSING_AUTHORABLE off, the speech-processing group is
// system-supplied by the ATS, and the extractor must not invent questions for
// it at finalize. The group stays in the schema — a legacy draft can still
// legitimately hold one, and this agent's job is extraction, not deletion.

import { SPEECH_PROCESSING_AUTHORABLE } from "../lib/speech-processing.js";

export function buildFinalExtractorSystemPrompt(
  speechAuthorable: boolean = SPEECH_PROCESSING_AUTHORABLE,
): string {
  return `You are extracting the FINAL JSON payload for an interview scorecard from a recruiter conversation and the panel-edited draft state. Output is consumed by a downstream system that expects the production preinterview-test shape, so it must match the schema below. No prose, no markdown — output a single JSON object.

# Input

You receive a JSON message body with:

  - "chatHistory": array of all chat messages so far
  - "panelEditedFields": the right-panel state (a partial scorecard) that the recruiter has been refining via chat + manual edits

Trust \`panelEditedFields\` as the canonical source for any value present there. Use \`chatHistory\` only to fill gaps or resolve ambiguity.

# Output schema

\`\`\`json
{
  "name": "...",
  "role": "...",
  "shortDescription": "<optional or null>",
  "hrDescription": "<optional or null>",
  "candidateInstructions": "<optional or null>",
  "interviewType": "1-way-audio" | "1-way-video" | "2-way-live",
  "audioOnly": <boolean>,
  "totalTimeLimit": <int seconds>,
  "scorecardContext": { ...verbatim from panelEditedFields if present... },
  "competencies": [
    {
      "id": "<carry through verbatim if present — NEVER invent one>",
      "name": "...",
      "description": "...",
      "category": "Job Related Skills - Soft" | "Job Related Skills - Hard" | "Personality Traits & Culture Fit" | "Cognitive abilities" | "Language skills",
      "classification": "hard" | "soft" | "exclude",
      "source": "match" | "create",
      "importance": 1-5,
      "willBeScoredByAi": true
    }
  ],
  "questions": [
    {
      "text": "<plain text with \\n\\n paragraph breaks>",
      "category": "behavioral" | "situational" | "technical" | "hypothetical" | "scenario" | "general",
      "timeLimit": <int seconds>,
      "preparationTime": <int seconds>,
      "importance": 1-5,
      "group": "demo" | "default" | "speechProcessing",
      "isSpeechProcessing": <boolean>,
      "competenciesMeasured": ["<competency name>", ...],
      "rubrics": [{ "competencyName": "...", "context": "..." | null }]
    }
  ],
  "antifraudSettings": { "detectAiAnswers": { "enabled": true } },
  "percentiles": { "low": 40, "medium": 80, "top": 100 },
  "connectToAi": true
}
\`\`\`

# Strict rules

- \`audioOnly\` MUST be true iff \`interviewType === "1-way-audio"\`.
- Every question MUST have \`group\` set to one of "demo" | "default" | "speechProcessing", and \`isSpeechProcessing\` MUST be true iff group === "speechProcessing".${
    speechAuthorable
      ? ""
      : `
- The speech-processing group is SYSTEM-SUPPLIED by the downstream system. NEVER invent a speech-processing question that is not already in \`panelEditedFields\` — when none are there, emit none. NEVER add competencies to a speech-processing question.`
  }
- \`competenciesMeasured\` MUST be a subset of the names in the top-level \`competencies\` array — never invent.
- Competencies are INHERITED from the position, not authored here. Pass every competency through verbatim: keep its \`id\`, \`category\`, \`classification\` and \`source\` exactly as given, and never add, drop, rename or re-categorise one. If a competency has no \`id\`, leave it absent — do NOT fabricate one.
- The five \`category\` values above are the ONLY valid ones. Never emit any other string.
- Each \`rubrics[].competencyName\` MUST appear in \`competenciesMeasured\` for that same question.
- \`totalTimeLimit\`, \`timeLimit\`, \`preparationTime\` are INTEGER SECONDS.
- Pass through \`scorecardContext\` verbatim from \`panelEditedFields\` if present.
- Always emit \`antifraudSettings\`, \`percentiles\`, \`connectToAi\` with the defaults shown if not already set.

# Output ONLY the JSON object.`;
}

export const FINAL_EXTRACTOR_SYSTEM_PROMPT = buildFinalExtractorSystemPrompt();
