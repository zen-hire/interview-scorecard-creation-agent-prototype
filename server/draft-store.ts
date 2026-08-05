// SPEC.md §6 — server-side draft persistence.
// In-memory Map with optional file persistence (controlled by --persist <file>).

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { DraftState, PartialPosition } from "./types.js";
import { computeCompletion } from "./lib/completion.js";
import { loadCompanyContext } from "./lib/company-context.js";
import { constrainToInheritedSet, normalizeCompetencies } from "./lib/competency.js";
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
      seeded: Boolean(seed),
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
   */
  setExtractedFields(id: string, fields: PartialPosition): DraftState | undefined {
    const draft = this.store.get(id);
    if (!draft) return undefined;

    const guarded = constrainToInheritedSet(fields);
    for (const bad of guarded.invented) {
      console.error(
        `[draft-store] question ${bad.questionIndex} measured "${bad.name}", which is not an inherited competency — stripped`,
      );
      void logEvent(id, "competency.invented", {
        draftId: id,
        name: bad.name,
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

  // Apply manual edit from right-panel pill. Top-level replacement, not deep merge.
  // SPEC.md §12.
  patchField(
    id: string,
    field: string,
    newValue: unknown,
  ): DraftState | undefined {
    const draft = this.store.get(id);
    if (!draft) return undefined;
    setByPath(draft.extractedFields as unknown as Record<string, unknown>, field, newValue);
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
