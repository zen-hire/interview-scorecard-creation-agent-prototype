// ZEN-317 — per-draft LLM spend estimation, so `DRAFT_COST_CAP_CENTS` can
// actually mean something.
//
// WHY: `.env` has carried `DRAFT_COST_CAP_CENTS=25` since the fork, and until
// now NOTHING in `server/` read it. A runaway loop (a regenerate that keeps
// re-firing Sonnet at 8000 max_tokens) had no ceiling at all. This module is
// the arithmetic half of that cap; the enforcement half lives in
// `llm-client.ts`, which is the only place that can see every call.
//
// ACCURACY EXPECTATION — read this before trusting a number:
// This is a GUARD-RAIL, not billing. Two reasons it will not match an invoice:
//   1. The prices below are list prices hand-copied on 2026-08-05. They go
//      stale. **To update them, edit `PRICES` in this file — it is the only
//      place prices live.**
//   2. We bill against the AssemblyAI LLM Gateway, which may not charge the
//      underlying provider's list price at all.
// Being ~30% wrong is fine for "stop after roughly a quarter". Being wrong by
// 100x is not, which is why unknown models are logged rather than guessed at.

export interface ModelPrice {
  /** USD per 1M input (prompt) tokens. */
  inputPerMTokUsd: number;
  /** USD per 1M output (completion) tokens. */
  outputPerMTokUsd: number;
}

// Keyed by the model id we send to the gateway. Prefix matching handles dated
// variants (e.g. `claude-haiku-4-5-20251001` matches the `claude-haiku-4-5`
// entry) so a new snapshot date doesn't silently become an unpriced model.
//
// List prices as of 2026-08-05 — see the accuracy note above before editing.
const PRICES: Record<string, ModelPrice> = {
  "gpt-4.1": { inputPerMTokUsd: 2.0, outputPerMTokUsd: 8.0 },
  "gpt-5": { inputPerMTokUsd: 1.25, outputPerMTokUsd: 10.0 },
  "gpt-5.1": { inputPerMTokUsd: 1.25, outputPerMTokUsd: 10.0 },
  "claude-sonnet-4-6": { inputPerMTokUsd: 3.0, outputPerMTokUsd: 15.0 },
  "claude-haiku-4-5": { inputPerMTokUsd: 1.0, outputPerMTokUsd: 5.0 },
  "claude-opus-4": { inputPerMTokUsd: 15.0, outputPerMTokUsd: 75.0 },
};

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  /** True when the numbers were estimated from character counts, not reported. */
  estimated: boolean;
}

export interface CostEstimate {
  cents: number;
  /** False when the model isn't in the price table — cost is counted as 0. */
  priced: boolean;
  model: string;
  usage: TokenUsage;
}

function lookupPrice(model: string): ModelPrice | null {
  const exact = PRICES[model];
  if (exact) return exact;
  // Longest-prefix match, so `claude-sonnet-4-6-20260101` prefers the
  // `claude-sonnet-4-6` entry over a hypothetical `claude` entry.
  let best: ModelPrice | null = null;
  let bestLen = 0;
  for (const [key, price] of Object.entries(PRICES)) {
    if (model.startsWith(key) && key.length > bestLen) {
      best = price;
      bestLen = key.length;
    }
  }
  return best;
}

/**
 * Estimate the cost of one completed call, in cents.
 *
 * An UNKNOWN model costs 0 and reports `priced: false`. That choice is
 * deliberate: the alternative (throw, or guess a high price) would let an
 * unpriced model either break every call or trip the cap instantly. The caller
 * logs `priced: false` so an unpriced model is visible rather than silently
 * disabling the cap.
 */
export function estimateCostCents(model: string, usage: TokenUsage): CostEstimate {
  const price = lookupPrice(model);
  if (!price) {
    return { cents: 0, priced: false, model, usage };
  }
  const usd =
    (usage.promptTokens / 1_000_000) * price.inputPerMTokUsd +
    (usage.completionTokens / 1_000_000) * price.outputPerMTokUsd;
  return { cents: usd * 100, priced: true, model, usage };
}

/**
 * Rough token count from a character count.
 *
 * Used for the STREAMING chat call only. We deliberately do NOT add
 * `stream_options: { include_usage: true }` to that request: this whole ticket
 * exists because the gateway rejected a request feature it used to accept, and
 * adding an optional feature to the one request shape that is currently known
 * to work would be a poor trade for a more precise cost guess.
 *
 * ~4 characters per token is the usual English rule of thumb.
 */
export function estimateTokensFromChars(chars: number): number {
  return Math.ceil(chars / 4);
}

/**
 * Read the cap from the environment.
 *
 * Unset, zero, or unparseable → `Infinity` (cap disabled). A prototype that
 * refuses to talk because someone typo'd an env var is worse than one with no
 * cap; the cap is opt-in by having a valid positive value.
 */
export function readCostCapCents(): number {
  const raw = process.env.DRAFT_COST_CAP_CENTS;
  if (raw === undefined || raw.trim() === "") return Infinity;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return Infinity;
  return parsed;
}

/** Pure predicate, split out so it can be unit-tested without a draft store. */
export function isOverCostCap(spentCents: number, capCents: number): boolean {
  return spentCents >= capCents;
}
