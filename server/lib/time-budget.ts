// Deterministic time-budget enforcer.
//
// Sonnet is unreliable at constraint-satisfaction arithmetic across
// multiple JSON entries — it picks per-question timing values that
// look reasonable in isolation but sum past `totalTimeLimit`. The
// panel prompt has explicit allocation tables, but the model still
// drifts. So we enforce the constraint deterministically after Agent 3
// returns.
//
// Strategy: shrink-don't-drop. We tighten the LONGEST question's
// (timeLimit + preparationTime) first, repeating until we're within
// budget. We never go below per-group floors. Only as a last resort
// — when every question is at floor and we're still over — do we
// drop questions, preferring to drop speech before default, and
// keeping demo + at least one default whenever possible.

import { PartialScorecard, QuestionItem, QuestionGroupKey } from "../types.js";

interface Floor {
  timeLimit: number;
  preparationTime: number;
}

// Per-group minimums. Don't go below these even at the cost of a
// dropped question — at this point the question is too short to be
// meaningful.
const FLOORS: Record<QuestionGroupKey, Floor> = {
  demo: { timeLimit: 30, preparationTime: 5 },
  default: { timeLimit: 60, preparationTime: 30 },
  speechProcessing: { timeLimit: 30, preparationTime: 5 },
};

// Shrink step (seconds). On each iteration we reduce the longest
// question's timing by this much. Small enough to land close to the
// budget without overshooting; large enough to terminate quickly.
const SHRINK_STEP = 15;

export interface BudgetEnforcementResult {
  fields: PartialScorecard;
  diag: {
    enforced: boolean;
    budgetSeconds: number;
    initialSumSeconds: number;
    finalSumSeconds: number;
    shrinks: number;
    droppedCount: number;
    droppedSummary: string[]; // human-readable per-dropped-question lines
  };
}

export function enforceTimeBudget(
  fields: PartialScorecard,
): BudgetEnforcementResult {
  const budget = fields.totalTimeLimit;
  const questions = fields.questions;

  const noOp = (reason: string): BudgetEnforcementResult => ({
    fields,
    diag: {
      enforced: false,
      budgetSeconds: budget ?? 0,
      initialSumSeconds: sumDurations(questions ?? []),
      finalSumSeconds: sumDurations(questions ?? []),
      shrinks: 0,
      droppedCount: 0,
      droppedSummary: [reason],
    },
  });

  if (!budget || budget <= 0) return noOp("no-budget-set");
  if (!questions || questions.length === 0) return noOp("no-questions");

  const initialSum = sumDurations(questions);
  if (initialSum <= budget) {
    return {
      fields,
      diag: {
        enforced: false,
        budgetSeconds: budget,
        initialSumSeconds: initialSum,
        finalSumSeconds: initialSum,
        shrinks: 0,
        droppedCount: 0,
        droppedSummary: ["already-under-budget"],
      },
    };
  }

  // Work on a deep clone so callers can compare before/after if needed
  // and we never mutate the LLM's emitted object.
  let working: QuestionItem[] = questions.map((q) => ({ ...q }));
  let shrinks = 0;

  // Phase 1 — shrink until we fit OR everyone is at floor.
  while (sumDurations(working) > budget) {
    const idx = pickLongestShrinkableIndex(working);
    if (idx === -1) break; // everyone at floor
    working[idx] = shrinkOne(working[idx]!);
    shrinks += 1;
    if (shrinks > 500) break; // safety cap, should never trigger
  }

  // Phase 2 — if we're still over, drop questions. Speech first
  // (least narrative-load), then default from the END of the array
  // (preserve earlier scenarios since they're usually the "primary"
  // ones). Never drop demo; keep at least one default if possible.
  const dropped: QuestionItem[] = [];
  while (sumDurations(working) > budget) {
    const dropIdx = pickDroppableIndex(working);
    if (dropIdx === -1) break;
    dropped.push(working[dropIdx]!);
    working.splice(dropIdx, 1);
  }

  const finalSum = sumDurations(working);

  return {
    fields: { ...fields, questions: working },
    diag: {
      enforced: true,
      budgetSeconds: budget,
      initialSumSeconds: initialSum,
      finalSumSeconds: finalSum,
      shrinks,
      droppedCount: dropped.length,
      droppedSummary: dropped.map(
        (q) =>
          `[dropped] ${q.group} · ${truncate(q.text, 60)} (${q.timeLimit}+${q.preparationTime}s)`,
      ),
    },
  };
}

// ---------- helpers ----------

/**
 * ZEN-321 AC1 — THE definition of a question set's total duration:
 * `timeLimit + preparationTime`, summed over every question (the fixed demo
 * question and the speech block included, when present). Preparation time
 * COUNTS because it is time the candidate actually spends — the 2026-08-04
 * decision. Exported so every consumer (the enforcer below, tests, any
 * display) shares one definition instead of re-deriving it.
 *
 * The ATS counts answer time only (`calculateQuestionTimeLimit` never adds
 * preparation time) — the divergence is recorded with numbers in SPEC.md
 * §8.1; Phase B reconciles the ATS side deliberately.
 */
export function totalDurationSeconds(qs: QuestionItem[]): number {
  return qs.reduce(
    (acc, q) => acc + (q.timeLimit ?? 0) + (q.preparationTime ?? 0),
    0,
  );
}

const sumDurations = totalDurationSeconds;

// Returns the index of the longest question that still has shrink
// headroom (above floor in at least one dimension), or -1 if every
// question is already at its floor.
function pickLongestShrinkableIndex(qs: QuestionItem[]): number {
  let bestIdx = -1;
  let bestDur = -1;
  for (let i = 0; i < qs.length; i++) {
    const q = qs[i]!;
    if (!hasShrinkHeadroom(q)) continue;
    const dur = (q.timeLimit ?? 0) + (q.preparationTime ?? 0);
    if (dur > bestDur) {
      bestDur = dur;
      bestIdx = i;
    }
  }
  return bestIdx;
}

function hasShrinkHeadroom(q: QuestionItem): boolean {
  const floor = FLOORS[q.group];
  if (!floor) return false;
  return q.timeLimit > floor.timeLimit || q.preparationTime > floor.preparationTime;
}

// Reduce the longest dimension by SHRINK_STEP, clamped to floor.
function shrinkOne(q: QuestionItem): QuestionItem {
  const floor = FLOORS[q.group];
  if (!floor) return q;
  const headTL = q.timeLimit - floor.timeLimit;
  const headPT = q.preparationTime - floor.preparationTime;
  // Shrink the larger one first; if tied, prefer cutting prep time
  // (less perceived value to the candidate than the actual answer
  // window).
  if (headPT >= headTL) {
    return {
      ...q,
      preparationTime: Math.max(floor.preparationTime, q.preparationTime - SHRINK_STEP),
    };
  }
  return {
    ...q,
    timeLimit: Math.max(floor.timeLimit, q.timeLimit - SHRINK_STEP),
  };
}

// Pick the next question to drop. Priority:
//   1. Speech-processing questions, from the end of the array.
//   2. Default-group questions, from the end, but ONLY if more than
//      one default remains.
//   3. Never drop demo.
//   4. If we'd be forced to drop the last default and have no speech
//      left, return -1 (give up — the budget is impossibly tight).
function pickDroppableIndex(qs: QuestionItem[]): number {
  // Speech first, from the end.
  for (let i = qs.length - 1; i >= 0; i--) {
    if (qs[i]!.group === "speechProcessing") return i;
  }
  // Then default, but keep at least one.
  const defaultCount = qs.filter((q) => q.group === "default").length;
  if (defaultCount > 1) {
    for (let i = qs.length - 1; i >= 0; i--) {
      if (qs[i]!.group === "default") return i;
    }
  }
  return -1;
}

function truncate(s: string, n: number): string {
  if (!s) return "";
  if (s.length <= n) return s;
  return s.slice(0, n - 1).trimEnd() + "…";
}
