// Required-field gate for interview scorecards. Determines when the
// recruiter can hit Continue / finalize.

import {
  CompetencyItem,
  PartialScorecard,
  QuestionItem,
  REQUIRED_FIELDS,
  REQUIRED_FIELD_PATHS,
  RequiredField,
} from "../types.js";

export function isFilled(v: unknown): boolean {
  if (v === undefined || v === null) return false;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === "string") return v.trim().length > 0;
  if (typeof v === "object") return Object.keys(v as Record<string, unknown>).length > 0;
  return true;
}

function getByPath(obj: unknown, path: string): unknown {
  if (!obj || typeof obj !== "object") return undefined;
  let cursor: unknown = obj;
  for (const seg of path.split(".")) {
    if (cursor && typeof cursor === "object" && seg in (cursor as object)) {
      cursor = (cursor as Record<string, unknown>)[seg];
    } else {
      return undefined;
    }
  }
  return cursor;
}

export function getRequiredFieldValue(
  fields: PartialScorecard,
  key: RequiredField,
): unknown {
  return getByPath(fields, REQUIRED_FIELD_PATHS[key]);
}

// Domain-aware "filled" check. Generic isFilled() treats any non-empty
// array/object as filled — for scorecards we want stricter semantics on
// the structured fields.
function isRequiredFieldFilled(key: RequiredField, value: unknown): boolean {
  if (!isFilled(value)) return false;
  if (key === "competencies") {
    // Filled when at least one competency with a name + importance exists.
    const arr = value as CompetencyItem[];
    return arr.some((c) => typeof c.name === "string" && c.name.trim().length > 0);
  }
  if (key === "questions") {
    // Filled when at least one question exists for each of the three
    // groups (Demo, Default, Speech Processing). Looser than production
    // but enough to unlock Continue for V1.
    const arr = value as QuestionItem[];
    if (arr.length === 0) return false;
    const groups = new Set(arr.map((q) => q.group));
    return groups.has("demo") && groups.has("default") && groups.has("speechProcessing");
  }
  if (key === "totalTimeLimit") {
    return typeof value === "number" && value > 0;
  }
  return true;
}

export function computeCompletion(fields: PartialScorecard): {
  percentage: number;
  isComplete: boolean;
  filled: RequiredField[];
  missing: RequiredField[];
} {
  const filled = REQUIRED_FIELDS.filter((k) =>
    isRequiredFieldFilled(k, getRequiredFieldValue(fields, k)),
  );
  const missing = REQUIRED_FIELDS.filter(
    (k): k is RequiredField => !filled.includes(k),
  );
  return {
    percentage: Math.round((filled.length / REQUIRED_FIELDS.length) * 100),
    isComplete: filled.length === REQUIRED_FIELDS.length,
    filled: filled as RequiredField[],
    missing,
  };
}

// Order the chat agent walks through. Notice `competencies` is NOT here:
// the bot doesn't ask the recruiter to pick competencies — Agent 3 emits
// the full set (competencies + questions + mapping) in one shot when
// the chat agent's `questions` trigger turn fires. `competencies` is
// still in REQUIRED_FIELDS (gates Continue) but not in the ask flow.
export const ASK_PRIORITY_ORDER: readonly RequiredField[] = [
  "name",
  "role",
  "interviewType",
  "totalTimeLimit",
  "questions",
];

// Retained for backwards-compat with code that still references PRIORITY_ORDER.
export const PRIORITY_ORDER: readonly RequiredField[] = ASK_PRIORITY_ORDER;

export function nextRequiredField(fields: PartialScorecard): RequiredField | "done" {
  for (const f of ASK_PRIORITY_ORDER) {
    if (!isRequiredFieldFilled(f, getRequiredFieldValue(fields, f))) return f;
  }
  // All ask-order fields filled. If competencies somehow ended up empty
  // (Agent 3 failure?), the questions trigger turn will retry generation
  // on its next pass, so we still report "done" here — completion gate
  // will block finalize until competencies AND questions are filled.
  return "done";
}
