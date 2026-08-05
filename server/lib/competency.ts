// Competency identity, provenance and tolerance — one place, so that nothing
// else in the server has to know how a competency is shaped.
//
// ZEN-330 built this to accept the REAL competency shape that arrives from the
// position app at `POST /api/draft`. Two jobs live here:
//
//   1. `classificationFor()` — mirrors production's category → classification
//      map, including its deliberately safe default.
//   2. `normalizeCompetency()` — makes any competency we are handed usable
//      without throwing, whether it came from the seam, from an LLM, or from a
//      `drafts.json` written before this ticket landed.
//
// The rule for everything in this file: DEGRADE, NEVER THROW. A competency is
// recruiter-visible content, and losing a whole draft because one field is
// stale or malformed is far worse than rendering that one field imperfectly.

import {
  COMPETENCY_CATEGORIES,
  CompetencyCategory,
  CompetencyClassification,
  CompetencyItem,
  CompetencySource,
  PartialScorecard,
  QuestionItem,
  QuestionRubric,
} from "../types.js";

const CATEGORY_SET: ReadonlySet<string> = new Set(COMPETENCY_CATEGORIES);

/**
 * Production's derived classification map, mirrored.
 *
 * The important half is the DEFAULT: anything unknown, absent or unrecognised
 * becomes `exclude`, never `hard` or `soft`. Guessing `hard`/`soft` would quietly
 * enrol a competency into scoring it was never meant to be part of; `exclude`
 * fails visibly and harmlessly instead.
 */
const CLASSIFICATION_BY_CATEGORY: Record<CompetencyCategory, CompetencyClassification> = {
  "Job Related Skills - Hard": "hard",
  "Job Related Skills - Soft": "soft",
  "Personality Traits & Culture Fit": "exclude",
  "Cognitive abilities": "exclude",
  "Language skills": "exclude",
};

export function classificationFor(category: unknown): CompetencyClassification {
  if (typeof category === "string" && isCompetencyCategory(category)) {
    return CLASSIFICATION_BY_CATEGORY[category];
  }
  return "exclude";
}

export function isCompetencyCategory(v: unknown): v is CompetencyCategory {
  return typeof v === "string" && CATEGORY_SET.has(v);
}

/**
 * The invented categories this prototype used before ZEN-330, mapped onto the
 * real ones.
 *
 * WHY THIS EXISTS AT ALL: `draft-store.ts` can load a `drafts.json` written
 * before this change, and those drafts hold `"Soft"` / `"Hard"` / `"Personality"`
 * / `"Language"` / `"Value"`. TypeScript cannot catch that — the file is
 * `JSON.parse`d and cast — so without a migration a stale draft would carry
 * category strings that no longer exist anywhere else in the system.
 *
 * `"Value"` has no production counterpart: company values were a prototype
 * invention. It folds into culture fit, which is the closest real bucket and,
 * usefully, classifies as `exclude` either way — so the migration cannot change
 * whether anything gets scored.
 */
const LEGACY_CATEGORY_ALIASES: Readonly<Record<string, CompetencyCategory>> = {
  Soft: "Job Related Skills - Soft",
  Hard: "Job Related Skills - Hard",
  Personality: "Personality Traits & Culture Fit",
  Language: "Language skills",
  Value: "Personality Traits & Culture Fit",
};

/**
 * Coerce a category to a real one, or to `undefined` if it cannot be placed.
 * `undefined` is a legitimate answer — an unseeded draft has no category at all,
 * and inventing one would be worse than admitting we don't know.
 */
export function coerceCategory(raw: unknown): CompetencyCategory | undefined {
  if (typeof raw !== "string") return undefined;
  const exact = raw.trim();
  if (isCompetencyCategory(exact)) return exact;
  return LEGACY_CATEGORY_ALIASES[exact];
}

/**
 * ZEN-327 AC5 — a description that is empty or whitespace-only is treated as
 * ABSENT, decided in code rather than left for the model to notice.
 *
 * The model reliably reads a missing key as "no definition given" and falls back
 * to the name. It does NOT reliably read `"description": "   "` that way — it
 * tends to treat the empty string as a definition meaning nothing, and writes a
 * question about nothing. Normalising here makes the two cases identical before
 * the prompt ever sees them.
 */
export function normalizeDescription(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function coerceSource(raw: unknown): CompetencySource | undefined {
  return raw === "match" || raw === "create" ? raw : undefined;
}

/**
 * Importance is 1-5 on both sides. Anything outside that (or non-numeric) falls
 * back to 3 — the neutral "standard" weight — rather than propagating a value
 * that would misweight scoring.
 */
function coerceImportance(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return 3;
  return Math.min(5, Math.max(1, Math.round(raw)));
}

/**
 * Make one competency safe to use. Returns `null` for anything with no usable
 * name, since a nameless competency cannot be measured, mapped or displayed.
 *
 * `classification` is always RE-DERIVED from the (possibly migrated) category
 * rather than trusted from the input. If the two ever disagree, the category is
 * the fact and the classification is the function of it — keeping a stale
 * classification would let a migrated category silently keep its old scoring
 * behaviour.
 */
export function normalizeCompetency(raw: unknown): CompetencyItem | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;

  const name = typeof r.name === "string" ? r.name.trim() : "";
  if (name.length === 0) return null;

  const category = coerceCategory(r.category);
  const description = normalizeDescription(r.description);
  const source = coerceSource(r.source);
  const id = typeof r.id === "string" && r.id.trim().length > 0 ? r.id.trim() : undefined;

  const out: CompetencyItem = {
    ...(id !== undefined ? { id } : {}),
    name,
    ...(description !== undefined ? { description } : {}),
    ...(category !== undefined ? { category } : {}),
    // Only claim a classification when we have a category to derive it from.
    // A bare `"exclude"` on an unseeded competency would look like a decision
    // when it is really just an absence.
    ...(category !== undefined ? { classification: classificationFor(category) } : {}),
    ...(source !== undefined ? { source } : {}),
    importance: coerceImportance(r.importance),
    willBeScoredByAi: r.willBeScoredByAi !== false,
  };
  if (Array.isArray(r.rubric)) out.rubric = r.rubric as CompetencyItem["rubric"];
  return out;
}

/** Normalize a whole array, dropping unusable entries. Never throws. */
export function normalizeCompetencies(raw: unknown): CompetencyItem[] {
  if (!Array.isArray(raw)) return [];
  const out: CompetencyItem[] = [];
  for (const item of raw) {
    const c = normalizeCompetency(item);
    if (c) out.push(c);
  }
  return out;
}

/** Case- and whitespace-insensitive key, so casing drift is repaired not punished. */
export function competencyNameKey(name: string): string {
  return name.trim().toLowerCase();
}

/** Internal alias — the name this file used before the key became shared. */
const nameKey = competencyNameKey;

/** The name-keys of a competency list, for seeding or extending the anchor. */
export function competencyKeysOf(competencies: unknown): string[] {
  if (!Array.isArray(competencies)) return [];
  const keys: string[] = [];
  for (const c of competencies) {
    const name = (c as CompetencyItem | null)?.name;
    if (typeof name === "string" && name.trim().length > 0) {
      const k = nameKey(name);
      if (!keys.includes(k)) keys.push(k);
    }
  }
  return keys;
}

/** One competency the model added that the scorecard is not allowed to carry. */
export interface RejectedCompetency {
  name: string;
  /** Index in the array the model emitted, for the log line. */
  index: number;
}

export interface ConstrainSetResult {
  competencies: CompetencyItem[];
  rejected: RejectedCompetency[];
  changed: boolean;
}

/**
 * ZEN-322 AC1 — hold the competency SET itself to the inherited anchor.
 *
 * THE BUG THIS EXISTS FOR. Membership used to be checked against the array being
 * written, which the model can author. Given a seeded draft with no
 * competencies, the model happily invented four ("Communication", "Problem
 * Solving", "Adaptability", "Collaboration"), fabricated catalog ids for them
 * (`md_comm_001`) and a `source` value that is not in the union (`"default"`),
 * then mapped its questions onto them. Every internal cross-check agreed,
 * `isComplete` went true, and nothing was logged. The refusal had been announced
 * one turn earlier and was simply bypassed.
 *
 * So membership is now checked against `allowedKeys`, which lives on the draft
 * and is never shown to a model.
 *
 * `allowedKeys === undefined` means "unseeded draft, no inheritance to enforce"
 * and passes everything through — deliberately, per the product owner's decision
 * that the bare path may still generate. An EMPTY array is the opposite and much
 * stronger statement: seeded, nothing inherited, so nothing may be authored.
 *
 * Casing drift is repaired against the anchor exactly as it is for measured
 * names, so a re-cased inherited competency is never mistaken for an invented one.
 */
export function constrainCompetencySet(
  competencies: unknown,
  allowedKeys: string[] | undefined,
): ConstrainSetResult {
  const list = Array.isArray(competencies) ? (competencies as CompetencyItem[]) : [];
  if (allowedKeys === undefined) {
    return { competencies: list, rejected: [], changed: false };
  }
  const allowed = new Set(allowedKeys);
  const kept: CompetencyItem[] = [];
  const rejected: RejectedCompetency[] = [];

  list.forEach((c, index) => {
    const name = typeof c?.name === "string" ? c.name.trim() : "";
    if (name.length === 0) {
      rejected.push({ name: String(c?.name ?? "(unnamed)"), index });
      return;
    }
    if (!allowed.has(nameKey(name))) {
      rejected.push({ name, index });
      return;
    }
    kept.push(c);
  });

  const changed = rejected.length > 0;
  return { competencies: changed ? kept : list, rejected, changed };
}

// ---------------------------------------------------------------------------
// ZEN-322 AC4 — the inherited-set guard
// ---------------------------------------------------------------------------

/** One competency name the AI invented, reported so the caller can log it. */
export interface InventedCompetency {
  /** The name the model emitted that is not in the inherited set. */
  name: string;
  /** Index of the question it appeared on, for the log line. */
  questionIndex: number;
}

export interface ConstrainResult {
  fields: PartialScorecard;
  invented: InventedCompetency[];
  /** True when anything was actually rewritten — lets callers skip a no-op write. */
  changed: boolean;
}

/**
 * Force every question's `competenciesMeasured` to be a subset of the
 * scorecard's own competencies, and keep `rubrics` aligned to it.
 *
 * WHY THIS IS CODE AND NOT A PROMPT LINE. The prompt has always said "never
 * invent", and the prompt has always been the thing that drifts — a reworded
 * section, a longer conversation, a model swap, and the instruction quietly
 * stops binding. With competencies now INHERITED from the position rather than
 * authored here, an invented name is no longer a cosmetic wobble: it maps a
 * question to a competency the position does not have, so the scoring side has
 * nothing to grade it against. That has to fail closed, deterministically, in a
 * place the model cannot argue with.
 *
 * WHAT IT DOES, and the one thing it deliberately does NOT do:
 *
 *   - A measured name matching a real competency only by CASE or padding is
 *     REPAIRED, not stripped. "react" becomes "React". Stripping it would be a
 *     false positive destroying real data over a formatting wobble, and casing
 *     drift is by far the most common way a model "misses".
 *   - A name with no match at any casing is STRIPPED, and its rubric entry goes
 *     with it, so the two arrays stay index-aligned. The position repo's
 *     `syncRubrics` relies on exactly one rubric per measured competency;
 *     leaving an orphan rubric behind would corrupt the panel it feeds.
 *   - `rubrics` is rebuilt ONLY when the model actually emitted one. If a
 *     question has no `rubrics` array, none is synthesised — inventing empty
 *     rubrics where the model deliberately emitted none would be this function
 *     making up content, which is the very thing it exists to prevent.
 *
 * Pure and non-mutating: callers get a new object and decide what to log.
 */
export function constrainToInheritedSet(fields: PartialScorecard): ConstrainResult {
  const questions = fields.questions;
  if (!Array.isArray(questions) || questions.length === 0) {
    return { fields, invented: [], changed: false };
  }

  // Measured names are checked against the competencies array — but ONLY after
  // `constrainCompetencySet` has already held that array to the draft's anchor.
  //
  // ⚠️ ORDER IS LOAD-BEARING. Run this alone and it proves nothing: the model can
  // author `competencies` as well as `competenciesMeasured`, so on its own this
  // check only confirms the model agreed with itself. That is exactly how four
  // invented competencies shipped past 125 passing tests. The caller
  // (`draftStore.setExtractedFields`) constrains the SET first and the MAPPINGS
  // second, and the two together are what make "inherited" mean anything.
  const canonicalByKey = new Map<string, string>();
  for (const c of fields.competencies ?? []) {
    if (c && typeof c.name === "string" && c.name.trim().length > 0) {
      canonicalByKey.set(nameKey(c.name), c.name.trim());
    }
  }

  const invented: InventedCompetency[] = [];
  let changed = false;

  const nextQuestions = questions.map((q, questionIndex) => {
    if (!q || !Array.isArray(q.competenciesMeasured)) return q;

    const kept: string[] = [];
    for (const raw of q.competenciesMeasured) {
      if (typeof raw !== "string" || raw.trim().length === 0) {
        changed = true;
        continue;
      }
      const canonical = canonicalByKey.get(nameKey(raw));
      if (canonical === undefined) {
        invented.push({ name: raw, questionIndex });
        changed = true;
        continue;
      }
      // Drop a duplicate rather than emitting the same competency twice, which
      // would double-weight it and break one-rubric-per-name.
      if (kept.includes(canonical)) {
        changed = true;
        continue;
      }
      if (canonical !== raw) changed = true;
      kept.push(canonical);
    }

    const next: QuestionItem = { ...q, competenciesMeasured: kept };

    if (Array.isArray(q.rubrics)) {
      const byName = new Map<string, QuestionRubric>();
      for (const r of q.rubrics) {
        if (r && typeof r.competencyName === "string") {
          byName.set(nameKey(r.competencyName), r);
        }
      }
      const rubrics: QuestionRubric[] = kept.map((name) => {
        const existing = byName.get(nameKey(name));
        return {
          competencyName: name,
          context:
            existing && typeof existing.context === "string" ? existing.context : null,
        };
      });
      if (rubrics.length !== q.rubrics.length) changed = true;
      next.rubrics = rubrics;
    }

    return next;
  });

  if (!changed) return { fields, invented, changed: false };
  return { fields: { ...fields, questions: nextQuestions }, invented, changed: true };
}

// ---------------------------------------------------------------------------
// ZEN-327 AC2 — identity has to SURVIVE a round-trip through the model
// ---------------------------------------------------------------------------

/**
 * Restore the identity/provenance fields on competencies the model re-emitted.
 *
 * THE BUG THIS PREVENTS: the panel extractor asks the model for the whole
 * `extractedFields` snapshot each turn, and `mergePreserve` REPLACES arrays
 * wholesale. So the moment the model re-emits `competencies` without echoing
 * `id` — which models routinely do with fields they see no use for — every
 * inherited competency silently loses the identity ZEN-327 exists to carry. One
 * turn of conversation and the link back to the position is gone, with nothing
 * anywhere saying so.
 *
 * Matching is by name (case-insensitively), the only stable handle the model
 * reliably preserves.
 *
 * WHAT IS RESTORED vs WHAT IS LEFT ALONE — the line is "could the recruiter
 * legitimately have asked for this change?":
 *   - RESTORED: `id` and `source`. Provenance. The model has no business
 *     authoring them and the recruiter never edits them.
 *   - LEFT ALONE: `name`, `description`, `category`, `importance`. The wizard is
 *     an edit loop — "make Communication a 5", "reword that definition" are
 *     supported moves — so pinning these would break legitimate edits. AC1's
 *     "verbatim" is about the GENERATION move not re-rolling the set, not about
 *     freezing the scorecard against its own recruiter.
 *   - RE-DERIVED: `classification`, always from whatever `category` ends up
 *     being, so the two can never drift apart.
 */
export function reconcileCompetencies(
  prev: CompetencyItem[] | undefined,
  next: CompetencyItem[] | undefined,
): CompetencyItem[] | undefined {
  if (!Array.isArray(next)) return next;
  const prevByName = new Map<string, CompetencyItem>();
  for (const c of prev ?? []) {
    if (c && typeof c.name === "string") prevByName.set(nameKey(c.name), c);
  }

  return next.map((c) => {
    if (!c || typeof c.name !== "string") return c;
    const before = prevByName.get(nameKey(c.name));
    const category = coerceCategory(c.category) ?? before?.category;
    const id = c.id ?? before?.id;
    const source = coerceSource(c.source) ?? before?.source;
    const description = normalizeDescription(c.description);

    const out: CompetencyItem = { ...c };
    if (id !== undefined) out.id = id;

    // `source` and `category` are UNIONS, and the spread above copies whatever
    // the model wrote — so an invented value used to survive in a typed field.
    // It really happened: the model emitted `source: "default"`, which is not
    // `'match' | 'create'`, and it was persisted and served.
    //
    // Unknown values are normalised to ABSENT rather than rejecting the whole
    // competency. `source` is provenance metadata, not identity: dropping a
    // competency over a bad enum would destroy recruiter-visible content, while
    // keeping "default" would let a fabricated value leak downstream as if it
    // were a fact. Absent is the honest statement — we do not know where this
    // came from.
    if (source !== undefined) out.source = source;
    else delete out.source;

    if (category !== undefined) {
      out.category = category;
      out.classification = classificationFor(category);
    } else {
      delete out.category;
      delete out.classification;
    }
    // An absent-or-blank description must end up ABSENT, never "" — see
    // normalizeDescription for why the empty string is worse than nothing.
    if (description !== undefined) out.description = description;
    else delete out.description;
    return out;
  });
}
