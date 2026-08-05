// SPEC.md §4 Phase 4 — POST /api/finalize.

import { Router } from "express";
import { finalizeDraft } from "../orchestrator.js";

export const finalizeRouter = Router();

finalizeRouter.post("/", async (req, res) => {
  const { draftId } = req.body ?? {};
  if (typeof draftId !== "string") {
    res.status(400).json({ error: "Missing draftId" });
    return;
  }
  const result = await finalizeDraft(draftId);
  if (!result.ok) {
    // ZEN-317: an LLM-caused finalize failure carries the same
    // code/retryable vocabulary as the SSE error event, so the client can tell
    // "the AI is down, try again" from "this draft isn't complete yet". The
    // validation branches (404/400/422) have no code — hence the `in` check.
    res.status(result.status).json({
      errors: result.errors,
      ...("code" in result ? { code: result.code, retryable: result.retryable } : {}),
    });
    return;
  }
  res.json({ positionId: result.positionId, finalJson: result.finalJson });
});
