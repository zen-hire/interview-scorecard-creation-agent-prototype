// ZEN-317 unit tests — error normalization, model fallback, cost cap.
//
// NO NETWORK, NO API SPEND. Every LLM call here goes through a stub installed
// with `setLlmTransport()`. That matters: `tests/canned-scenarios.test.ts` hits
// the live gateway and costs real money, so these run BEFORE it in
// `tests/run-all.ts` and a failure short-circuits the run before anything is
// billed.
//
// Style follows tests/schema-validator.test.ts — plain tsx script, ✓/✗ lines,
// non-zero exit on failure. No test framework in this repo.

import type OpenAI from "openai";
import {
  CostCapError,
  LlmCallError,
  normalizeLlmError,
  walkCauses,
} from "../server/lib/llm-errors.js";
import {
  estimateCostCents,
  isOverCostCap,
  readCostCapCents,
} from "../server/lib/llm-cost.js";
import {
  callLlmJson,
  callLlmStream,
  resetLlmTransport,
  setLlmTransport,
  LlmCreateFn,
} from "../server/lib/llm-client.js";
import { draftStore } from "../server/draft-store.js";
import { modelPlanFor, resolveFallbackFor, type ModelPlan } from "../server/lib/gateway.js";
import { configuredModels } from "../server/lib/health-probe.js";

// ---------- tiny assertion harness ----------

let passed = 0;
let failed = 0;

function check(label: string, condition: boolean, detail?: string): void {
  if (condition) {
    passed++;
    console.log(`  ✓ ${label}`);
  } else {
    failed++;
    console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`);
  }
}

function eq<T>(label: string, actual: T, expected: T): void {
  check(label, Object.is(actual, expected), `expected ${String(expected)}, got ${String(actual)}`);
}

function section(name: string): void {
  console.log(`\n${name}`);
}

// ---------- fixtures ----------

/**
 * An error shaped like the OpenAI SDK's `APIError`. We build it by hand rather
 * than importing the SDK's class so the test states plainly what the normalizer
 * is expected to read: `status`, `error` (the parsed body), `request_id`.
 */
function apiError(opts: {
  status: number;
  message: string;
  body?: unknown;
  name?: string;
  requestId?: string;
}): Error {
  const e = new Error(opts.message) as Error & Record<string, unknown>;
  e.name = opts.name ?? "APIError";
  e.status = opts.status;
  if (opts.body !== undefined) e.error = opts.body;
  if (opts.requestId) e.request_id = opts.requestId;
  return e;
}

/** The SDK's generic connection wrapper, with the real cause underneath. */
function connectionError(innerMessage: string, innerCode?: string): Error {
  const inner = new Error(innerMessage) as Error & Record<string, unknown>;
  if (innerCode) inner.code = innerCode;
  const outer = new Error("Connection error.") as Error & Record<string, unknown>;
  outer.name = "APIConnectionError";
  outer.cause = inner;
  return outer;
}

function completion(model: string, content: string): OpenAI.ChatCompletion {
  return {
    id: "cmpl_test",
    object: "chat.completion",
    created: 0,
    model,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content, refusal: null },
        finish_reason: "stop",
        logprobs: null,
      },
    ],
    usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
  };
}

async function* chunks(
  model: string,
  pieces: string[],
): AsyncGenerator<OpenAI.ChatCompletionChunk> {
  for (const piece of pieces) {
    yield {
      id: "chunk_test",
      object: "chat.completion.chunk",
      created: 0,
      model,
      choices: [{ index: 0, delta: { content: piece }, finish_reason: null }],
    };
  }
}

const jsonPlan: ModelPlan = { agent: "panel", primary: "primary-x", fallback: "fallback-y" };
const streamPlan: ModelPlan = { agent: "chat", primary: "primary-x", fallback: "fallback-y" };

// The exact signature of the 2026-08-04 incident: 400, no body at all.
const EMPTY_BODY_400 = () =>
  apiError({ status: 400, message: "400 status code (no body)", name: "BadRequestError" });

// ---------- 1. error normalizer (AC1) ----------

section("error normalizer");

{
  const n = normalizeLlmError(EMPTY_BODY_400(), { agent: "chat", model: "gpt-4.1" });
  eq("empty-body 400 → status 400", n.status, 400);
  eq("empty-body 400 → providerBodyEmpty recorded", n.providerBodyEmpty, true);
  eq("empty-body 400 → kind request-rejected", n.kind, "request-rejected");
  eq("empty-body 400 → code llm_request_rejected", n.code, "llm_request_rejected");
  eq("empty-body 400 → not retryable", n.retryable, false);
  eq("empty-body 400 → fallback eligible", n.fallbackEligible, true);
  eq("empty-body 400 → agent attributed", n.agent, "chat");
  eq("empty-body 400 → model attributed", n.model, "gpt-4.1");
  check(
    "empty-body 400 → detail says the body was empty (it is no longer discarded)",
    n.detail.includes("empty — server sent a status with no body"),
  );
  check(
    "empty-body 400 → user message leaks no status code",
    !/\b400\b/.test(n.userMessage) && !/status/i.test(n.userMessage),
    n.userMessage,
  );
  check(
    "empty-body 400 → user message leaks no SDK wording",
    !/no body|APIError|BadRequest/i.test(n.userMessage),
    n.userMessage,
  );
}

{
  // The incident as the gateway would ideally have reported it.
  const n = normalizeLlmError(
    apiError({
      status: 400,
      message: "400 Bad Request",
      body: { error: { message: "model gpt-4.1 does not support response_format" } },
      requestId: "req_abc123",
    }),
    { agent: "chat", model: "gpt-4.1" },
  );
  eq("JSON-body 400 → kind request-rejected", n.kind, "request-rejected");
  eq("JSON-body 400 → body is not empty", n.providerBodyEmpty, false);
  check(
    "JSON-body 400 → provider body captured verbatim",
    (n.providerBody ?? "").includes("does not support response_format"),
    n.providerBody ?? "(null)",
  );
  check(
    "JSON-body 400 → feature hint extracted for the fallback log",
    (n.featureHint ?? "").includes("does not support"),
    n.featureHint ?? "(null)",
  );
  eq("JSON-body 400 → request id captured", n.requestId, "req_abc123");
}

{
  const e = new Error("Request timed out.") as Error & Record<string, unknown>;
  e.name = "APIConnectionTimeoutError";
  const n = normalizeLlmError(e, { agent: "panel", model: "claude-sonnet-4-6" });
  eq("timeout → kind unavailable", n.kind, "unavailable");
  eq("timeout → code llm_unavailable", n.code, "llm_unavailable");
  eq("timeout → retryable", n.retryable, true);
  eq("timeout → NOT fallback eligible (a timeout is not a bad request)", n.fallbackEligible, false);
}

{
  const n = normalizeLlmError(
    connectionError("connect ECONNREFUSED 127.0.0.1:443", "ECONNREFUSED"),
    { agent: "final", model: "claude-sonnet-4-6" },
  );
  eq("network error → kind unavailable", n.kind, "unavailable");
  eq("network error → not fallback eligible", n.fallbackEligible, false);
  check(
    "network error → the REAL cause is surfaced, not the SDK's 'Connection error.'",
    n.detail.includes("ECONNREFUSED"),
  );
  check(
    "walkCauses unwraps the .cause chain",
    walkCauses(connectionError("boom", "ECONNRESET")).includes("[1]"),
  );
}

{
  const n429 = normalizeLlmError(apiError({ status: 429, message: "429 Too Many Requests" }), {
    agent: "chat",
    model: "m",
  });
  eq("429 → rate-limited", n429.kind, "rate-limited");
  eq("429 → retryable", n429.retryable, true);
  eq("429 → NOT fallback eligible (don't paper over a rate limit)", n429.fallbackEligible, false);

  const n401 = normalizeLlmError(apiError({ status: 401, message: "401 Unauthorized" }), {
    agent: "chat",
    model: "m",
  });
  eq("401 → auth", n401.kind, "auth");
  eq("401 → not retryable", n401.retryable, false);
  eq("401 → not fallback eligible", n401.fallbackEligible, false);

  const n500 = normalizeLlmError(apiError({ status: 502, message: "502 Bad Gateway" }), {
    agent: "chat",
    model: "m",
  });
  eq("5xx → unavailable", n500.kind, "unavailable");
  eq("5xx → NOT fallback eligible (a fallback here would hide an outage)", n500.fallbackEligible, false);

  const nCap = normalizeLlmError(new CostCapError("draft-1", 30, 25), {
    agent: "panel",
    model: "m",
  });
  eq("cost cap → code cost_cap_reached", nCap.code, "cost_cap_reached");
  eq("cost cap → not retryable", nCap.retryable, false);
}

// ---------- 2. fallback selector (AC3) ----------

section("model fallback");

{
  const seen: string[] = [];
  const stub: LlmCreateFn = async (body) => {
    seen.push(String(body.model));
    if (body.model === "primary-x") throw EMPTY_BODY_400();
    return completion(String(body.model), '{"ok":true}');
  };
  setLlmTransport(stub);
  const res = await callLlmJson(
    { agent: "panel", draftId: null },
    jsonPlan,
    { messages: [{ role: "user", content: "hi" }] },
  );
  eq("primary rejects → the alternative model answers", res.model, "fallback-y");
  eq("primary rejects → fallbackUsed flagged", res.fallbackUsed, true);
  eq("primary rejects → both models were tried, in order", seen.join(","), "primary-x,fallback-y");
  resetLlmTransport();
}

{
  const stub: LlmCreateFn = async () => {
    throw EMPTY_BODY_400();
  };
  setLlmTransport(stub);
  let caught: unknown = null;
  try {
    await callLlmJson({ agent: "panel", draftId: null }, jsonPlan, {
      messages: [{ role: "user", content: "hi" }],
    });
  } catch (e) {
    caught = e;
  }
  check("both models reject → the error surfaces", caught instanceof LlmCallError);
  if (caught instanceof LlmCallError) {
    eq("both models reject → error names the LAST model tried", caught.normalized.model, "fallback-y");
    eq("both models reject → code is llm_request_rejected", caught.normalized.code, "llm_request_rejected");
  }
  resetLlmTransport();
}

{
  const seen: string[] = [];
  const stub: LlmCreateFn = async (body) => {
    seen.push(String(body.model));
    throw apiError({ status: 503, message: "503 Service Unavailable" });
  };
  setLlmTransport(stub);
  let caught: unknown = null;
  try {
    await callLlmJson({ agent: "panel", draftId: null }, jsonPlan, {
      messages: [{ role: "user", content: "hi" }],
    });
  } catch (e) {
    caught = e;
  }
  check("outage (503) → error surfaces", caught instanceof LlmCallError);
  eq("outage (503) → the alternative model is NOT tried", seen.join(","), "primary-x");
  resetLlmTransport();
}

{
  // Streaming, failing at create() — nothing has reached the user, so falling
  // back is invisible and safe.
  const deltas: string[] = [];
  const stub: LlmCreateFn = async (body) => {
    if (body.model === "primary-x") throw EMPTY_BODY_400();
    return chunks(String(body.model), ["hel", "lo"]);
  };
  setLlmTransport(stub);
  const res = await callLlmStream(
    { agent: "chat", draftId: null },
    streamPlan,
    { messages: [{ role: "user", content: "hi" }] },
    (d) => deltas.push(d),
  );
  eq("stream rejected before the first token → fallback answers", res.model, "fallback-y");
  eq("stream fallback → text comes from the fallback only", deltas.join(""), "hello");
  resetLlmTransport();
}

{
  // Streaming, failing mid-answer — the user is already reading a half
  // sentence, so a second answer must NOT be spliced on top of it.
  const seen: string[] = [];
  const deltas: string[] = [];
  const stub: LlmCreateFn = async (body) => {
    seen.push(String(body.model));
    async function* boom(): AsyncGenerator<OpenAI.ChatCompletionChunk> {
      yield {
        id: "c",
        object: "chat.completion.chunk",
        created: 0,
        model: String(body.model),
        choices: [{ index: 0, delta: { content: "half a sen" }, finish_reason: null }],
      };
      throw EMPTY_BODY_400();
    }
    return boom();
  };
  setLlmTransport(stub);
  let caught: unknown = null;
  try {
    await callLlmStream(
      { agent: "chat", draftId: null },
      streamPlan,
      { messages: [{ role: "user", content: "hi" }] },
      (d) => deltas.push(d),
    );
  } catch (e) {
    caught = e;
  }
  check("stream failing mid-answer → error surfaces", caught instanceof LlmCallError);
  eq("stream failing mid-answer → no fallback replay", seen.join(","), "primary-x");
  eq("stream failing mid-answer → only the primary's partial text was emitted", deltas.join(""), "half a sen");
  resetLlmTransport();
}

// ---------- 2b. a fallback equal to its primary is no fallback ----------
//
// Regression: `.env` pins `PANEL_MODEL=claude-haiku-4-5-20251001`, which is
// also the default `PANEL_MODEL_FALLBACK`. The two collapse onto one model, so
// the panel agent has NO usable alternative — while `/api/health` and the
// startup banner both cheerfully reported one. Any env can recreate the
// collision, so it is handled at resolution time and again at the chokepoint.

section("fallback that collapses onto the primary");

{
  const envVars = { primary: "PANEL_MODEL", fallback: "PANEL_MODEL_FALLBACK" };

  const collapsed = resolveFallbackFor("claude-haiku-4-5-20251001", "claude-haiku-4-5-20251001", envVars);
  eq("same model twice → status collapsed", collapsed.status, "collapsed");
  eq("same model twice → no effective fallback", collapsed.effective, null);
  eq(
    "same model twice → what was configured is still reported, so the cause is visible",
    collapsed.configured,
    "claude-haiku-4-5-20251001",
  );
  check(
    "same model twice → the note names both env vars so an operator can fix it",
    collapsed.note.includes("PANEL_MODEL_FALLBACK") && collapsed.note.includes("PANEL_MODEL"),
    collapsed.note,
  );
  check(
    "collapsed reads as DISABLED, not as a configured fallback",
    /disabled/i.test(collapsed.note),
    collapsed.note,
  );

  const none = resolveFallbackFor("claude-sonnet-4-6", null, envVars);
  eq("empty env → status none", none.status, "none");
  eq("empty env → no effective fallback", none.effective, null);
  check(
    "'none' and 'collapsed' are distinguishable to a reader",
    none.note !== collapsed.note,
  );

  const active = resolveFallbackFor("claude-sonnet-4-6", "gpt-5.1", envVars);
  eq("different model → status active", active.status, "active");
  eq("different model → it is used", active.effective, "gpt-5.1");
}

{
  // The chokepoint must not issue the duplicate call even if handed a
  // collapsed plan directly.
  const collapsedPlan: ModelPlan = { agent: "panel", primary: "same-model", fallback: "same-model" };
  const seen: string[] = [];
  setLlmTransport(async (body) => {
    seen.push(String(body.model));
    throw EMPTY_BODY_400();
  });
  let caught: unknown = null;
  try {
    await callLlmJson({ agent: "panel", draftId: null }, collapsedPlan, {
      messages: [{ role: "user", content: "hi" }],
    });
  } catch (e) {
    caught = e;
  }
  check("collapsed plan → the error still surfaces", caught instanceof LlmCallError);
  eq("collapsed plan → EXACTLY ONE gateway call is made", seen.length, 1);
  eq("collapsed plan → the identical request is not repeated", seen.join(","), "same-model");
  resetLlmTransport();
}

{
  // Same guard on the streaming path.
  const collapsedStreamPlan: ModelPlan = { agent: "chat", primary: "same-model", fallback: "same-model" };
  const seen: string[] = [];
  setLlmTransport(async (body) => {
    seen.push(String(body.model));
    throw EMPTY_BODY_400();
  });
  let caught: unknown = null;
  try {
    await callLlmStream(
      { agent: "chat", draftId: null },
      collapsedStreamPlan,
      { messages: [{ role: "user", content: "hi" }] },
      () => {
        /* nothing should stream */
      },
    );
  } catch (e) {
    caught = e;
  }
  check("collapsed plan (streaming) → the error still surfaces", caught instanceof LlmCallError);
  eq("collapsed plan (streaming) → EXACTLY ONE gateway call is made", seen.length, 1);
  resetLlmTransport();
}

{
  // And the agent is REPORTED as having no fallback — the half that was
  // actually broken, since /api/health was reading the raw env value.
  const reported = configuredModels();
  for (const agent of ["chat", "panel", "final"] as const) {
    const m = reported[agent];
    check(
      `${agent}: reported fallback matches the one that would really be used`,
      m.fallback === modelPlanFor(agent).fallback,
      `reported ${String(m.fallback)}, plan says ${String(modelPlanFor(agent).fallback)}`,
    );
    check(
      `${agent}: a disabled fallback is never reported as a model name`,
      m.status === "active" ? m.fallback !== null : m.fallback === null,
      `status=${m.status} fallback=${String(m.fallback)}`,
    );
  }
}

// ---------- 3. cost cap (AC5) ----------

section("cost cap");

{
  eq("under cap → allowed", isOverCostCap(10, 25), false);
  eq("exactly at cap → refused", isOverCostCap(25, 25), true);
  eq("over cap → refused", isOverCostCap(40, 25), true);

  const priced = estimateCostCents("claude-haiku-4-5-20251001", {
    promptTokens: 1_000_000,
    completionTokens: 0,
    estimated: false,
  });
  eq("dated model snapshot matches its price entry by prefix", priced.priced, true);
  eq("1M input tokens on haiku ≈ 100¢", Math.round(priced.cents), 100);

  const unpriced = estimateCostCents("some-model-nobody-priced", {
    promptTokens: 1_000_000,
    completionTokens: 1_000_000,
    estimated: false,
  });
  eq("unknown model → reported as unpriced", unpriced.priced, false);
  eq("unknown model → counts 0¢ rather than throwing", unpriced.cents, 0);

  const before = process.env.DRAFT_COST_CAP_CENTS;
  process.env.DRAFT_COST_CAP_CENTS = "";
  eq("blank cap env → cap disabled", readCostCapCents(), Infinity);
  process.env.DRAFT_COST_CAP_CENTS = "not-a-number";
  eq("garbage cap env → cap disabled, not crash", readCostCapCents(), Infinity);
  process.env.DRAFT_COST_CAP_CENTS = "25";
  eq("valid cap env → parsed", readCostCapCents(), 25);
  if (before === undefined) delete process.env.DRAFT_COST_CAP_CENTS;
  else process.env.DRAFT_COST_CAP_CENTS = before;
}

{
  process.env.DRAFT_COST_CAP_CENTS = "25";
  const calls: string[] = [];
  setLlmTransport(async (body) => {
    calls.push(String(body.model));
    return completion(String(body.model), '{"ok":true}');
  });

  // Use a model that IS in the price table — billing a call priced at 0¢ would
  // prove nothing about the tally.
  const pricedPlan: ModelPlan = {
    agent: "panel",
    primary: "claude-haiku-4-5-20251001",
    fallback: null,
  };
  const underDraft = draftStore.create();
  draftStore.addLlmCost(underDraft.draftId, 5);
  const ok = await callLlmJson(
    { agent: "panel", draftId: underDraft.draftId },
    pricedPlan,
    { messages: [{ role: "user", content: "hi" }] },
  );
  check("draft under the cap → the call proceeds", ok.content === '{"ok":true}');
  check(
    "a completed call is billed to the draft",
    (draftStore.get(underDraft.draftId)?.totalLlmCostCents ?? 0) > 5,
    `total is ${draftStore.get(underDraft.draftId)?.totalLlmCostCents}`,
  );

  const cappedDraft = draftStore.create();
  draftStore.addLlmCost(cappedDraft.draftId, 25);
  const callsBefore = calls.length;
  let caught: unknown = null;
  try {
    await callLlmJson({ agent: "panel", draftId: cappedDraft.draftId }, jsonPlan, {
      messages: [{ role: "user", content: "hi" }],
    });
  } catch (e) {
    caught = e;
  }
  check("draft at the cap → the call is refused", caught instanceof CostCapError);
  eq("draft at the cap → no request reached the gateway", calls.length, callsBefore);

  const n = normalizeLlmError(caught, { agent: "panel", model: "primary-x" });
  eq("refusal normalizes to cost_cap_reached", n.code, "cost_cap_reached");
  eq("refusal is not retryable", n.retryable, false);
  resetLlmTransport();
}

// ---------- report ----------

console.log(`\n${passed} passed, ${failed} failed.`);
process.exit(failed > 0 ? 1 : 0);
