// Right-panel section layout for the interview-scorecard wizard.
// Sections are laid out top-to-bottom to mirror the chat agent's
// ask-order so the panel fills as the conversation progresses.

import type {
  CompetencyItem,
  InterviewType,
  PartialScorecard,
  QuestionGroupKey,
  QuestionItem,
} from "../types";

export interface PillSpec {
  path: string;
  label: string;
  required: boolean;
}

export interface SectionSpec {
  title: string;
  pills: PillSpec[];
}

// Ask-order:
//   #1 name, #2 role, #3 interviewType, #4 totalTimeLimit, #5 competencies,
//   #6 questions (generated, grouped Demo / Default / Speech Processing).
//
// Competencies and questions are each rendered as a single "container"
// pill but the ExtractionPanel special-cases them — see ExtractionPanel.tsx.
export const SECTIONS: SectionSpec[] = [
  {
    title: "Scorecard basics",
    pills: [
      { path: "name", label: "Scorecard name", required: true },
      { path: "role", label: "Role", required: true },
      { path: "interviewType", label: "Interview type", required: true },
      { path: "totalTimeLimit", label: "Total time", required: true },
    ],
  },
  {
    title: "Competencies",
    pills: [{ path: "competencies", label: "Competencies", required: true }],
  },
  {
    title: "Questions",
    // Flat list. The question's `group` field still lives on each item
    // as a small badge in the row UI, but no separate sections.
    pills: [{ path: "questions", label: "Questions", required: true }],
  },
];

export function getByPath(obj: unknown, path: string): unknown {
  if (!obj || typeof obj !== "object") return undefined;
  // Special virtual paths for grouped questions
  if (path.startsWith("questions.")) {
    const group = path.slice("questions.".length) as QuestionGroupKey;
    const all = (obj as PartialScorecard).questions ?? [];
    return all.filter((q) => q.group === group);
  }
  let cursor: unknown = obj;
  for (const segment of path.split(".")) {
    if (cursor && typeof cursor === "object" && segment in (cursor as Record<string, unknown>)) {
      cursor = (cursor as Record<string, unknown>)[segment];
    } else {
      return undefined;
    }
  }
  return cursor;
}

export function isFilled(v: unknown): boolean {
  if (v === undefined || v === null) return false;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === "string") return v.trim().length > 0;
  if (typeof v === "object") return Object.keys(v as Record<string, unknown>).length > 0;
  return true;
}

export function isPillFilled(path: string, value: unknown): boolean {
  if (!isFilled(value)) return false;
  return true;
}

export function formatPillValue(path: string, value: unknown): string {
  if (!isFilled(value)) return "";

  if (path === "interviewType") {
    return labelForInterviewType(value as InterviewType);
  }
  if (path === "totalTimeLimit") {
    const seconds = value as number;
    const minutes = Math.round(seconds / 60);
    return `${minutes} min`;
  }
  if (path === "competencies" && Array.isArray(value)) {
    const arr = value as CompetencyItem[];
    const names = arr.map((c) => c.name);
    return names.length > 6 ? `${names.slice(0, 6).join(", ")}…` : names.join(", ");
  }
  if (path === "questions" && Array.isArray(value)) {
    const arr = value as QuestionItem[];
    return `${arr.length} question${arr.length === 1 ? "" : "s"}`;
  }
  if (path.startsWith("questions.") && Array.isArray(value)) {
    const arr = value as QuestionItem[];
    return `${arr.length} question${arr.length === 1 ? "" : "s"}`;
  }
  if (typeof value === "string") {
    return value.length > 60 ? `${value.slice(0, 60)}…` : value;
  }
  if (typeof value === "number") return String(value);
  return JSON.stringify(value);
}

export function labelForInterviewType(t: InterviewType | undefined): string {
  switch (t) {
    case "1-way-audio":
      return "1-way audio";
    case "1-way-video":
      return "1-way video";
    case "2-way-live":
      return "2-way live";
    default:
      return "";
  }
}

// Map the chat agent's `nextField` value to the pill path that should
// pulse to show the recruiter where their answer will land.
const NEXT_FIELD_TO_PILL_PATH: Record<string, string> = {
  name: "name",
  role: "role",
  interviewType: "interviewType",
  totalTimeLimit: "totalTimeLimit",
  competencies: "competencies",
  questions: "questions",
};

export function pillPathForNextField(nextField: string | undefined): string | null {
  if (!nextField) return null;
  return NEXT_FIELD_TO_PILL_PATH[nextField] ?? null;
}

// Used by FinalizeConfirmModal's data tab to render scorecard fields.
export function summarizeForFinalize(fields: PartialScorecard): { label: string; value: string }[] {
  const rows: { label: string; value: string }[] = [];
  for (const section of SECTIONS) {
    for (const pill of section.pills) {
      const v = getByPath(fields, pill.path);
      if (isPillFilled(pill.path, v)) {
        rows.push({ label: pill.label, value: formatPillValue(pill.path, v) });
      }
    }
  }
  return rows;
}
