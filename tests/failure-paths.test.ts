// ZEN-317 integration tests — what the browser and the health endpoint
// actually see when the gateway misbehaves.
//
// NO NETWORK, NO API SPEND. The gateway is stubbed via `setLlmTransport()`.
//
// Two scenarios, both taken straight from the 2026-08-04 incident:
//   1. A chat turn against a gateway that answers 400 with an empty body.
//      Asserts the SSE contract (message/code/retryable/agent), that the
//      draft survives, and that a retry of the same message loses nothing.
//   2. A health probe against a model that rejects `response_format`.
//      Asserts /api/health can tell "configured" from "actually works" —
//      the distinction the old endpoint could not make.

import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import type OpenAI from "openai";
import { draftStore } from "../server/draft-store.js";
import { runChatTurn, SseEvent } from "../server/orchestrator.js";
import {
  resetLlmTransport,
  setLlmTransport,
  LlmCreateFn,
} from "../server/lib/llm-client.js";
import { clearProbeCache, probeModels } from "../server/lib/health-probe.js";
import { modelPlanFor } from "../server/lib/gateway.js";
import { HEALTH_LOG_ID, LOG_DIR } from "../server/lib/session-log.js";

// The cost cap must not interfere with these tests — they are about failure
// handling, not budget. (llm-resilience.test.ts covers the cap.)
delete process.env.DRAFT_COST_CAP_CENTS;

// ---------- tiny assertion harness (same as llm-resilience.test.ts) ----------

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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------- stub gateway ----------

function apiError400EmptyBody(): Error {
  const e = new Error("400 status code (no body)") as Error & Record<string, unknown>;
  e.name = "BadRequestError";
  e.status = 400;
  return e;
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

async function* streamOf(
  model: string,
  text: string,
): AsyncGenerator<OpenAI.ChatCompletionChunk> {
  // Two chunks so the JSON text streamer has something to do.
  const half = Math.ceil(text.length / 2);
  for (const piece of [text.slice(0, half), text.slice(half)]) {
    yield {
      id: "chunk_test",
      object: "chat.completion.chunk",
      created: 0,
      model,
      choices: [{ index: 0, delta: { content: piece }, finish_reason: null }],
    };
  }
}

// A well-formed chat reply. `nextField` is deliberately NOT "questions" — that
// value triggers the orchestrator's auto-fire generation pass, which is a
// different code path than the one under test here.
const GOOD_CHAT_JSON = JSON.stringify({
  text: "Got it. What role is this scorecard for?",
  quickReplies: ["Frontend Developer", "SDR"],
  quickRepliesMode: "single",
  nextField: "role",
});

const GOOD_PANEL_JSON = JSON.stringify({
  extractedFields: { name: "Frontend Screen" },
  completionPercentage: 20,
  isComplete: false,
  changedFields: ["name"],
});

/** Every request fails the way the gateway failed on 2026-08-04. */
const brokenGateway: LlmCreateFn = async () => {
  throw apiError400EmptyBody();
};

/** A gateway that works. */
const workingGateway: LlmCreateFn = async (body) => {
  const model = String(body.model);
  if (body.stream === true) return streamOf(model, GOOD_CHAT_JSON);
  return completion(model, GOOD_PANEL_JSON);
};

function readEvents(logId: string): Record<string, unknown>[] {
  const path = resolve(LOG_DIR, `${logId}.jsonl`);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

// ---------- 1. a chat turn against a broken gateway (AC1, AC2, D5) ----------

section("chat turn with a failing gateway");

const USER_MESSAGE = "We need a senior frontend developer screen";

{
  const draft = draftStore.create();
  const draftId = draft.draftId;
  const historyBefore = draft.chatHistory.length;

  setLlmTransport(brokenGateway);
  const events: SseEvent[] = [];
  await runChatTurn(draftId, USER_MESSAGE, (e) => events.push(e));
  resetLlmTransport();

  const errors = events.filter((e): e is Extract<SseEvent, { type: "error" }> => e.type === "error");
  eq("exactly one error event is emitted", errors.length, 1);

  const err = errors[0];
  if (err) {
    eq("error carries a stable machine code", err.code, "llm_request_rejected");
    eq("error says whether a retry is worth offering", err.retryable, false);
    eq("error attributes the failure to an agent", err.agent, "chat");
    check(
      "error message is human-readable and reassures the draft is safe",
      /draft is saved/i.test(err.message),
      err.message,
    );
    check(
      "error message leaks no HTTP status",
      !/\b400\b/.test(err.message) && !/status code/i.test(err.message),
      err.message,
    );
    check(
      "error message leaks no SDK or provider wording",
      !/no body|BadRequestError|APIError|Chat agent failed/i.test(err.message),
      err.message,
    );
  }

  check("the turn still terminates the stream", events.some((e) => e.type === "done"));

  // D5 — the draft must be left exactly as it was before the failed turn.
  const after = draftStore.get(draftId);
  eq("failed turn leaves no dangling user message", after?.chatHistory.length, historyBefore);
  check(
    "the draft itself still exists and is untouched",
    after !== undefined && after.extractedFields.scorecardContext !== undefined,
  );

  // AC1 — the diagnosis the developer needs is in the log, not in the bubble.
  await sleep(150);
  const logged = readEvents(draftId);
  const callFailed = logged.filter((e) => e.type === "llm.call.failed");
  check("llm.call.failed was logged", callFailed.length > 0);
  const chatFailure = callFailed.find((e) => e.agent === "chat");
  check("the failure log names the agent", chatFailure !== undefined);
  if (chatFailure) {
    eq("the failure log names the HTTP status", chatFailure.status, 400);
    eq("the failure log records that the body was EMPTY", chatFailure.providerBodyEmpty, true);
    check("the failure log names the model", typeof chatFailure.model === "string");
    check("the failure log records latency", typeof chatFailure.latencyMs === "number");
  }
  check(
    "the fallback attempt was logged (AC3)",
    logged.some((e) => e.type === "llm.model.fallback" && e.agent === "chat"),
  );

  // --- the retry ---
  setLlmTransport(workingGateway);
  const retryEvents: SseEvent[] = [];
  await runChatTurn(draftId, USER_MESSAGE, (e) => retryEvents.push(e));
  resetLlmTransport();

  check("retry produces no error", !retryEvents.some((e) => e.type === "error"));
  const afterRetry = draftStore.get(draftId);
  eq(
    "retry adds exactly one user turn and one assistant turn",
    afterRetry?.chatHistory.length,
    historyBefore + 2,
  );
  eq(
    "the retried message appears exactly once — nothing was duplicated",
    afterRetry?.chatHistory.filter((m) => m.content === USER_MESSAGE).length,
    1,
  );
  check(
    "retry produces an assistant reply",
    afterRetry?.chatHistory.at(-1)?.role === "assistant" &&
      (afterRetry?.chatHistory.at(-1)?.content ?? "").length > 0,
  );
}

// ---------- 2. health probe against a model that rejects response_format (AC4) ----------

section("health probe");

{
  const chatPrimary = modelPlanFor("chat").primary;
  const chatFallback = modelPlanFor("chat").fallback;

  // The 2026-08-04 gateway exactly: this one model is fine for a bare request
  // but rejects `response_format`. A probe that did not send `response_format`
  // would call it healthy — which is the whole reason AC4 exists.
  const pickyGateway: LlmCreateFn = async (body) => {
    const model = String(body.model);
    if (model === chatPrimary && body.response_format !== undefined) {
      const e = new Error("400 Bad Request") as Error & Record<string, unknown>;
      e.name = "BadRequestError";
      e.status = 400;
      e.error = { error: { message: `model ${model} does not support response_format` } };
      throw e;
    }
    if (body.stream === true) return streamOf(model, GOOD_CHAT_JSON);
    return completion(model, GOOD_PANEL_JSON);
  };

  clearProbeCache();
  setLlmTransport(pickyGateway);
  const report = await probeModels({ force: true });
  resetLlmTransport();

  eq("health reports the model set as NOT ok", report.modelsOk, false);
  const chatResult = report.results.find((r) => r.agent === "chat");
  check("the chat model was probed", chatResult !== undefined);
  if (chatResult) {
    eq("the chat model is reported unusable", chatResult.ok, false);
    eq("the probe names the rejected model", chatResult.model, chatPrimary);
    check(
      "the probe records WHICH request feature it tested",
      chatResult.requestFeature.includes("response_format"),
      chatResult.requestFeature,
    );
    check(
      "the probe surfaces the provider's own explanation",
      (chatResult.error ?? "").includes("does not support"),
      chatResult.error ?? "(null)",
    );
    if (chatFallback !== null) {
      eq("the configured fallback is probed too, and works", chatResult.fallbackOk, true);
    }
  }
  check(
    "the models that are fine are reported fine",
    report.results.filter((r) => r.agent !== "chat").every((r) => r.ok),
  );
  eq("a usable fallback means degraded, not dead", report.degraded, true);

  await sleep(150);
  const healthLog = readEvents(HEALTH_LOG_ID);
  const probeFailures = healthLog.filter((e) => e.type === "health.model.probe.failed");
  check("health.model.probe.failed was logged", probeFailures.length > 0);
  const last = probeFailures.at(-1);
  if (last) {
    eq("the probe log names the model", last.model, chatPrimary);
    eq("the probe log names the status", last.status, 400);
    check("the probe log names the request feature", typeof last.requestFeature === "string");
  }

  // The cache exists so a polled health endpoint doesn't re-bill every hit.
  setLlmTransport(async () => {
    throw new Error("the cache should have prevented this call");
  });
  const cached = await probeModels();
  resetLlmTransport();
  eq("a second call inside the cache window is served from cache", cached.cached, true);
  eq("the cached verdict is unchanged", cached.modelsOk, false);
}

// ---------- report ----------

console.log(`\n${passed} passed, ${failed} failed.`);
process.exit(failed > 0 ? 1 : 0);
