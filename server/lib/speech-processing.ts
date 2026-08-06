// ZEN-332 — the speech-processing group is SYSTEM-SUPPLIED, and this module is
// the single place that says so.
//
// The ATS hardcodes four speech-processing questions and creates them
// automatically when a preinterview test connects to AI. It attaches the three
// English competencies (Fluency / Vocabulary / Pronunciation) alongside them,
// and its save path filters OUT anything else marked speech-processing. So an
// agent that authors speech questions is writing content production discards —
// and worse (live QA, 2026-08-06): the position competencies it spends on those
// questions are competencies the REAL questions then fail to measure.
//
// ─────────────────────────────────────────────────────────────────────────────
// ⚠️ DELIBERATE AND TEMPORARY (ZEN-332 AC8 — do not read this as an oversight).
//
// An upcoming ATS algorithm is expected to let the speech-processing group
// measure arbitrary competencies, and possibly allow edited questions. When it
// lands, flip `SPEECH_PROCESSING_AUTHORABLE` to true — every restriction this
// module drives (prompt sections, the completion gate, the draft-store policy,
// the read-only panel controls in the position app) keys off this ONE flag, so
// the design un-picks itself. Until then the flag stays false because the
// content would be discarded at the ATS boundary, not because the design wants
// it that way.
//
// The position app's `ScorecardPanel.tsx` carries the UI half of this flag
// (`SPEECH_PROCESSING_EDITABLE`) — flip the two together.
// ─────────────────────────────────────────────────────────────────────────────

import { QuestionItem } from "../types.js";

/**
 * ZEN-332 AC7 — may the agent author speech-processing questions and map
 * competencies onto them? `false` = the group is system-supplied by the ATS.
 */
export const SPEECH_PROCESSING_AUTHORABLE = false;

/**
 * The four questions the ATS actually ships, verbatim from
 * `zenhire-api/src/app/shared/utils/helpers.ts` `getQuestionForAIPreinterviewTest()`.
 *
 * ⚠️ DRIFT RISK — copied by hand (2026-08-06) because no endpoint exposes them
 * (flagged in the epic's 12.1 audit). If the ATS list changes, this copy will
 * not know. They are here so ZEN-320's read-only preview has one canonical
 * source to render; nothing in this repo authors or edits them.
 */
export const ATS_SPEECH_PROCESSING_QUESTIONS: ReadonlyArray<{
  text: string;
  timeLimit: number;
  preparationTime: number;
  importance: number;
}> = [
  { text: "What does good teamwork mean for you?", timeLimit: 60, preparationTime: 10, importance: 5 },
  {
    text: "What do you like about interacting with people from other cultures?",
    timeLimit: 60,
    preparationTime: 10,
    importance: 5,
  },
  { text: "What are your biggest strengths?", timeLimit: 60, preparationTime: 10, importance: 5 },
  { text: "What are your biggest weaknesses?", timeLimit: 60, preparationTime: 10, importance: 5 },
];

/**
 * What the system-supplied block costs the candidate, as the ATS counts time
 * (answer time only — 4 × 60s; the ATS does not count preparation time).
 * ZEN-320's "this block consumes 4 minutes" disclosure renders this number.
 */
export const SPEECH_BLOCK_SECONDS = ATS_SPEECH_PROCESSING_QUESTIONS.reduce(
  (sum, q) => sum + q.timeLimit,
  0,
);

export function isSpeechProcessingQuestion(
  q: Pick<QuestionItem, "group" | "isSpeechProcessing">,
): boolean {
  return q.group === "speechProcessing" || q.isSpeechProcessing === true;
}

/** One question the policy removed, with what it was carrying. */
export interface RemovedSpeechQuestion {
  index: number;
  text: string;
  competenciesMeasured: string[];
}

/**
 * ZEN-332 AC1/AC2 enforcement, as a pure function. When authoring is disabled,
 * every speech-processing question in an AI-written snapshot is REMOVED — the
 * question itself (production supplies its own four; anything authored here is
 * discarded at the ATS boundary) and with it any position competencies it was
 * holding (which actively thinned the real questions — the live-QA finding).
 *
 * The prompts already tell the model not to author these; this is the
 * guarantee for when it does anyway. Callers log what `removed` reports.
 * When the flag is on, this is a no-op — flipping it re-enables authoring
 * without touching any call site (AC7).
 */
export function enforceSpeechAuthoringPolicy(
  questions: QuestionItem[] | undefined,
  authorable: boolean = SPEECH_PROCESSING_AUTHORABLE,
): { questions: QuestionItem[] | undefined; removed: RemovedSpeechQuestion[] } {
  if (authorable || !Array.isArray(questions)) return { questions, removed: [] };
  const removed: RemovedSpeechQuestion[] = [];
  const kept = questions.filter((q, index) => {
    if (!isSpeechProcessingQuestion(q)) return true;
    removed.push({
      index,
      text: typeof q.text === "string" ? q.text : "",
      competenciesMeasured: Array.isArray(q.competenciesMeasured)
        ? q.competenciesMeasured.filter((n) => typeof n === "string")
        : [],
    });
    return false;
  });
  if (removed.length === 0) return { questions, removed };
  return { questions: kept, removed };
}

/**
 * ZEN-332 AC6 — which groups the completion gate requires a question in.
 * With authoring off, demanding a speech question would make Continue
 * unsatisfiable (the AI no longer writes one and the recruiter never could).
 */
export function requiredQuestionGroups(
  authorable: boolean = SPEECH_PROCESSING_AUTHORABLE,
): ReadonlyArray<QuestionItem["group"]> {
  return authorable ? ["demo", "default", "speechProcessing"] : ["demo", "default"];
}
