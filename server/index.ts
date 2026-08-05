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
import {
  configuredModels,
  probeModels,
  probeOnStartupEnabled,
} from "./lib/health-probe.js";

// CLI: `tsx server/index.ts --persist drafts.json`
const persistIdx = process.argv.indexOf("--persist");
if (persistIdx !== -1 && process.argv[persistIdx + 1]) {
  draftStore.enablePersistence(process.argv[persistIdx + 1]!);
}

const app = express();
app.use(cors());
app.use(express.json({ limit: "1mb" }));

// ZEN-317 AC4 — health now VERIFIES each configured model accepts the request
// shape its agent will send, rather than just echoing environment variables
// back (which reported a perfectly healthy server throughout the 2026-08-04
// outage). Probes are lazy + cached for 60s — see server/lib/health-probe.ts.
//
// Note on the response shape: `ok` deliberately keeps its old meaning, "this
// server is up and answering". Model health is reported alongside it as
// `modelsOk` / `models`. Anything already polling this endpoint for liveness
// keeps working unchanged.
app.get("/api/health", async (_req, res) => {
  const configured = configuredModels();
  try {
    const probe = await probeModels();
    res.json({
      ok: true,
      modelsOk: probe.modelsOk,
      degraded: probe.degraded,
      models: probe.results,
      configured,
      probe: { checkedAt: probe.checkedAt, cached: probe.cached },
      // Kept for backward compatibility with anything reading the old shape.
      // Now sourced from MODELS rather than raw env, so they are accurate even
      // when a model comes from the code default.
      chat: configured.chat.primary,
      panel: configured.panel.primary,
      final: configured.final.primary,
      gateway: process.env.ASSEMBLY_BASE_URL,
    });
  } catch (e) {
    // The probe itself blew up (not a model rejecting us). Still answer — a
    // health endpoint that 500s tells you even less than one that lies.
    res.json({
      ok: true,
      modelsOk: false,
      degraded: false,
      models: [],
      configured,
      probeError: e instanceof Error ? `${e.name}: ${e.message}` : String(e),
      chat: configured.chat.primary,
      panel: configured.panel.primary,
      final: configured.final.primary,
      gateway: process.env.ASSEMBLY_BASE_URL,
    });
  }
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
  const models = configuredModels();
  console.log(`[server] listening on http://localhost:${port}`);
  // Print the effective model AND its fallback — during the 2026-08-04 outage
  // the startup banner said `undefined` for every model, because it read env
  // vars that weren't set while the code defaults did the real work.
  for (const [agent, m] of Object.entries(models)) {
    const line = `[server]   ${agent.padEnd(6)} model: ${m.primary}  (${m.note})`;
    // A COLLAPSED fallback is the dangerous state: something is configured, so
    // it reads as safe, but the two names are the same model and it can't help.
    // Warn on it rather than printing the same name twice and looking fine.
    if (m.status === "collapsed") console.warn(line);
    else console.log(line);
  }
  if (probeOnStartupEnabled()) {
    console.log("[server] HEALTH_PROBE_ON_STARTUP=true — probing models…");
    void probeModels({ force: true }).then((r) => {
      console.log(
        `[server] model probe: ${r.modelsOk ? "all models OK" : "PROBLEMS FOUND — see above"}`,
      );
    });
  } else {
    console.log(
      "[server] model probe is lazy — hit GET /api/health to verify the models accept our request shape.",
    );
  }
});
