// ZEN-317 — the LLM chokepoint. Every model call in this server goes through
// here, and nothing calls `gateway.chat.completions.create()` directly any more.
//
// WHY A CHOKEPOINT AT ALL:
// Before this, the three agents each held their own `gateway.chat.completions
// .create()` call and each handled failure differently — chat threw a raw SDK
// message at the UI, panel logged a one-line warning and carried on, and final
// had a bare `catch {}` that discarded the error object entirely. That meant
// four things we needed had nowhere to live: consistent error attribution
// (which agent? which model?), model fallback, cost accounting, and structured
// logging. All four are cross-cutting, so they belong in ONE place that sees
// every call — which is this file.
//
// THE STREAMING CASE (the awkward one, handled deliberately):
// The chat agent streams. A stream can fail in two very different moments:
//   (a) at the initial `create()` await, BEFORE a single token exists. This is
//       where a request-shape rejection lands — including the 2026-08-04
//       `response_format` rejection this ticket exists for. Nothing has been
//       shown to the user, so switching models here is invisible and safe.
//   (b) part-way through iteration, AFTER tokens have already been streamed to
//       the browser. Retrying on another model here would replay a second,
//       different answer on top of the half-sentence the recruiter is already
//       reading.
// So the rule is: fall back only while `chunksConsumed === 0`. That is enforced
// below, not left to the caller's good intentions.

import type OpenAI from "openai";
import { gateway, ModelPlan } from "./gateway.js";
import { draftStore } from "../draft-store.js";
import { HEALTH_LOG_ID, logEvent } from "./session-log.js";
import {
  CostCapError,
  LlmCallError,
  LlmCallSite,
  llmFailureLogPayload,
  normalizeLlmError,
} from "./llm-errors.js";
import {
  estimateCostCents,
  estimateTokensFromChars,
  isOverCostCap,
  readCostCapCents,
  TokenUsage,
} from "./llm-cost.js";

// ---------- transport (injectable for tests) ----------

/**
 * The one function the whole server needs from the gateway. Modelled as a bare
 * function rather than an object graph so a test can supply a stub in one line
 * without mocking the OpenAI SDK's class hierarchy.
 */
export type LlmCreateFn = (
  body:
    | OpenAI.ChatCompletionCreateParamsNonStreaming
    | OpenAI.ChatCompletionCreateParamsStreaming,
) => Promise<OpenAI.ChatCompletion | AsyncIterable<OpenAI.ChatCompletionChunk>>;

// The single cast in this file. The SDK's `create` is overloaded on the
// `stream` discriminant; our union type says the same thing less precisely, so
// we assert once here rather than sprinkling casts at every call site.
const realTransport: LlmCreateFn = (body) =>
  gateway.chat.completions.create(
    body as OpenAI.ChatCompletionCreateParamsNonStreaming,
  ) as Promise<OpenAI.ChatCompletion>;

let transport: LlmCreateFn = realTransport;

/** TEST ONLY. Swap the gateway for a stub. Never call this from server code. */
export function setLlmTransport(fn: LlmCreateFn): void {
  transport = fn;
}

/** TEST ONLY. Restore the real gateway. */
export function resetLlmTransport(): void {
  transport = realTransport;
}

// ---------- call context & results ----------

export interface LlmCallContext {
  agent: LlmCallSite;
  /**
   * The draft this call is billed to. `null` for calls that belong to no draft
   * (the health probe) — those skip the cost cap and log to `_health`.
   */
  draftId: string | null;
  /** Turn number, when known — makes a log line locatable in a session replay. */
  turnIdx?: number;
  /**
   * Suppress the generic `llm.call.failed` event because the caller emits its
   * own, more specific one. Only the health probe uses this (it emits
   * `health.model.probe.failed` instead).
   */
  suppressFailureLog?: boolean;
}

export interface LlmCallDiag {
  /** The model that actually produced the answer — may be the fallback. */
  model: string;
  fallbackUsed: boolean;
  latencyMs: number;
  costCents: number;
  costPriced: boolean;
}

export interface LlmJsonResult extends LlmCallDiag {
  completion: OpenAI.ChatCompletion;
  /** `choices[0].message.content`, or "" — never undefined. */
  content: string;
}

export interface LlmStreamResult extends LlmCallDiag {
  /** Every content delta concatenated, in order. */
  rawText: string;
  chunks: number;
}

// Request bodies arrive without `model` — picking the model is this module's
// job, not the agent's. That is what makes fallback possible at all.
export type JsonRequest = Omit<OpenAI.ChatCompletionCreateParamsNonStreaming, "model">;
export type StreamRequest = Omit<
  OpenAI.ChatCompletionCreateParamsStreaming,
  "model" | "stream"
>;

// ---------- cost cap (AC5) ----------

/**
 * Refuse the call if this draft has already spent its budget.
 *
 * Checked BEFORE the request, not after, because the point of a cap is to not
 * spend the next unit of money. Logs `draft.cost.capped` once per refused call
 * so a capped draft is visible in the session log rather than just going quiet.
 */
async function assertUnderCostCap(ctx: LlmCallContext): Promise<void> {
  if (ctx.draftId === null) return; // health probes are not billed to a draft
  const cap = readCostCapCents();
  if (cap === Infinity) return;
  const draft = draftStore.get(ctx.draftId);
  if (!draft) return; // a missing draft is the caller's problem, not the cap's
  const spent = draft.totalLlmCostCents ?? 0;
  if (!isOverCostCap(spent, cap)) return;

  await logEvent(ctx.draftId, "draft.cost.capped", {
    draftId: ctx.draftId,
    spentCents: Number(spent.toFixed(4)),
    capCents: cap,
    agent: ctx.agent,
    ...(ctx.turnIdx !== undefined ? { turnIdx: ctx.turnIdx } : {}),
  });
  console.warn(
    `[llm-client] cost cap reached for draft ${ctx.draftId}: ${spent.toFixed(2)}¢ >= ${cap}¢ — refusing ${ctx.agent} call`,
  );
  throw new CostCapError(ctx.draftId, spent, cap);
}

/** Add one call's estimated spend to the draft's running total. */
function tallyCost(
  ctx: LlmCallContext,
  model: string,
  usage: TokenUsage,
): { costCents: number; costPriced: boolean } {
  const estimate = estimateCostCents(model, usage);
  if (!estimate.priced) {
    // Not an error — but say it out loud, because an unpriced model silently
    // contributes 0 to the cap and would let a runaway loop through.
    console.warn(
      `[llm-client] no price entry for model "${model}" — counting 0¢ toward the cap. Add it to server/lib/llm-cost.ts.`,
    );
  }
  if (ctx.draftId !== null && estimate.cents > 0) {
    draftStore.addLlmCost(ctx.draftId, estimate.cents);
  }
  return { costCents: estimate.cents, costPriced: estimate.priced };
}

function usageFromCompletion(
  completion: OpenAI.ChatCompletion,
  promptChars: number,
  outputChars: number,
): TokenUsage {
  const reported = completion.usage;
  if (reported && typeof reported.prompt_tokens === "number") {
    return {
      promptTokens: reported.prompt_tokens,
      completionTokens: reported.completion_tokens ?? 0,
      estimated: false,
    };
  }
  return {
    promptTokens: estimateTokensFromChars(promptChars),
    completionTokens: estimateTokensFromChars(outputChars),
    estimated: true,
  };
}

// ---------- failure handling ----------

const logTarget = (ctx: LlmCallContext): string => ctx.draftId ?? HEALTH_LOG_ID;

async function reportFailure(
  ctx: LlmCallContext,
  model: string,
  err: unknown,
  latencyMs: number,
): Promise<LlmCallError> {
  const normalized = normalizeLlmError(err, { agent: ctx.agent, model });
  if (!ctx.suppressFailureLog) {
    await logEvent(
      logTarget(ctx),
      "llm.call.failed",
      llmFailureLogPayload(normalized, { latencyMs, turnIdx: ctx.turnIdx }),
    );
    // Console too: the session log is for replay, but a developer watching
    // `npm run dev` needs to see this the moment it happens — that is the
    // 20-minutes-of-blind-debugging problem this ticket is named for.
    console.error(
      `[llm-client] ${normalized.agent} call FAILED on ${model} — ` +
        `kind=${normalized.kind} status=${normalized.status ?? "none"} ` +
        `body=${normalized.providerBodyEmpty ? "(empty)" : (normalized.providerBody ?? "(none)")}\n` +
        normalized.detail,
    );
  }
  return new LlmCallError(normalized);
}

async function logFallback(
  ctx: LlmCallContext,
  primaryModel: string,
  fallbackModel: string,
  reason: string,
): Promise<void> {
  await logEvent(logTarget(ctx), "llm.model.fallback", {
    agent: ctx.agent,
    primaryModel,
    fallbackModel,
    reason,
    ...(ctx.turnIdx !== undefined ? { turnIdx: ctx.turnIdx } : {}),
  });
  console.warn(
    `[llm-client] ${ctx.agent}: ${primaryModel} rejected the request — falling back to ${fallbackModel}. Reason: ${reason}`,
  );
}

/** Short, log-safe reason string for the fallback event. */
function fallbackReason(e: LlmCallError): string {
  const n = e.normalized;
  const hint = n.featureHint ? ` — "${n.featureHint}"` : "";
  const body = n.providerBodyEmpty ? " (empty body)" : "";
  return `status ${n.status ?? "?"}${body}${hint}`;
}

function isAsyncIterable(
  v: unknown,
): v is AsyncIterable<OpenAI.ChatCompletionChunk> {
  return typeof v === "object" && v !== null && Symbol.asyncIterator in v;
}

/**
 * The fallback model we may actually use — `null` if there isn't a usable one.
 *
 * `modelPlanFor()` already collapses a fallback that equals its primary, so in
 * normal operation this guard never fires. It exists because the collapse must
 * hold WHEREVER a plan comes from, not only when it came from the env: a plan
 * built by hand (a probe, a test, future code) that names the same model twice
 * would otherwise make the chokepoint re-send an identical request to an
 * identical model, fail identically, and bill a second call to learn nothing.
 */
function usableFallback(plan: ModelPlan): string | null {
  if (plan.fallback === null) return null;
  if (plan.fallback === plan.primary) {
    console.warn(
      `[llm-client] ${plan.agent}: fallback "${plan.fallback}" is the same model as the primary — ignoring it rather than repeating the identical request.`,
    );
    return null;
  }
  return plan.fallback;
}

// ---------- public API ----------

/**
 * One non-streaming JSON call (panel extractor, final extractor, health probe).
 *
 * Throws `LlmCallError` when both the primary and the fallback fail — or when
 * the primary fails in a way a fallback cannot fix (outage, auth, rate limit).
 */
export async function callLlmJson(
  ctx: LlmCallContext,
  plan: ModelPlan,
  request: JsonRequest,
): Promise<LlmJsonResult> {
  await assertUnderCostCap(ctx);

  const promptChars = JSON.stringify(request.messages ?? []).length;
  const attempt = async (model: string, fallbackUsed: boolean): Promise<LlmJsonResult> => {
    const t0 = Date.now();
    const raw = await transport({ ...request, model, stream: false });
    const latencyMs = Date.now() - t0;
    if (isAsyncIterable(raw)) {
      // The transport handed back a stream for a non-streaming request. Treat
      // it as a protocol violation rather than limping on with an empty answer.
      throw new Error(
        "Expected a ChatCompletion but the transport returned a stream",
      );
    }
    const content = raw.choices?.[0]?.message?.content ?? "";
    const cost = tallyCost(
      ctx,
      model,
      usageFromCompletion(raw, promptChars, content.length),
    );
    return {
      completion: raw,
      content,
      model,
      fallbackUsed,
      latencyMs,
      ...cost,
    };
  };

  const t0 = Date.now();
  try {
    return await attempt(plan.primary, false);
  } catch (primaryErr) {
    const primaryFailure = await reportFailure(
      ctx,
      plan.primary,
      primaryErr,
      Date.now() - t0,
    );
    const fallback = usableFallback(plan);
    if (!primaryFailure.normalized.fallbackEligible || fallback === null) {
      throw primaryFailure;
    }
    await logFallback(ctx, plan.primary, fallback, fallbackReason(primaryFailure));
    const t1 = Date.now();
    try {
      return await attempt(fallback, true);
    } catch (fallbackErr) {
      // Both models are out. Surface the FALLBACK's failure — it is the more
      // recent fact, and the primary's is already in the log two lines up.
      throw await reportFailure(ctx, fallback, fallbackErr, Date.now() - t1);
    }
  }
}

/**
 * One streaming call (the chat agent).
 *
 * `onDelta` receives each non-empty content delta in order. It is guaranteed
 * NOT to be called at all if the call ends up falling back — see the streaming
 * note at the top of this file.
 */
export async function callLlmStream(
  ctx: LlmCallContext,
  plan: ModelPlan,
  request: StreamRequest,
  onDelta: (delta: string) => void,
): Promise<LlmStreamResult> {
  await assertUnderCostCap(ctx);

  const promptChars = JSON.stringify(request.messages ?? []).length;

  // Returned alongside the result so the caller (and the fallback decision)
  // can tell "failed before any token" from "failed mid-answer".
  interface StreamAttempt {
    result: LlmStreamResult | null;
    error: unknown;
    consumed: number;
    latencyMs: number;
  }

  const attempt = async (model: string, fallbackUsed: boolean): Promise<StreamAttempt> => {
    const t0 = Date.now();
    let consumed = 0;
    let rawText = "";
    try {
      const raw = await transport({ ...request, model, stream: true });
      if (!isAsyncIterable(raw)) {
        throw new Error(
          "Expected a stream but the transport returned a ChatCompletion",
        );
      }
      for await (const chunk of raw) {
        consumed++;
        // Opportunistic: some gateways attach usage to the final chunk. We do
        // not ASK for it (see llm-cost.ts on why we don't send
        // stream_options), but we'll take it if it turns up.
        const delta = chunk.choices?.[0]?.delta?.content;
        if (typeof delta !== "string" || delta.length === 0) continue;
        rawText += delta;
        onDelta(delta);
      }
      const latencyMs = Date.now() - t0;
      const cost = tallyCost(ctx, model, {
        promptTokens: estimateTokensFromChars(promptChars),
        completionTokens: estimateTokensFromChars(rawText.length),
        estimated: true,
      });
      return {
        result: { rawText, chunks: consumed, model, fallbackUsed, latencyMs, ...cost },
        error: null,
        consumed,
        latencyMs,
      };
    } catch (e) {
      return { result: null, error: e, consumed, latencyMs: Date.now() - t0 };
    }
  };

  const first = await attempt(plan.primary, false);
  if (first.result) return first.result;

  const primaryFailure = await reportFailure(
    ctx,
    plan.primary,
    first.error,
    first.latencyMs,
  );

  // The safety rule: never re-run a stream the user has already seen part of.
  const alreadyStreamed = first.consumed > 0;
  const fallback = usableFallback(plan);
  if (
    alreadyStreamed ||
    !primaryFailure.normalized.fallbackEligible ||
    fallback === null
  ) {
    if (alreadyStreamed && primaryFailure.normalized.fallbackEligible) {
      console.warn(
        `[llm-client] ${ctx.agent}: ${plan.primary} failed AFTER ${first.consumed} chunks — not falling back, the user has already seen part of this answer.`,
      );
    }
    throw primaryFailure;
  }

  await logFallback(ctx, plan.primary, fallback, fallbackReason(primaryFailure));
  const second = await attempt(fallback, true);
  if (second.result) return second.result;
  throw await reportFailure(ctx, fallback, second.error, second.latencyMs);
}
