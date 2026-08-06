// SPEC.md §4 — draft creation, retrieval, manual edits.

import { Router } from "express";
import { draftStore } from "../draft-store.js";
import { logEvent } from "../lib/session-log.js";

export const draftRouter = Router();

// Create a draft. Body is OPTIONAL and backward-compatible:
//   {}  → blank chat draft with the generic opening greeting (original behaviour)
//   { extractedFields?, openingMessage?, mode? }
//        → a PRE-SEEDED draft. This is the embedding seam: an external caller
//          (e.g. the position-creation agent) hands us the role + competencies it
//          already collected, plus a context-aware opening line, so the recruiter
//          continues straight into interview-specific questions instead of starting
//          from scratch. draftStore.create() already supports the seed; this route
//          just exposes it. See CONTRACT.md.
draftRouter.post("/", (req, res) => {
  const body = (req.body ?? {}) as {
    mode?: unknown;
    extractedFields?: unknown;
    openingMessage?: unknown;
    flowMode?: unknown;
    entry?: unknown;
    competencyCatalog?: unknown;
  };
  // ZEN-318 — "upload" is gone with the JD-upload path (position-specific);
  // a scorecard draft is born from chat or a template.
  const mode = body.mode === "template" ? body.mode : "chat";
  const flowMode: "quick" | "guided" =
    body.flowMode === "guided" ? "guided" : "quick";
  // ZEN-368 — a test-library draft (Flow A) has no field seed, but it is not
  // bare either: it carries the entry marker (which anchors the competency set
  // to the recruiter's future picks) and the company's competency catalog
  // (which lets the chat agent handle "add persuasion" against what actually
  // exists). See CONTRACT.md in the position repo for the wire shape.
  const entry: "test-library" | undefined =
    body.entry === "test-library" ? "test-library" : undefined;
  const seed =
    body.extractedFields || body.openingMessage || entry
      ? {
          extractedFields:
            body.extractedFields && typeof body.extractedFields === "object"
              ? (body.extractedFields as never)
              : undefined,
          openingMessage:
            body.openingMessage && typeof body.openingMessage === "object"
              ? (body.openingMessage as never)
              : undefined,
          flowMode,
          entry,
          competencyCatalog: Array.isArray(body.competencyCatalog)
            ? (body.competencyCatalog as never)
            : undefined,
        }
      : undefined;
  const draft = draftStore.create(mode, seed);
  void logEvent(draft.draftId, "draft-created", {
    mode: draft.mode,
    userId: draft.userId,
    // The draft's own resolved flags, not `Boolean(seed)` — a test-library
    // draft passes a seed object but is NOT position-seeded (ZEN-368).
    seeded: draft.seeded === true,
    entry: draft.entry ?? null,
  });

  // ZEN-322 — record what was actually inherited from the position. This is the
  // one moment the inheritance is observable; after this the competencies are
  // just "the scorecard's competencies" and there is no way to tell from the
  // draft alone how many arrived versus how many a recruiter added later.
  const inherited = draft.extractedFields.competencies ?? [];
  if (inherited.length > 0) {
    void logEvent(draft.draftId, "competencies.inherited", {
      draftId: draft.draftId,
      count: inherited.length,
      // Provenance of the SET (it came in on the seam)…
      source: seed ? "seed" : "unseeded",
      // …and the per-competency breakdown, which is what tells you whether the
      // position matched catalog rows or minted new ones. A `create`-heavy set
      // is the population most likely to be missing descriptions (ZEN-327 AC5).
      sources: {
        match: inherited.filter((c) => c.source === "match").length,
        create: inherited.filter((c) => c.source === "create").length,
        unknown: inherited.filter((c) => c.source === undefined).length,
      },
      withDescription: inherited.filter((c) => c.description !== undefined).length,
    });
  }
  const seeded = draft.chatHistory[0];
  if (seeded) {
    void logEvent(draft.draftId, "agent1-response", {
      turnIdx: 0,
      seeded: true,
      text: seeded.content,
      meta: {
        quickReplies: seeded.quickReplies ?? [],
        quickRepliesMode: seeded.quickRepliesMode ?? "single",
        nextField: seeded.nextField ?? "name",
      },
      model: "seeded",
      latencyMs: 0,
      chunks: 0,
      textDeltaCount: 0,
      toolDeltaCount: 0,
      rawToolCallArgs: null,
      fallbackUsed: false,
      requestMessages: [],
    });
  }
  res.json(draft);
});

draftRouter.get("/:id", (req, res) => {
  const draft = draftStore.get(req.params.id);
  if (!draft) {
    res.status(404).json({ error: "Draft not found" });
    return;
  }
  res.json(draft);
});

// PATCH applies a single field edit from the right panel.
// Body: { field: string (dot-path), newValue: unknown }
draftRouter.patch("/:id", (req, res) => {
  const { field, newValue } = req.body ?? {};
  if (typeof field !== "string" || field.length === 0) {
    res.status(400).json({ error: "Missing or invalid 'field'" });
    return;
  }
  const prev = draftStore.get(req.params.id);
  const prevValue = prev
    ? (field
        .split(".")
        .reduce<unknown>(
          (acc, k) =>
            acc && typeof acc === "object" ? (acc as Record<string, unknown>)[k] : undefined,
          prev.extractedFields,
        ))
    : undefined;
  const updated = draftStore.patchField(req.params.id, field, newValue);
  if (!updated) {
    res.status(404).json({ error: "Draft not found" });
    return;
  }
  void logEvent(req.params.id, "manual-edit", {
    field,
    newValue,
    prevValue,
    completionPercentage: updated.completionPercentage,
  });
  res.json(updated);
});

// ZEN-318 — `POST /:id/job-description` is GONE with the job-advert generator
// (a scorecard tool has no job-ad copy to write). Noted so a 404 here reads
// as removal, not breakage.
