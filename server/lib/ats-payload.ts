// ZEN-323 — the ATS-shaped save payload: what Phase B actually sends.
//
// The ATS's one-call door for an agent-built scorecard is
// `POST /scorecard-agent/save` (`SaveScorecardTestDto` in
// `zenhire-api/src/app/resources/scorecard-agent/`). The 2026-08-06 decision
// (product owner) is to target the **FIXED-UP** version of that door: its
// format PLUS the repairs Phase B makes to it — real question `importance`,
// a truthful demo-group flag, `job_description` optional. Today's door
// flattens all three (hardcoded `importance: 1`, `isInDemo: false`) and
// REQUIRES a job description this agent has no concept of; those repairs are
// specified field-by-field in `docs/ats-contract-gaps.md`, which is this
// module's twin deliverable.
//
// Everything the agent produces that has NO slot even on the fixed-up door
// rides in `zenhire_extensions` — one clearly-marked area, never silently
// dropped (AC2). The most valuable passenger is the per-(question,competency)
// scoring guidance: the ATS DATABASE already has a home for it
// (`willBeScoredByAiMicroDimIds[].customSkillsContext`, feeding the
// custom-skills ML lambda) — only the doorway is too narrow (B1).
//
// ── Lexical, verified (AC4) ─────────────────────────────────────────────
// The door takes PLAIN text: `saveScorecardTest` wraps `question.text` into a
// single-paragraph Lexical envelope ITSELF (inline template literal — note
// for Phase B: raw string interpolation, so a double-quote in the text breaks
// the JSON; and when `english_assessment` is true it skips wrapping
// entirely). So this payload sends plain text and does NOT carry the
// prototype's own multi-paragraph `textLexical` envelope through the door —
// the two envelopes verifiably do NOT match (ours splits \n\n into
// paragraphs; the ATS's puts everything in one), and ours was never needed
// on this path. It stays available in `zenhire_extensions` for renderers.

import { CompetencyItem, QuestionItem, ScorecardOutput } from "../types.js";
import { logEvent } from "./session-log.js";
import { totalDurationSeconds } from "./time-budget.js";

// The FIXED-UP door body. Fields marked [B4]/[B1] do not exist on today's
// DTO — they are the repairs/widenings the gap document specifies.
export interface AtsSaveScorecardPayload {
  position: string;
  // job_description DELIBERATELY ABSENT — optional on the fixed-up door
  // (today it is required; gap doc #1). The agent has no job ad to send.
  competencies: Array<{
    name: string;
    /** Prototype ids are synthetic (md_<hash>) — not Mongo ids, so today's
     *  door falls back to name-lookup-or-create, which is the behaviour we
     *  want until real microDimIds cross the seam (epic §12.8). */
    id?: string;
    definition: string;
    is_custom: boolean;
    scored_by: string;
    category?: string;
    isSpeechProcessing: boolean;
  }>;
  questions: Array<{
    /** PLAIN text — the door builds the Lexical envelope itself (AC4). */
    text: string;
    competencies_measured: string[];
    /** 1-based; REQUIRED by the door (@Min(1)) — its absence was a hard 400. */
    order: number;
    timeLimit: number;
    preparationTime: number;
    /** [B4] honoured instead of the door's hardcoded `importance: 1`. */
    importance: number;
    /** [B4] truthful demo-group flag instead of the hardcoded `false`. */
    isInDemo: boolean;
    isSpeechProcessing: boolean;
  }>;
  /** Semantics unclear on the ATS side (it also toggles the Lexical wrap —
   *  gap doc #6). `false` = the door wraps our plain text, which is what we
   *  want rendered. */
  english_assessment: boolean;
  sessionId?: string;
  /** Everything with no slot on the fixed-up door. One marked area (AC2). */
  zenhire_extensions: {
    name?: string;
    interviewType?: string;
    audioOnly?: boolean;
    /** Prep-INCLUSIVE (ZEN-321) — the ATS counts answer time only. */
    totalTimeLimitSeconds?: number;
    /** Recomputed from the emitted questions under the same definition. */
    actualDurationSeconds: number;
    /** 1–5 recruiter weight per competency name — no ATS slot. */
    competencyImportance: Record<string, number>;
    /** [B1] per-(question, competency) scoring guidance, keyed by question
     *  order → competency name. DB home exists (customSkillsContext); the
     *  door has no field. The single most valuable output of this agent. */
    questionRubrics: Record<string, Record<string, string>>;
    /** The prototype's own multi-paragraph Lexical, per question order —
     *  NOT sent through the door (see header). */
    textLexical: Record<string, string>;
    questionCategories: Record<string, string>;
    antifraudSettings?: unknown;
    percentiles?: unknown;
    connectToAi?: boolean;
  };
}

function definitionOf(c: CompetencyItem): string {
  return c.description ?? "";
}

function scoredBy(c: CompetencyItem): string {
  // The door's only consumer of this value lower-cases and compares to "ai"
  // (it derives connectToAi from it). SID sent "AI"; keep that casing.
  return c.willBeScoredByAi ? "AI" : "human";
}

export function toAtsSaveScorecardPayload(
  scorecard: ScorecardOutput,
  opts: { draftId?: string | null } = {},
): AtsSaveScorecardPayload {
  const questions = scorecard.questions ?? [];
  const competencies = scorecard.competencies ?? [];

  const questionRubrics: Record<string, Record<string, string>> = {};
  const textLexical: Record<string, string> = {};
  const questionCategories: Record<string, string> = {};

  const outQuestions = questions.map((q: QuestionItem, i: number) => {
    const order = i + 1;
    const rubricEntries = (q.rubrics ?? []).filter(
      (r) => typeof r.context === "string" && r.context.trim().length > 0,
    );
    if (rubricEntries.length > 0) {
      questionRubrics[String(order)] = Object.fromEntries(
        rubricEntries.map((r) => [r.competencyName, r.context as string]),
      );
    }
    const lex = (q as QuestionItem & { textLexical?: string }).textLexical;
    if (typeof lex === "string" && lex.length > 0) {
      textLexical[String(order)] = lex;
    }
    if (q.category) questionCategories[String(order)] = q.category;
    return {
      text: q.text,
      competencies_measured: q.competenciesMeasured ?? [],
      order,
      timeLimit: q.timeLimit,
      preparationTime: q.preparationTime,
      importance: q.importance,
      isInDemo: q.group === "demo",
      isSpeechProcessing: q.group === "speechProcessing" || q.isSpeechProcessing === true,
    };
  });

  const payload: AtsSaveScorecardPayload = {
    position: scorecard.role,
    competencies: competencies.map((c) => ({
      name: c.name,
      ...(c.id ? { id: c.id } : {}),
      definition: definitionOf(c),
      is_custom: c.source === "create",
      scored_by: scoredBy(c),
      ...(c.category ? { category: c.category } : {}),
      isSpeechProcessing: false,
    })),
    questions: outQuestions,
    english_assessment: false,
    ...(opts.draftId ? { sessionId: opts.draftId } : {}),
    zenhire_extensions: {
      ...(scorecard.name ? { name: scorecard.name } : {}),
      ...(scorecard.interviewType ? { interviewType: scorecard.interviewType } : {}),
      ...(scorecard.audioOnly !== undefined ? { audioOnly: scorecard.audioOnly } : {}),
      ...(scorecard.totalTimeLimit !== undefined
        ? { totalTimeLimitSeconds: scorecard.totalTimeLimit }
        : {}),
      actualDurationSeconds: totalDurationSeconds(questions),
      competencyImportance: Object.fromEntries(
        competencies.map((c) => [c.name, c.importance]),
      ),
      questionRubrics,
      textLexical,
      questionCategories,
      ...(scorecard.antifraudSettings !== undefined
        ? { antifraudSettings: scorecard.antifraudSettings }
        : {}),
      ...(scorecard.percentiles !== undefined ? { percentiles: scorecard.percentiles } : {}),
      ...(scorecard.connectToAi !== undefined ? { connectToAi: scorecard.connectToAi } : {}),
    },
  };

  // AC2's observability: how big is the gap, really. Names the extension
  // fields actually used on this scorecard, so the size of the contract gap
  // is a number in the logs rather than a theory.
  const extensionFieldsUsed = Object.entries(payload.zenhire_extensions)
    .filter(([, v]) =>
      v !== undefined &&
      (typeof v !== "object" || v === null || Object.keys(v as object).length > 0),
    )
    .map(([k]) => k);
  if (opts.draftId && extensionFieldsUsed.length > 0) {
    void logEvent(opts.draftId, "finalize.shape.extension_used", {
      draftId: opts.draftId,
      fieldNames: extensionFieldsUsed,
    });
  }

  return payload;
}
