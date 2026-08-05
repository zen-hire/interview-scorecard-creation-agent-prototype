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
