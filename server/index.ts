// Server entry. Loads .env, optionally enables draft persistence, mounts routes.

import "dotenv/config";
import express from "express";
import cors from "cors";
import { draftStore } from "./draft-store.js";
import { draftRouter } from "./routes/draft.js";
import { chatRouter } from "./routes/chat.js";
import { finalizeRouter } from "./routes/finalize.js";
import { extractJdRouter } from "./routes/extract-jd.js";
import {
  JD_STYLES,
  getStylePrompt,
  type JDStyleId,
} from "./prompts/job-description-styles.js";

// CLI: `tsx server/index.ts --persist drafts.json`
const persistIdx = process.argv.indexOf("--persist");
if (persistIdx !== -1 && process.argv[persistIdx + 1]) {
  draftStore.enablePersistence(process.argv[persistIdx + 1]!);
}

const app = express();
app.use(cors());
app.use(express.json({ limit: "1mb" }));

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    chat: process.env.CHAT_MODEL,
    panel: process.env.PANEL_MODEL,
    final: process.env.FINAL_MODEL,
    gateway: process.env.ASSEMBLY_BASE_URL,
  });
});

// Static config: returns the system prompt for each preset JD style.
// The FinalizeConfirmModal fetches this once on open so the user can
// preview/edit the prompt before generation. 'custom' is omitted —
// the client supplies the entire prompt in that case.
app.get("/api/jd-style-prompts", (_req, res) => {
  const prompts: Record<string, string> = {};
  for (const meta of JD_STYLES) {
    if (meta.id === "custom") continue;
    const p = getStylePrompt(meta.id as Exclude<JDStyleId, "custom">);
    if (p) prompts[meta.id] = p;
  }
  res.json({ prompts });
});

app.use("/api/draft", draftRouter);
app.use("/api/chat", chatRouter);
app.use("/api/finalize", finalizeRouter);
app.use("/api/extract-jd", extractJdRouter);

// touch to trigger tsx reload on env change
const port = Number(process.env.PORT ?? 3001);
app.listen(port, () => {
  console.log(`[server] listening on http://localhost:${port}`);
  console.log(`[server]   chat model:  ${process.env.CHAT_MODEL}`);
  console.log(`[server]   panel model: ${process.env.PANEL_MODEL}`);
  console.log(`[server]   final model: ${process.env.FINAL_MODEL}`);
});
