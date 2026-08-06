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
import { requiredQuestionGroups } from "./speech-processing.js";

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
    // ZEN-322 AC7 — "competencies filled" means INHERITED COMPETENCIES ARE
    // PRESENT. Since ZEN-322 nothing else authors this array: the panel agent no
    // longer generates competencies, so anything in here either came from the
    // position or was added by the recruiter on purpose. "At least one usable
    // name" is therefore already the inheritance check — there is no separate
    // set to look at.
    //
    // Deliberately NOT gated on the provenance markers (`id` / `source`). Doing
    // that would make the gate unsatisfiable on an unseeded draft, which still
    // has to reach Continue for this repo's own smoke and canned-scenario tests
    // — and AC5 keeps that path legal, merely warned about. The refusal that
    // protects the seeded path lives in the orchestrator's generation gate,
    // which is where it can distinguish the two cases; this gate cannot.
    const arr = value as CompetencyItem[];
    return arr.some((c) => typeof c.name === "string" && c.name.trim().length > 0);
  }
  if (key === "questions") {
    // ZEN-332 AC6 — the questions half of this gate (ZEN-322 owns the
    // competencies half above; the two were deliberately landed separately).
    //
    // The speech-processing group is SYSTEM-SUPPLIED: the ATS attaches its own
    // hardcoded speech questions and the agent no longer authors any, so
    // demanding one here would make Continue unsatisfiable. Which groups are
    // required keys off the capability flag in `speech-processing.ts` — when
    // the group becomes authorable again, the requirement comes back with it.
    const arr = value as QuestionItem[];
    if (arr.length === 0) return false;
    const groups = new Set(arr.map((q) => q.group));
    return requiredQuestionGroups().every((g) => groups.has(g));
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

// ZEN-368 AC1 — the ask order DEPENDS ON WHERE THE DRAFT ENTERED.
//
// `competencies` used to be left out of the ask order entirely, "because the
// bot doesn't ask the recruiter to pick competencies — Agent 3 emits the full
// set in one shot". That reasoning belonged to the era when the AI picked the
// competencies. It no longer does (the governing principle is
// `job data → the recruiter → (never) AI guesses`), so each entry point gets
// its own answer to "who chooses?":
//
//   - position entry (Flow B): the POSITION chose. Competencies are inherited,
//     so there is still nothing to ask — asking would invite the recruiter to
//     re-litigate what their own job data already settled. (AC7)
//   - test-library entry (Flow A): NOBODY has chosen yet, and without an ask
//     step the agent would reach question generation with an empty set. The
//     RECRUITER picks, so `competencies` sits in the ask order right before
//     the questions trigger. (AC1)
//   - bare drafts (this repo's smoke/canned-scenario tests): keep the old
//     behaviour — no ask step, generation warns (ZEN-322 AC5). Their turn
//     sequences are baked into the canned scenarios; an ask step would break
//     them for no product gain.
export function askPriorityOrderFor(
  entry: "position" | "test-library" | undefined,
): readonly RequiredField[] {
  return entry === "test-library"
    ? ["name", "role", "interviewType", "totalTimeLimit", "competencies", "questions"]
    : ["name", "role", "interviewType", "totalTimeLimit", "questions"];
}

// The entry-less order, kept for callers that predate ZEN-368 (and for bare
// drafts, whose order it still is).
export const ASK_PRIORITY_ORDER: readonly RequiredField[] = askPriorityOrderFor(undefined);

// Retained for backwards-compat with code that still references PRIORITY_ORDER.
export const PRIORITY_ORDER: readonly RequiredField[] = ASK_PRIORITY_ORDER;

export function nextRequiredField(
  fields: PartialScorecard,
  entry?: "position" | "test-library",
): RequiredField | "done" {
  for (const f of askPriorityOrderFor(entry)) {
    if (!isRequiredFieldFilled(f, getRequiredFieldValue(fields, f))) return f;
  }
  // All ask-order fields filled. If competencies somehow ended up empty
  // (Agent 3 failure?), the questions trigger turn will retry generation
  // on its next pass, so we still report "done" here — completion gate
  // will block finalize until competencies AND questions are filled.
  return "done";
}
