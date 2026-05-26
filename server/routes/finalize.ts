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
    res.status(result.status).json({ errors: result.errors });
    return;
  }
  res.json({ positionId: result.positionId, finalJson: result.finalJson });
});
