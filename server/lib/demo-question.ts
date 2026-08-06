// ZEN-319 — the demo (warm-up) question is FIXED TEXT, not generated.
//
// It is always the same question; generating it fresh per scorecard added
// cost, latency and variance for no benefit — and forgetting the demo group
// is a recurring manual-authoring mistake that hardcoding removes. The text
// is the ATS's own, verbatim, from the commented-out block in
// `zenhire-api/src/app/shared/utils/helpers.ts` (`//Removed this due to
// question groups`) — reinstated here by the 2026-08-04 decision, not new
// copy. (The ATS source carries a trailing space; trimmed here.)
//
// DECIDED (product owner, 2026-08-06):
//   - the text is READ-ONLY on a scorecard — same warm-up for every company;
//     the panel renders the demo row without edit/delete controls.
//   - it measures NO competencies. A warm-up answer evidences nothing, and
//     mapping it to anything puts a score on a competency the answer never
//     touched (the drift ZEN-322's demo-group note recorded and deferred to
//     this ticket).
//
// Timings come from the same ATS block (60s answer + 10s preparation,
// importance 5). They are the INSERTED values; the deterministic time-budget
// enforcer may still shrink them toward its floors on a tight budget — what
// is fixed is the question, not immunity from arithmetic.

import { QuestionItem } from "../types.js";

export const DEMO_QUESTION_TEXT =
  "This is the demo question, just to make you familiar with the platform. Tell us something about yourself.";

export function buildDemoQuestion(): QuestionItem {
  return {
    text: DEMO_QUESTION_TEXT,
    category: "general",
    timeLimit: 60,
    preparationTime: 10,
    importance: 5,
    group: "demo",
    isSpeechProcessing: false,
    competenciesMeasured: [],
    rubrics: [],
  };
}

export interface DemoEnforcementResult {
  questions: QuestionItem[] | undefined;
  /** Texts of AI-authored demo questions that were replaced. */
  replaced: string[];
  /** true when no demo question existed and the fixed one was inserted. */
  inserted: boolean;
  changed: boolean;
}

/**
 * ZEN-319 AC1/AC3 — exactly one demo question, always the fixed one,
 * regardless of what the model emitted. Runs at the same chokepoints as the
 * speech-processing policy (every AI write + finalize), for the same reason:
 * prompts ask; this guarantees.
 *
 * A no-op on an empty/absent questions array — that is the pre-generation
 * state, and inserting a lone demo question there would make the panel claim
 * a scorecard exists before one does.
 */
export function enforceDemoQuestion(
  questions: QuestionItem[] | undefined,
): DemoEnforcementResult {
  if (!Array.isArray(questions) || questions.length === 0) {
    return { questions, replaced: [], inserted: false, changed: false };
  }
  const replaced: string[] = [];
  const rest: QuestionItem[] = [];
  let hadCanonical = false;
  let strippedMappings = false;
  for (const q of questions) {
    if (q.group === "demo") {
      if (q.text === DEMO_QUESTION_TEXT && !hadCanonical) {
        // The fixed question, already present — keep ITS timings (the budget
        // enforcer may have legitimately shrunk them), just re-pin the
        // decided facts: it measures nothing.
        if ((q.competenciesMeasured?.length ?? 0) > 0 || (q.rubrics?.length ?? 0) > 0) {
          strippedMappings = true;
        }
        hadCanonical = true;
        rest.push({ ...q, competenciesMeasured: [], rubrics: [] });
      } else {
        replaced.push(q.text);
      }
    } else {
      rest.push(q);
    }
  }
  const demoAlreadyFirst = hadCanonical && rest[0]?.group === "demo";
  const withoutDemo = rest.filter((q) => q.group !== "demo");
  const demo = hadCanonical
    ? rest.find((q) => q.group === "demo")!
    : buildDemoQuestion();
  const out = [demo, ...withoutDemo];

  const changed =
    !hadCanonical || replaced.length > 0 || !demoAlreadyFirst || strippedMappings;
  return {
    questions: changed ? out : questions,
    replaced,
    inserted: !hadCanonical && replaced.length === 0,
    changed,
  };
}
