// ZEN-317 AC4 — does each configured model actually ACCEPT the request this
// server is going to send it?
//
// WHY THE OLD HEALTH CHECK WAS USELESS:
// `/api/health` used to answer with `{ ok: true, chat: process.env.CHAT_MODEL, … }`.
// That confirms an environment variable is set. On 2026-08-04 every one of
// those variables was set correctly and the app was completely broken, because
// the gateway had started rejecting `response_format` for gpt-4.1. A health
// check that cannot distinguish those two states is decoration.
//
// So the probe sends a REAL request with the SAME shape the agent uses:
//   * chat  → `response_format: json_schema` (strict) AND `stream: true`
//   * panel → `response_format: { type: "json_object" }`
//   * final → `response_format: { type: "json_object" }`
// Probing without `response_format` would have sailed straight past the
// incident this whole ticket is about — the request feature IS the thing under
// test, not the model's existence.
//
// WHEN IT RUNS (and why not at startup by default):
// Lazily, on a request to `/api/health`, with a short in-process cache. The
// dev server runs under `tsx watch`, which restarts on every file save — a
// startup probe would fire three billed requests every time anyone touches a
// file. Set `HEALTH_PROBE_ON_STARTUP=true` if you want the startup behaviour
// (useful in a deployed environment, where restarts are rare and knowing at
// boot is worth three tokens).
//
// COST: each probe is `max_tokens: 1` against a two-word prompt, and the
// streaming probe stops after the first chunk. Three probes per minute, worst
// case, is a rounding error.

import { modelPlanFor, resolveFallback, type FallbackStatus } from "./gateway.js";
import { callLlmJson, callLlmStream } from "./llm-client.js";
import { asLlmCallError, SseErrorAgent } from "./llm-errors.js";
import { HEALTH_LOG_ID, logEvent } from "./session-log.js";
import { CHAT_RESPONSE_SCHEMA } from "../prompts/chat.prompt.js";

/** How long a probe result stays good. Long enough that a page that polls
 *  health every few seconds doesn't re-bill; short enough that a recovery
 *  shows up while you're still looking at the screen. */
const PROBE_CACHE_MS = 60_000;

/** The ticket's own risk mitigation: keep probes minimal. */
const PROBE_MAX_TOKENS = 1;

const PROBE_PROMPT = "ping";

export interface ModelProbeResult {
  agent: SseErrorAgent;
  model: string;
  /** Which request feature this probe exercised — the thing that broke in 2026-08. */
  requestFeature: string;
  ok: boolean;
  status: number | null;
  /** Short, log-safe failure summary. `null` when ok. */
  error: string | null;
  latencyMs: number;
  /** The configured alternative, and whether IT would work. `null` if none. */
  fallbackModel: string | null;
  fallbackOk: boolean | null;
}

export interface HealthProbeReport {
  /** True only when every PRIMARY model accepted its request shape. */
  modelsOk: boolean;
  /** True when every agent has at least one working model (primary OR fallback). */
  degraded: boolean;
  results: ModelProbeResult[];
  checkedAt: string;
  /** True when this report came from the cache rather than a fresh probe. */
  cached: boolean;
}

let cache: { report: HealthProbeReport; at: number } | null = null;
// Collapses concurrent /api/health hits onto a single in-flight probe run, so
// three browser tabs refreshing at once cost one probe, not three.
let inFlight: Promise<HealthProbeReport> | null = null;

/** The request feature label per agent — what the probe is actually testing. */
function requestFeatureFor(agent: SseErrorAgent): string {
  return agent === "chat"
    ? "response_format:json_schema + stream"
    : "response_format:json_object";
}

/**
 * Send one probe. Returns `null` on success, or a short failure summary.
 *
 * `suppressFailureLog` is on because the chokepoint's generic
 * `llm.call.failed` would be misleading here — no agent failed, we deliberately
 * poked a model. We emit `health.model.probe.failed` instead.
 */
async function probeOne(
  agent: SseErrorAgent,
  model: string,
): Promise<{ ok: boolean; status: number | null; error: string | null; latencyMs: number }> {
  const t0 = Date.now();
  // A one-model plan: the probe tests exactly this model, so it must never be
  // allowed to silently succeed by falling back to another one.
  const plan = { agent, primary: model, fallback: null } as const;
  const ctx = { agent: "health" as const, draftId: null, suppressFailureLog: true };
  try {
    if (agent === "chat") {
      await callLlmStream(
        ctx,
        plan,
        {
          messages: [{ role: "user", content: PROBE_PROMPT }],
          response_format: CHAT_RESPONSE_SCHEMA,
          max_tokens: PROBE_MAX_TOKENS,
        },
        () => {
          /* discard — we only care that the request was accepted */
        },
      );
    } else {
      await callLlmJson(ctx, plan, {
        messages: [{ role: "user", content: PROBE_PROMPT }],
        response_format: { type: "json_object" },
        max_tokens: PROBE_MAX_TOKENS,
      });
    }
    return { ok: true, status: null, error: null, latencyMs: Date.now() - t0 };
  } catch (e) {
    const called = asLlmCallError(e);
    const status = called?.normalized.status ?? null;
    // Log-safe summary: status + the provider's own words about what it didn't
    // like, which is precisely what took 20 minutes to find by hand.
    const summary = called
      ? `${called.normalized.kind}${status !== null ? ` (status ${status})` : ""}` +
        (called.normalized.featureHint ? `: ${called.normalized.featureHint}` : "") +
        (called.normalized.providerBodyEmpty ? " [empty body]" : "")
      : e instanceof Error
        ? `${e.name}: ${e.message}`
        : String(e);
    return { ok: false, status, error: summary, latencyMs: Date.now() - t0 };
  }
}

async function probeAgent(agent: SseErrorAgent): Promise<ModelProbeResult> {
  const plan = modelPlanFor(agent);
  const requestFeature = requestFeatureFor(agent);
  const primary = await probeOne(agent, plan.primary);

  let fallbackOk: boolean | null = null;
  if (!primary.ok && plan.fallback !== null) {
    // Only probe the alternative when the primary is down — if the primary
    // works, whether the alternative also works is not urgent and not worth
    // the tokens.
    const fb = await probeOne(agent, plan.fallback);
    fallbackOk = fb.ok;
  }

  if (!primary.ok) {
    await logEvent(HEALTH_LOG_ID, "health.model.probe.failed", {
      agent,
      model: plan.primary,
      requestFeature,
      status: primary.status,
      error: primary.error,
      fallbackModel: plan.fallback,
      fallbackOk,
    });
    console.error(
      `[health-probe] ${agent}: model "${plan.primary}" REJECTED ${requestFeature} — ${primary.error}` +
        (plan.fallback
          ? ` (fallback "${plan.fallback}" ${fallbackOk ? "works" : "also failed"})`
          : " (no fallback configured)"),
    );
  }

  return {
    agent,
    model: plan.primary,
    requestFeature,
    ok: primary.ok,
    status: primary.status,
    error: primary.error,
    latencyMs: primary.latencyMs,
    fallbackModel: plan.fallback,
    fallbackOk,
  };
}

/**
 * Probe all three agents' models.
 *
 * Serial, not parallel: three concurrent gateway requests to check health is a
 * poor way to behave toward a service that may already be struggling, and the
 * whole run is ~1s anyway.
 */
async function runProbe(): Promise<HealthProbeReport> {
  const agents: SseErrorAgent[] = ["chat", "panel", "final"];
  const results: ModelProbeResult[] = [];
  for (const agent of agents) {
    results.push(await probeAgent(agent));
  }
  const modelsOk = results.every((r) => r.ok);
  // "Degraded" = the app can still function, but on a fallback rather than the
  // model it was configured with.
  const degraded = !modelsOk && results.every((r) => r.ok || r.fallbackOk === true);
  return {
    modelsOk,
    degraded,
    results,
    checkedAt: new Date().toISOString(),
    cached: false,
  };
}

export interface ProbeOptions {
  /** Ignore the cache and re-probe. */
  force?: boolean;
}

export async function probeModels(opts: ProbeOptions = {}): Promise<HealthProbeReport> {
  const now = Date.now();
  if (!opts.force && cache && now - cache.at < PROBE_CACHE_MS) {
    return { ...cache.report, cached: true };
  }
  if (inFlight) return inFlight;

  inFlight = runProbe()
    .then((report) => {
      cache = { report, at: Date.now() };
      return report;
    })
    .finally(() => {
      inFlight = null;
    });
  return inFlight;
}

/** TEST ONLY — drop the cache so a test can probe with a different stub. */
export function clearProbeCache(): void {
  cache = null;
}

/** Should we probe as soon as the server boots? Off by default — see the note
 *  at the top of this file about `tsx watch`. */
export function probeOnStartupEnabled(): boolean {
  return (process.env.HEALTH_PROBE_ON_STARTUP ?? "").trim().toLowerCase() === "true";
}

export interface ConfiguredModel {
  primary: string;
  /** The EFFECTIVE fallback — what would actually be used. `null` if none. */
  fallback: string | null;
  /** What env/defaults asked for, which may differ from `fallback`. */
  fallbackConfigured: string | null;
  status: FallbackStatus;
  /** Plain-language explanation, safe to print or display. */
  note: string;
}

/**
 * What's configured, as opposed to what works — exposed for the health route
 * and the startup banner.
 *
 * This reports the RESOLVED fallback, not the raw env value. Reporting the raw
 * value was a real defect: with `.env`'s `PANEL_MODEL=claude-haiku-4-5-20251001`
 * matching the default `PANEL_MODEL_FALLBACK`, `/api/health` advertised
 * `"fallback": "claude-haiku-4-5-20251001"` for an agent whose fallback had
 * already been collapsed to `null`. A reader must be able to tell "no fallback
 * configured" from "fallback configured but useless", so both `status` and a
 * written `note` travel alongside the value.
 */
export function configuredModels(): Record<SseErrorAgent, ConfiguredModel> {
  const describe = (agent: SseErrorAgent): ConfiguredModel => {
    const resolution = resolveFallback(agent);
    return {
      primary: modelPlanFor(agent).primary,
      fallback: resolution.effective,
      fallbackConfigured: resolution.configured,
      status: resolution.status,
      note: resolution.note,
    };
  };
  return { chat: describe("chat"), panel: describe("panel"), final: describe("final") };
}
