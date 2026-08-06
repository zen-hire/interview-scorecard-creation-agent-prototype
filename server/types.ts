// Interview Scorecard data model. Targets the production preinterview-test
// shape but simplified for V1: plain-text question content (wrapped to
// Lexical at finalize), 4-band scoring rubrics, three question groups
// (Demo / Default / Speech Processing).

// ---------- enums ----------

export type InterviewType = "1-way-audio" | "1-way-video" | "2-way-live";

/**
 * ZEN-330 — production's competency categories, verbatim. These five strings
 * are the ONLY values that exist; there is no sixth.
 *
 * They replace an invented set ("Soft" | "Hard" | "Personality" | "Language" |
 * "Value") that this prototype made up while it was still generating its own
 * competencies. Nothing upstream ever emitted those, so every scorecard built
 * before this change carried categories production would not recognise. Drafts
 * persisted with the old values are migrated on load — see
 * `lib/competency.ts` `LEGACY_CATEGORY_ALIASES`.
 *
 * Declared as a const array so the type and the runtime validator cannot drift.
 */
export const COMPETENCY_CATEGORIES = [
  "Job Related Skills - Soft",
  "Job Related Skills - Hard",
  "Personality Traits & Culture Fit",
  "Cognitive abilities",
  "Language skills",
] as const;

export type CompetencyCategory = (typeof COMPETENCY_CATEGORIES)[number];

/**
 * Derived from `category` by production's own mapping — never sent independently
 * and never guessed. Hard/Soft map to themselves; everything else, including an
 * unknown or absent category, is `exclude`. See `classificationFor()`.
 */
export type CompetencyClassification = "hard" | "soft" | "exclude";

/**
 * Where a competency came from on the position side: `match` = it resolved to a
 * row in the skills catalog, `create` = it was minted from an unmatched skill
 * the recruiter typed. A `create` competency legitimately has NO description —
 * that is the fallback case ZEN-327 AC5 exists for, not a bug.
 */
export type CompetencySource = "match" | "create";

export type QuestionCategory =
  | "behavioral"
  | "situational"
  | "technical"
  | "hypothetical"
  | "scenario"
  | "general";

export type QuestionGroupKey = "demo" | "default" | "speechProcessing";

// ---------- competency ----------

export interface ScoringRubricBand {
  range: [number, number];
  description: string;
}

/**
 * ZEN-330 — the shape that actually arrives at `POST /api/draft` from the
 * position app, per competency.
 *
 * WHY SO MUCH IS OPTIONAL. A draft can be born two ways, and only one of them
 * carries provenance:
 *
 *   - SEEDED (the canon path, ZEN-322): the position app sends `id`, `category`,
 *     `classification` and `source` on every competency. All four are present.
 *   - UNSEEDED (`POST /api/draft {}` — this repo's own smoke/canned-scenario
 *     tests and the dead-end standalone client): there is no position behind the
 *     draft, so there is no catalog id to carry and no provenance to record.
 *
 * Marking the provenance fields required would therefore be a lie about the
 * unseeded path, and would force us to mint fake ids just to satisfy the
 * compiler — which is exactly the drift `id` exists to prevent. `name` is the
 * one field both paths always have, so it is the one field that stays required
 * alongside the scoring fields.
 */
export interface CompetencyItem {
  /**
   * ZEN-327 AC2 — carried for IDENTITY, never for lookup.
   *
   * ⚠️ This service must NEVER gain database access to resolve this id. It is
   * deliberately a black box reached only over HTTP (see the service contract
   * referenced from `routes/draft.ts`), and a lookup would break both that
   * boundary and the story about porting this agent elsewhere.
   *
   * A snapshot is also arguably the more correct model: the scorecard was
   * authored against the definition that was true at authoring time, and a
   * description someone rewrites a year later must not silently change what an
   * existing scorecard means.
   *
   * Absent on unseeded drafts, which have no position and therefore no catalog
   * row to point at.
   */
  id?: string;
  name: string;
  description?: string;
  /** Absent only on unseeded drafts. Migrated on load if it holds a legacy value. */
  category?: CompetencyCategory;
  /** Derived from `category`; see `classificationFor()`. Never guessed. */
  classification?: CompetencyClassification;
  /** Absent on unseeded drafts — nothing minted them from a position. */
  source?: CompetencySource;
  importance: number; // 1-5
  willBeScoredByAi: boolean;
  rubric?: ScoringRubricBand[];
}

// ---------- question ----------

export interface QuestionRubric {
  competencyName: string;
  context: string | null;
}

export interface QuestionItem {
  text: string;
  category: QuestionCategory;
  timeLimit: number;
  preparationTime: number;
  importance: number;
  group: QuestionGroupKey;
  isSpeechProcessing: boolean;
  competenciesMeasured: string[];
  rubrics?: QuestionRubric[];
}

// ---------- scorecard-level ----------

export interface ScorecardContext {
  id?: string;
  name: string;
  description?: string;
  industry?: string;
  sizeRange?: string;
}

export interface AntifraudSettings {
  detectAiAnswers: { enabled: boolean };
}

export interface PercentileBands {
  low: number;
  medium: number;
  top: number;
}

export interface PartialScorecard {
  name?: string;
  role?: string;
  shortDescription?: string;
  hrDescription?: string | null;
  candidateInstructions?: string | null;
  interviewType?: InterviewType;
  audioOnly?: boolean;
  totalTimeLimit?: number;
  scorecardContext?: ScorecardContext;
  competencies?: CompetencyItem[];
  questions?: QuestionItem[];
  antifraudSettings?: AntifraudSettings;
  percentiles?: PercentileBands;
  connectToAi?: boolean;
}

export type ScorecardOutput = PartialScorecard & {
  name: string;
  role: string;
  interviewType: InterviewType;
  totalTimeLimit: number;
  competencies: CompetencyItem[];
  questions: QuestionItem[];
};

// ---------- chat / draft store ----------

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
  quickReplies?: string[];
  quickRepliesMode?: "single" | "multi";
  nextField?: string;
  timestamp: string;
}

export interface ManualEdit {
  field: string;
  newValue: unknown;
  timestamp: string;
}

export interface DraftState {
  draftId: string;
  userId: string;
  companyId: string | null;
  mode: "chat" | "import" | "template";
  chatHistory: ChatMessage[];
  extractedFields: PartialScorecard;
  completionPercentage: number;
  isComplete: boolean;
  totalLlmCostCents: number;
  /**
   * ZEN-322 AC5 — was this draft created FROM a position (the canon path), or
   * bare?
   *
   * Recorded at creation rather than inferred later from field contents,
   * because the two are not the same question and the inference is wrong in
   * exactly the case that matters: a seeded draft whose competencies are empty
   * looks identical to a bare one once you are only reading `extractedFields`.
   * Those two must behave differently — the first refuses to generate, the
   * second generates with a warning — so the fact has to be remembered, not
   * reconstructed.
   *
   * Optional so drafts persisted before this field existed still load; absent
   * is read as "not seeded", which is the safe direction (it warns rather than
   * refusing, so an old draft never becomes unusable).
   */
  seeded?: boolean;
  /**
   * ZEN-368 — HOW this draft was entered, which decides who chooses the
   * competencies. The governing principle is
   * `job data → the recruiter → (never) AI guesses`:
   *
   *   - `"position"` (Flow B): born from a position; competencies are the
   *     position's, inherited. Implies `seeded: true`.
   *   - `"test-library"` (Flow A): born from the test library with no position
   *     behind it. There is NO job data, so the RECRUITER is the source: the
   *     agent ASKS which competencies to measure and the recruiter picks (or
   *     creates). The anchor starts `[]` — the model may never author the set.
   *   - `undefined` (bare): this repo's own smoke/canned-scenario drafts and
   *     the dead-end standalone client. ZEN-322 AC5 deliberately lets these
   *     generate unconstrained (with a warning); Flow A does NOT change that.
   */
  entry?: "position" | "test-library";
  /**
   * ZEN-368 — the company's competency catalog, sent by the position app when
   * a test-library draft is created (names + descriptions + categories, no
   * ids needed). It exists so the CHAT agent can honour "offer the closest
   * existing competencies, explained from their descriptions" when the
   * recruiter asks for something the library does not have — without this
   * service gaining database access (still a black box; the catalog is data
   * on the wire, like the seed). Absent on position-seeded and bare drafts.
   */
  competencyCatalog?: Array<{
    name: string;
    description?: string;
    category?: string;
  }>;
  /**
   * ZEN-322 AC1/AC5 — the competency names this scorecard is ALLOWED to carry,
   * as lowercased name-keys. The anchor the inherited-set guard validates against.
   *
   * WHY IT IS STORED SEPARATELY FROM `extractedFields.competencies`. The first
   * version of the guard derived "the inherited set" from the competencies array
   * it was in the middle of writing, on the premise that nothing else authored
   * that array. The premise was false: the model authors it too. So when it
   * invented four competencies AND the question mappings to match, the two
   * agreed with each other and the guard passed them — it was checking internal
   * consistency, not inheritance. Found in live dev validation, after 125 unit
   * tests had passed.
   *
   * An anchor is only meaningful if the model cannot write it, so this lives on
   * the draft, is set once at seed time, and is never fed to an LLM.
   *
   * The three states are all distinct and all load-bearing:
   *   - `undefined` → unseeded draft. No position, so no inheritance to enforce;
   *     the guard does not constrain membership (product owner's decision that
   *     the bare path may still generate).
   *   - `[]` (empty) → SEEDED but nothing was inherited. The model may not author
   *     competencies at all, which is what makes the refusal sticky on every
   *     turn instead of only the first.
   *   - non-empty → seeded normally. Membership is frozen to these names.
   *
   * Recruiter manual adds via `patchField` EXTEND it — see that method. The set
   * means "names legitimately on this scorecard", and a human adding one is
   * legitimate; a model adding one is not.
   */
  inheritedCompetencyKeys?: string[];
  /**
   * ZEN-322 (restore) — the inherited competency RECORDS, parallel to
   * `inheritedCompetencyKeys` and written by exactly the same two places (seed
   * time, and a recruiter's manual panel edit). Never written by a model.
   *
   * The anchor above holds lowercased KEYS, because all it has to answer is "is
   * this name allowed?". That is not enough for the two things a RESTORE needs:
   * the competency's real spelling ("System Design", not "system design"), and
   * what it WAS — its `id`, `description`, `category` and `source` leave the
   * draft when the recruiter removes it, so putting it back from the name alone
   * returns a hollow competency with no link to the position.
   *
   * Membership is still the anchor's job and only the anchor's job; this is a
   * lookup table. Absent on drafts persisted before it existed and on unseeded
   * drafts — both degrade to "restore by name only", never to an error.
   */
  inheritedCompetencies?: CompetencyItem[];
  lastManualEdit?: ManualEdit;
  // How the recruiter wants to build the scorecard. "quick" = generate the
  // full draft and let them tweak; "guided" = the agent walks them through
  // reviewing competencies → questions → mapping step by step. Drives the
  // state-recap's narration/review behavior. Defaults to "quick".
  flowMode?: "quick" | "guided";
  createdAt: string;
  updatedAt: string;
}

// ---------- required-field set ----------

export const REQUIRED_FIELDS = [
  "name",
  "role",
  "interviewType",
  "totalTimeLimit",
  "competencies",
  "questions",
] as const;

export type RequiredField = (typeof REQUIRED_FIELDS)[number];

export const REQUIRED_FIELD_PATHS: Record<RequiredField, string> = {
  name: "name",
  role: "role",
  interviewType: "interviewType",
  totalTimeLimit: "totalTimeLimit",
  competencies: "competencies",
  questions: "questions",
};

// ---------- aliases for backward-compat with code copied from position-creation ----------

// Some imports in the cloned codebase reference `PartialPosition`. Alias
// to PartialScorecard so they keep compiling without a rename pass.
// Strip these aliases out once the codebase is fully scorecard-native.
export type PartialPosition = PartialScorecard;
// CompanyContext (used by company-context.ts) is the same shape as
// ScorecardContext — alias for compat.
export type CompanyContext = ScorecardContext;
