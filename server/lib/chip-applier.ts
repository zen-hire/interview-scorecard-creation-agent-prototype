// Deterministic fast-path for chip-click turns in the scorecard wizard.
// When the user clicks a chip the bot offered on the previous turn, we
// know the field and the value canonically — running an LLM at that
// point is wasted. Multi-select chips (competencies) fall through to
// Agent 3 so it can normalize them into CompetencyItem objects.

import { ChatMessage, InterviewType, PartialScorecard } from "../types.js";

export interface ChipApplyResult {
  extractedFields: PartialScorecard;
  changedFields: string[];
}

export function tryApplyChip(args: {
  userMessage: string;
  prevAssistantMsg: ChatMessage | null;
  currentFields: PartialScorecard;
}): ChipApplyResult | null {
  const { userMessage, prevAssistantMsg, currentFields } = args;
  if (!prevAssistantMsg) return null;

  const chips = prevAssistantMsg.quickReplies ?? [];
  const field = prevAssistantMsg.nextField;
  if (!field || chips.length === 0) return null;
  if (!chips.includes(userMessage)) return null;

  const next: PartialScorecard = { ...currentFields };

  switch (field) {
    case "name": {
      const v = userMessage.trim();
      if (!v) return null;
      next.name = v;
      return { extractedFields: next, changedFields: ["name"] };
    }
    case "role": {
      const v = userMessage.trim();
      if (!v) return null;
      next.role = v;
      return { extractedFields: next, changedFields: ["role"] };
    }
    case "interviewType": {
      const v = normalizeInterviewType(userMessage);
      if (!v) return null;
      next.interviewType = v;
      // Mirror the audioOnly convenience flag.
      next.audioOnly = v === "1-way-audio";
      return {
        extractedFields: next,
        changedFields: ["interviewType", "audioOnly"],
      };
    }
    case "totalTimeLimit": {
      const seconds = parseDurationChip(userMessage);
      if (seconds === null) return null;
      next.totalTimeLimit = seconds;
      return { extractedFields: next, changedFields: ["totalTimeLimit"] };
    }
    // Multi-select fields (competencies) and the question-generation
    // trigger fall through to Agent 3.
    default:
      return null;
  }
}

function normalizeInterviewType(s: string): InterviewType | null {
  const t = s.trim().toLowerCase();
  if (t === "1-way audio" || t === "1-way-audio" || t === "async audio") return "1-way-audio";
  if (t === "1-way video" || t === "1-way-video" || t === "async video") return "1-way-video";
  if (t === "2-way live" || t === "2-way-live" || t === "live") return "2-way-live";
  return null;
}

// Chips like "5 min", "10 min", "15 min", "30 min", "60 min" -> seconds.
function parseDurationChip(s: string): number | null {
  const t = s.trim().toLowerCase();
  const m = t.match(/^(\d+)\s*min(?:utes)?$/);
  if (!m) return null;
  const minutes = Number(m[1]);
  if (!Number.isFinite(minutes) || minutes <= 0) return null;
  return minutes * 60;
}
