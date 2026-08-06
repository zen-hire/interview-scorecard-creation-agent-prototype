// ZEN-331 AC4/AC7 — what ACTUALLY changed this turn, computed from state.
//
// The live failure this exists for: the recruiter asked for "System Design"
// back, nothing changed, and the chat replied "System Design is back in the
// mix and mapped where it fits best." The chat agent narrates its INTENT; the
// recruiter needs the RESULT. Prompts alone cannot fix that — the model has
// no reliable view of what the panel pass did — so the orchestrator computes
// the delta deterministically and hands it to the chat agent as the ONLY
// thing it may report.
//
// The diff is deliberately COARSE but order-independent: competency
// membership by name, question count, and per-competency measured-counts
// (how many questions measure X). Question-level identity across a model
// rewrite is guesswork (text and order both move), so we do not attempt
// "question 2's wording changed" — the panel shows that; the chat's job is
// membership and mapping, which is where the lying happened.

import { PartialScorecard } from "../types.js";

export interface TurnDiff {
  competenciesAdded: string[];
  competenciesRemoved: string[];
  questionCountBefore: number;
  questionCountAfter: number;
  /** name → [measuredOnBefore, measuredOnAfter], only where the count changed. */
  measuredChanges: Array<{ name: string; before: number; after: number }>;
  /** true when every field above reports no difference. */
  isEmpty: boolean;
}

const keyOf = (name: string) => name.trim().toLowerCase();

function competencyNames(fields: PartialScorecard): Map<string, string> {
  const out = new Map<string, string>();
  for (const c of fields.competencies ?? []) {
    if (typeof c?.name === "string" && c.name.trim()) out.set(keyOf(c.name), c.name);
  }
  return out;
}

function measuredCounts(fields: PartialScorecard): Map<string, { name: string; count: number }> {
  const out = new Map<string, { name: string; count: number }>();
  for (const q of fields.questions ?? []) {
    for (const n of q.competenciesMeasured ?? []) {
      if (typeof n !== "string" || !n.trim()) continue;
      const k = keyOf(n);
      const cur = out.get(k);
      if (cur) cur.count += 1;
      else out.set(k, { name: n, count: 1 });
    }
  }
  return out;
}

export function computeTurnDiff(
  before: PartialScorecard,
  after: PartialScorecard,
): TurnDiff {
  const beforeNames = competencyNames(before);
  const afterNames = competencyNames(after);

  const competenciesAdded = [...afterNames.entries()]
    .filter(([k]) => !beforeNames.has(k))
    .map(([, name]) => name);
  const competenciesRemoved = [...beforeNames.entries()]
    .filter(([k]) => !afterNames.has(k))
    .map(([, name]) => name);

  const beforeMeasured = measuredCounts(before);
  const afterMeasured = measuredCounts(after);
  const measuredChanges: TurnDiff["measuredChanges"] = [];
  for (const k of new Set([...beforeMeasured.keys(), ...afterMeasured.keys()])) {
    const b = beforeMeasured.get(k)?.count ?? 0;
    const a = afterMeasured.get(k)?.count ?? 0;
    if (b !== a) {
      measuredChanges.push({
        name: (afterMeasured.get(k) ?? beforeMeasured.get(k))!.name,
        before: b,
        after: a,
      });
    }
  }

  const questionCountBefore = (before.questions ?? []).length;
  const questionCountAfter = (after.questions ?? []).length;

  return {
    competenciesAdded,
    competenciesRemoved,
    questionCountBefore,
    questionCountAfter,
    measuredChanges,
    isEmpty:
      competenciesAdded.length === 0 &&
      competenciesRemoved.length === 0 &&
      questionCountBefore === questionCountAfter &&
      measuredChanges.length === 0,
  };
}

/**
 * The state-recap block Agent 1 reports FROM. Present on every turn that ran
 * a panel pass — including when nothing changed, because "nothing changed" is
 * exactly the case the agent used to lie about.
 */
export function renderTurnDiff(diff: TurnDiff): string {
  if (diff.isEmpty) {
    return `# This turn's ACTUAL panel changes (authoritative — report ONLY this)

NOTHING changed. If the recruiter asked for a change, it did NOT happen — say so plainly (or ask the clarifying question that unblocks it). NEVER claim an add/remove/update happened this turn.`;
  }
  const lines: string[] = [];
  for (const n of diff.competenciesAdded) lines.push(`- competency ADDED to the scorecard: ${n}`);
  for (const n of diff.competenciesRemoved) lines.push(`- competency REMOVED from the scorecard: ${n}`);
  if (diff.questionCountAfter !== diff.questionCountBefore) {
    lines.push(
      `- question count: ${diff.questionCountBefore} → ${diff.questionCountAfter}`,
    );
  }
  for (const m of diff.measuredChanges) {
    lines.push(
      m.after === 0
        ? `- "${m.name}" is no longer measured on any question (was on ${m.before})`
        : `- "${m.name}" is now measured on ${m.after} question(s) (was ${m.before})`,
    );
  }
  return `# This turn's ACTUAL panel changes (authoritative — report ONLY this)

${lines.join("\n")}

Report these specific changes to the recruiter in plain words (so they can undo one by hand if they dislike it). Do NOT claim any change that is not on this list.`;
}

/**
 * ZEN-331's mismatch guard (the `chat.change.reported_mismatch` defect
 * signal): the panel changed NOTHING this turn, yet the chat's reply claims a
 * change in the past tense. A heuristic by design — it exists to catch the
 * observed failure class ("System Design is back in the mix" over a no-op),
 * not to litigate grammar. False negatives are acceptable; the event is a
 * warn-level defect signal, never user-facing.
 */
// "mapped" and the "X is back" idiom are here because the live failure used
// exactly those words and no plain past-tense verb — a detector that misses
// the incident it was built for is decoration.
const PAST_TENSE_CLAIM_RE =
  /\b(added|re-added|removed|dropped|swapped|replaced|restored|remapped|mapped|unmapped|updated|regenerated|deleted|trimmed|tightened|reworded|renamed)\b|\bis\s+(now\s+)?back\b/i;

export function claimsChangeInPastTense(replyText: string): boolean {
  return PAST_TENSE_CLAIM_RE.test(replyText);
}
