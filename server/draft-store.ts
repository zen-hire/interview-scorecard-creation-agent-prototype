// SPEC.md §6 — server-side draft persistence.
// In-memory Map with optional file persistence (controlled by --persist <file>).

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { DraftState, PartialPosition } from "./types.js";
import { computeCompletion } from "./lib/completion.js";
import { loadCompanyContext } from "./lib/company-context.js";
import {
  competencyKeysOf,
  constrainCompetencySet,
  constrainToInheritedSet,
  mergeInheritedSnapshot,
  normalizeCompetencies,
  restoreInheritedIdentity,
} from "./lib/competency.js";
import { enforceSpeechAuthoringPolicy } from "./lib/speech-processing.js";
import { enforceDemoQuestion } from "./lib/demo-question.js";
import { logEvent } from "./lib/session-log.js";

class DraftStore {
  private store = new Map<string, DraftState>();
  private persistPath: string | null = null;

  enablePersistence(path: string) {
    this.persistPath = path;
    if (existsSync(path)) {
      try {
        const raw = readFileSync(path, "utf8");
        const parsed = JSON.parse(raw) as Record<string, DraftState>;
        let migrated = 0;
        for (const [id, draft] of Object.entries(parsed)) {
          if (migrateLoadedDraft(draft)) migrated++;
          this.store.set(id, draft);
        }
        console.log(
          `[draft-store] loaded ${this.store.size} drafts from ${path}` +
            (migrated > 0 ? ` (${migrated} had competencies migrated to the ZEN-330 shape)` : ""),
        );
      } catch (e) {
        console.warn(`[draft-store] could not parse ${path}, starting fresh`, e);
      }
    }
  }

  private flush() {
    if (!this.persistPath) return;
    const obj: Record<string, DraftState> = {};
    for (const [id, d] of this.store) obj[id] = d;
    writeFileSync(this.persistPath, JSON.stringify(obj, null, 2));
  }

  /**
   * Create a new draft.
   *
   * If `seed.extractedFields` is provided (JD-upload path), those fields are
   * merged into the base extractedFields and the static seeded greeting is
   * replaced with `seed.openingMessage` (typically generated from the gaps
   * the extractor couldn't fill). Without `seed`, the chat path opens with
   * the generic "What's the job title?" greeting.
   */
  create(
    mode: "chat" | "upload" | "template" = "chat",
    seed?: {
      extractedFields?: PartialPosition;
      openingMessage?: {
        content: string;
        quickReplies?: string[];
        quickRepliesMode?: "single" | "multi";
        nextField?: string;
      };
      flowMode?: "quick" | "guided";
      /** ZEN-368 — see DraftState.entry. Defaults to "position" when a field
       *  seed is present (every pre-existing caller is the position seam). */
      entry?: "position" | "test-library";
      /** ZEN-368 — see DraftState.competencyCatalog. Test-library drafts only. */
      competencyCatalog?: DraftState["competencyCatalog"];
    },
  ): DraftState {
    const now = new Date().toISOString();
    // Scorecard's scorecardContext (the system-supplied company info) is
    // populated here, not asked from the recruiter. The recruiter sees it
    // as a read-only badge in the UI.
    const baseFields: PartialPosition = {
      scorecardContext: loadCompanyContext(),
    };
    // ZEN-330: normalize the seeded competencies at the seam, so the rest of the
    // server only ever sees the canonical shape — real category values, a
    // classification derived from them, and whitespace-only descriptions already
    // collapsed to absent (ZEN-327 AC5). Doing it once here beats every reader
    // re-deriving it and disagreeing.
    const extractedFields = seed?.extractedFields
      ? {
          ...baseFields,
          ...seed.extractedFields,
          ...(seed.extractedFields.competencies !== undefined
            ? { competencies: normalizeCompetencies(seed.extractedFields.competencies) }
            : {}),
          scorecardContext: baseFields.scorecardContext,
        }
      : baseFields;

    const opener = seed?.openingMessage ?? {
      content:
        "Hi! Let's build an interview scorecard. What should we call it? (e.g. 'Frontend Developer Audio Screen', 'SDR Phone Screen', 'Customer Service Rep Interview')",
      quickReplies: [
        "Frontend Developer Audio Screen",
        "SDR Phone Screen",
        "Customer Service Rep Interview",
      ],
      quickRepliesMode: "single" as const,
      nextField: "name",
    };

    // ZEN-368 — resolve the entry. Every pre-existing caller that sends a field
    // seed is the position seam, so a field seed without an explicit entry
    // stays "position"; an explicit "test-library" is Flow A; anything else
    // (bare POST {} — smoke tests, the standalone client) has no entry at all.
    const entry: DraftState["entry"] =
      seed?.entry ??
      (seed?.extractedFields !== undefined ? "position" : undefined);

    const draft: DraftState = {
      draftId: randomUUID(),
      userId: "prototype-user",
      companyId: null,
      mode,
      chatHistory: [
        {
          role: "assistant",
          content: opener.content,
          quickReplies: opener.quickReplies,
          quickRepliesMode: opener.quickRepliesMode,
          nextField: opener.nextField,
          timestamp: now,
        },
      ],
      extractedFields,
      completionPercentage: 0,
      isComplete: false,
      totalLlmCostCents: 0,
      // ZEN-322 AC5 — remember HOW this draft was born. See DraftState.seeded.
      // ZEN-368 sharpened this: "seeded" means born FROM A POSITION, which is
      // now exactly `entry === "position"` — a test-library draft is not
      // seeded (nothing was inherited), it is ANCHORED (see below).
      seeded: entry === "position",
      ...(entry !== undefined ? { entry } : {}),
      ...(seed?.competencyCatalog !== undefined
        ? { competencyCatalog: seed.competencyCatalog }
        : {}),
      // ZEN-322 AC1 — freeze the inherited set NOW, while it is still exactly
      // what the position sent. `undefined` on a bare draft (nothing to
      // inherit); `[]` on a seeded draft that arrived empty, which is what makes
      // the refusal stick on every later turn. See DraftState.inheritedCompetencyKeys.
      //
      // ZEN-368 — a TEST-LIBRARY draft starts with the anchor `[]` on purpose:
      // same mechanism, different author. The model may never write the set;
      // the recruiter's PICKS (a manual panel edit → patchField) are what
      // extend the anchor, exactly as a hand-added competency does on Flow B.
      ...(entry === "position"
        ? {
            inheritedCompetencyKeys: competencyKeysOf(extractedFields.competencies),
            // The records behind those keys, so a competency the recruiter
            // removes can be restored as itself — same id, same definition —
            // rather than as a bare name. See DraftState.inheritedCompetencies.
            inheritedCompetencies: mergeInheritedSnapshot(
              undefined,
              extractedFields.competencies,
            ),
          }
        : entry === "test-library"
          ? { inheritedCompetencyKeys: [], inheritedCompetencies: [] }
          : {}),
      flowMode: seed?.flowMode ?? "quick",
      createdAt: now,
      updatedAt: now,
    };
    // Recompute completion now that fields may be seeded.
    const { percentage, isComplete } = computeCompletion(draft.extractedFields);
    draft.completionPercentage = percentage;
    draft.isComplete = isComplete;
    this.store.set(draft.draftId, draft);
    this.flush();
    return draft;
  }

  get(id: string): DraftState | undefined {
    return this.store.get(id);
  }

  update(id: string, patch: Partial<DraftState>): DraftState | undefined {
    const draft = this.store.get(id);
    if (!draft) return undefined;
    Object.assign(draft, patch, { updatedAt: new Date().toISOString() });
    this.flush();
    return draft;
  }

  /**
   * Replace extractedFields wholesale (Agent 3 output) and recompute completion.
   *
   * ZEN-322 AC4 — this is the CHOKEPOINT for the inherited-set guard, and it is
   * here rather than at any one call site on purpose. Every path that writes
   * AI-generated fields lands here: the post-user panel pass, the auto-fire
   * generation pass, and the deterministic chip fast-path. Guarding one of them
   * would leave the other two open, and the next code path anyone adds would be
   * open by default. Guarding the store means a question can never reach a draft
   * measuring a competency the scorecard does not have, however it got there.
   *
   * The chip fast-path never touches competencies or questions, so the guard is
   * a cheap no-op there rather than a special case.
   *
   * TWO guards run here, in this order, and the order is the whole fix:
   *   1. the competency SET is held to the draft's inherited anchor;
   *   2. every question's mappings are held to the resulting set.
   * Running only (2) — which is what shipped first — proves nothing, because the
   * model authors both sides and they agree with each other.
   *
   * A restore step runs BEFORE both (step 0). It is not a third guard: it admits
   * nothing, it only re-attaches server-held identity to names the anchor was
   * always going to allow.
   */
  setExtractedFields(id: string, fields: PartialPosition): DraftState | undefined {
    const draft = this.store.get(id);
    if (!draft) return undefined;

    // ZEN-332 AC1/AC2 — the speech-processing policy runs FIRST, at this same
    // chokepoint and for the same reason the competency guards live here:
    // every AI write lands here, so a speech question the prompt failed to
    // suppress can never reach a draft however it got emitted. It runs BEFORE
    // the competency guards so a rejected speech question is reported once, as
    // what it is (a whole question production would discard), rather than
    // first shedding its mappings into `competency.invented` noise. A no-op
    // when `SPEECH_PROCESSING_AUTHORABLE` is on — see lib/speech-processing.ts.
    if (fields.questions !== undefined) {
      const speech = enforceSpeechAuthoringPolicy(fields.questions);
      for (const gone of speech.removed) {
        console.warn(
          `[draft-store] speech-processing question ${gone.index} ("${gone.text.slice(0, 60)}") was AI-authored — removed; the ATS supplies this group itself`,
        );
        void logEvent(id, "speech.question.rejected", {
          draftId: id,
          questionIndex: gone.index,
          text: gone.text,
        });
        for (const competencyName of gone.competenciesMeasured) {
          console.warn(
            `[draft-store] competency "${competencyName}" was assigned to that speech-processing question — stripped; the group measures the system's English trio and nothing else`,
          );
          void logEvent(id, "speech.competency.rejected", {
            draftId: id,
            competencyName,
          });
        }
      }
      if (speech.removed.length > 0) {
        fields = { ...fields, questions: speech.questions };
      }
    }

    // ZEN-319 AC1/AC3 — exactly one demo question, always the fixed
    // platform-familiarisation text, whatever the model wrote. Runs after the
    // speech policy (both prune the question set; demo insertion should see
    // the final set) and, like it, guarantees what the prompt merely asks.
    if (fields.questions !== undefined) {
      const demo = enforceDemoQuestion(fields.questions);
      for (const text of demo.replaced) {
        console.log(
          `[draft-store] AI-authored demo question ("${text.slice(0, 60)}") replaced with the fixed platform-familiarisation text`,
        );
      }
      if (demo.changed) fields = { ...fields, questions: demo.questions };
    }

    // 0. RESTORE. A competency the recruiter removed earlier and has now asked
    //    back arrives from the model with nothing but a name — it left the
    //    draft, so the model has not seen its id or its definition for several
    //    turns. Put those back from the server's own snapshot BEFORE the guards
    //    run, so what the guard then admits is the real competency rather than a
    //    hollow namesake (and so a fabricated id never gets the chance to stick).
    //
    //    This is not a hole in the guard: it only ever fills in names the
    //    position already sent. Anything else still falls through to step 1 and
    //    is rejected there.
    if (fields.competencies !== undefined) {
      const restore = restoreInheritedIdentity(
        draft.extractedFields.competencies,
        fields.competencies,
        draft.inheritedCompetencies,
      );
      if (restore.changed) {
        fields = { ...fields, competencies: restore.competencies };
        for (const name of restore.restored) {
          console.log(
            `[draft-store] competency "${name}" was inherited and is being restored — identity taken from the position, not the model`,
          );
          // ZEN-331 — `surface` says WHO restored it: this path is the model
          // acting on a chat request; the recruiter's own panel re-add logs
          // from patchField with surface "panel".
          void logEvent(id, "competency.restored", { draftId: id, name, surface: "chat" });
        }
      }
    }

    // 1. The SET. Anchored to something no model can write.
    if (fields.competencies !== undefined) {
      const set = constrainCompetencySet(
        fields.competencies,
        draft.inheritedCompetencyKeys,
      );
      for (const bad of set.rejected) {
        console.error(
          `[draft-store] competency "${bad.name}" is not in this scorecard's inherited set — rejected`,
        );
        void logEvent(id, "competency.invented", {
          draftId: id,
          name: bad.name,
          field: "competencies",
          index: bad.index,
        });
      }
      if (set.changed) fields = { ...fields, competencies: set.competencies };
    }

    // 2. The MAPPINGS, against the set that just survived step 1.
    const guarded = constrainToInheritedSet(fields);
    for (const bad of guarded.invented) {
      console.error(
        `[draft-store] question ${bad.questionIndex} measured "${bad.name}", which is not an inherited competency — stripped`,
      );
      void logEvent(id, "competency.invented", {
        draftId: id,
        name: bad.name,
        field: "competenciesMeasured",
        questionIndex: bad.questionIndex,
      });
    }
    fields = guarded.fields;

    draft.extractedFields = fields;
    const { percentage, isComplete } = computeCompletion(fields);
    draft.completionPercentage = percentage;
    draft.isComplete = isComplete;
    draft.updatedAt = new Date().toISOString();
    this.flush();
    return draft;
  }

  /**
   * Apply manual edit from right-panel pill. Top-level replacement, not deep
   * merge. SPEC.md §12.
   *
   * ZEN-322 — this path is DELIBERATELY NOT subject to the inherited-set guard.
   * The guard exists to stop the MODEL inventing competencies; a recruiter
   * adding one by hand is a decision, not a hallucination, and the panel already
   * constrains those adds to the canonical vocabulary on the position side
   * (BKL-013). Routing manual edits through the same rejection would silently
   * delete the recruiter's own work.
   *
   * But it cannot simply be exempt either: the anchor has to LEARN the addition.
   * Otherwise the very next model write re-emits the recruiter's new competency,
   * the guard sees a name outside the anchor, and deletes it — the recruiter
   * watches their addition vanish one turn after making it, with a
   * `competency.invented` line blaming the model for it.
   *
   * So a manual edit that touches competencies EXTENDS the anchor. The set means
   * "names legitimately on this scorecard": inherited from the position, plus
   * whatever a human deliberately added. It never shrinks — a competency the
   * recruiter removes can still be re-added by hand later, and re-widening the
   * anchor on removal would be a way to smuggle names back in.
   */
  patchField(
    id: string,
    field: string,
    newValue: unknown,
  ): DraftState | undefined {
    const draft = this.store.get(id);
    if (!draft) return undefined;
    // ZEN-331 AC1/AC2 — remember what was on the scorecard BEFORE this edit,
    // so a re-add of a previously-removed inherited competency is visible as
    // the RESTORE it is (logged below with surface "panel").
    const keysBefore = new Set(competencyKeysOf(draft.extractedFields.competencies));
    const anchorBefore = draft.inheritedCompetencyKeys
      ? new Set(draft.inheritedCompetencyKeys)
      : null;
    setByPath(draft.extractedFields as unknown as Record<string, unknown>, field, newValue);

    if (anchorBefore && field.split(".")[0] === "competencies") {
      for (const c of draft.extractedFields.competencies ?? []) {
        const k = typeof c?.name === "string" ? c.name.trim().toLowerCase() : "";
        if (k && !keysBefore.has(k) && anchorBefore.has(k)) {
          void logEvent(id, "competency.restored", {
            draftId: id,
            name: c.name,
            surface: "panel",
          });
        }
      }
    }

    if (draft.inheritedCompetencyKeys !== undefined && field.split(".")[0] === "competencies") {
      const merged = new Set(draft.inheritedCompetencyKeys);
      for (const k of competencyKeysOf(draft.extractedFields.competencies)) merged.add(k);
      draft.inheritedCompetencyKeys = Array.from(merged);
      // Keep the records in step with the keys — same rule, one level down: a
      // human's add joins the set, and nothing is ever removed from it, so a
      // competency the recruiter adds and later deletes stays restorable as
      // itself. Refreshes existing entries too, so a reworded description is
      // what comes back, not the original.
      draft.inheritedCompetencies = mergeInheritedSnapshot(
        draft.inheritedCompetencies,
        draft.extractedFields.competencies,
      );
      // ZEN-368 — on a test-library draft this manual write IS the pick step:
      // the recruiter choosing what the test measures. The anchor above just
      // learned their choice; record the moment, because after this the set is
      // indistinguishable from any other scorecard state.
      if (draft.entry === "test-library") {
        void logEvent(id, "flowA.competencies.picked", {
          draftId: id,
          count: (draft.extractedFields.competencies ?? []).length,
        });
      }
    }
    draft.lastManualEdit = {
      field,
      newValue,
      timestamp: new Date().toISOString(),
    };
    const { percentage, isComplete } = computeCompletion(draft.extractedFields);
    draft.completionPercentage = percentage;
    draft.isComplete = isComplete;
    draft.updatedAt = new Date().toISOString();
    this.flush();
    return draft;
  }

  appendMessage(
    id: string,
    msg: DraftState["chatHistory"][number],
  ): DraftState | undefined {
    const draft = this.store.get(id);
    if (!draft) return undefined;
    draft.chatHistory.push(msg);
    draft.updatedAt = new Date().toISOString();
    this.flush();
    return draft;
  }

  /**
   * ZEN-317 — undo the last appended message, but only if it is the one the
   * caller thinks it is.
   *
   * WHY: when a turn dies (the chat agent throws), the user's message has
   * already been persisted but no assistant reply ever follows. Left alone,
   * the draft holds a dangling user turn, and when the recruiter hits retry
   * the same text is appended a SECOND time — so the model sees the message
   * twice and the transcript shows it twice. Rolling the message back makes a
   * failed turn a true no-op on chat history, which is what "retrying loses
   * nothing" has to mean.
   *
   * The `expect` guard makes this safe against races: if anything else got
   * appended in the meantime we leave the history alone rather than eating an
   * unrelated message.
   */
  removeLastMessageIfMatches(
    id: string,
    expect: { role: "user" | "assistant"; content: string },
  ): { removed: boolean; draft: DraftState | undefined } {
    const draft = this.store.get(id);
    if (!draft) return { removed: false, draft: undefined };
    const last = draft.chatHistory[draft.chatHistory.length - 1];
    if (!last || last.role !== expect.role || last.content !== expect.content) {
      return { removed: false, draft };
    }
    draft.chatHistory.pop();
    draft.updatedAt = new Date().toISOString();
    this.flush();
    return { removed: true, draft };
  }

  /**
   * ZEN-317 — add one LLM call's estimated spend to the draft's running total,
   * which `DRAFT_COST_CAP_CENTS` is checked against.
   *
   * `totalLlmCostCents` has existed on `DraftState` since the fork but was
   * initialised to 0 and never touched. This is the only writer.
   */
  addLlmCost(id: string, cents: number): DraftState | undefined {
    const draft = this.store.get(id);
    if (!draft) return undefined;
    if (!Number.isFinite(cents) || cents <= 0) return draft;
    draft.totalLlmCostCents = (draft.totalLlmCostCents ?? 0) + cents;
    draft.updatedAt = new Date().toISOString();
    this.flush();
    return draft;
  }
}

/**
 * ZEN-330 — bring one draft loaded from disk up to the current competency shape.
 *
 * A `drafts.json` written before this ticket holds the invented categories
 * ("Soft", "Hard", …) and no `id` / `classification` / `source`. Those drafts
 * must keep opening: the whole point of `--persist` is that a session survives a
 * server restart, and throwing here would take down startup for every draft
 * because one old one is stale.
 *
 * So this DEGRADES rather than rejecting — legacy categories are translated,
 * unrecognisable ones are dropped to absent, and anything with no usable name is
 * removed. Mutates in place (the caller owns the object) and reports whether it
 * changed anything, purely so startup can say so out loud instead of migrating
 * silently.
 */
function migrateLoadedDraft(draft: DraftState): boolean {
  try {
    const current = draft?.extractedFields?.competencies;
    if (!Array.isArray(current) || current.length === 0) return false;
    const before = JSON.stringify(current);
    const normalized = normalizeCompetencies(current);
    if (JSON.stringify(normalized) === before) return false;
    draft.extractedFields.competencies = normalized;
    return true;
  } catch (e) {
    // A malformed draft must not stop the other drafts from loading.
    console.warn("[draft-store] could not migrate a persisted draft's competencies", e);
    return false;
  }
}

// Dot-path setter — supports "name" and "requirements.workExperience".
function setByPath(obj: Record<string, unknown>, path: string, value: unknown) {
  const parts = path.split(".");
  let cursor: Record<string, unknown> = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i]!;
    if (typeof cursor[key] !== "object" || cursor[key] === null) {
      cursor[key] = {};
    }
    cursor = cursor[key] as Record<string, unknown>;
  }
  cursor[parts[parts.length - 1]!] = value;
}

export const draftStore = new DraftStore();
