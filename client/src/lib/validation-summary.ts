// Client-side derivation of "what passed" for the final scorecard JSON.
// Re-derives a human-readable checklist for the FinalResultView.

import type { CompetencyItem, PartialScorecard, QuestionItem } from "../types";

export interface ValidationCheck {
  label: string;
  ok: boolean;
  detail?: string;
}

const VALID_INTERVIEW_TYPES = ["1-way-audio", "1-way-video", "2-way-live"];

export function buildValidationSummary(json: PartialScorecard): ValidationCheck[] {
  const checks: ValidationCheck[] = [];

  checks.push({
    label: "Scorecard has a name",
    ok: typeof json.name === "string" && json.name.trim().length > 0,
    detail: json.name,
  });
  checks.push({
    label: "Role is set",
    ok: typeof json.role === "string" && json.role.trim().length > 0,
    detail: json.role,
  });
  checks.push({
    label: "Interview type is a known value",
    ok: typeof json.interviewType === "string" && VALID_INTERVIEW_TYPES.includes(json.interviewType),
    detail: json.interviewType,
  });
  checks.push({
    label: "Total time limit > 0 seconds",
    ok: typeof json.totalTimeLimit === "number" && json.totalTimeLimit > 0,
    detail: json.totalTimeLimit != null ? `${json.totalTimeLimit}s` : undefined,
  });
  const competencies = (json.competencies ?? []) as CompetencyItem[];
  checks.push({
    label: "At least one competency",
    ok: competencies.length > 0,
    detail: competencies.length > 0 ? `${competencies.length} competencies` : "none",
  });
  const allCompsHaveName = competencies.every(
    (c) => typeof c.name === "string" && c.name.trim().length > 0,
  );
  checks.push({
    label: "All competencies have a name",
    ok: allCompsHaveName,
  });
  const allCompsHaveImportance = competencies.every(
    (c) => typeof c.importance === "number" && c.importance >= 1 && c.importance <= 5,
  );
  checks.push({
    label: "All competency importance values are 1–5",
    ok: allCompsHaveImportance,
  });
  const questions = (json.questions ?? []) as QuestionItem[];
  const groups = new Set(questions.map((q) => q.group));
  checks.push({
    label: "Demo group has a question",
    ok: groups.has("demo"),
  });
  checks.push({
    label: "Default group has a question",
    ok: groups.has("default"),
  });
  checks.push({
    label: "Speech Processing group has a question",
    ok: groups.has("speechProcessing"),
  });
  const allQsHaveText = questions.every(
    (q) => typeof q.text === "string" && q.text.trim().length > 0,
  );
  checks.push({
    label: "All questions have text",
    ok: allQsHaveText,
  });
  const allCompsReferenced = questions.every((q) =>
    q.competenciesMeasured.every((name) => competencies.some((c) => c.name === name)),
  );
  checks.push({
    label: "Every measured competency exists in the competency list",
    ok: allCompsReferenced,
  });

  return checks;
}
