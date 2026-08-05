// ZEN-317 — the single place where an LLM failure becomes something we can
// read, log, classify and show to a human.
//
// WHY THIS EXISTS (the incident it was built for):
// On 2026-08-04 the AssemblyAI LLM Gateway started rejecting `response_format`
// for `gpt-4.1`, a model it had accepted the day before. The chat agent broke
// completely, and the ONLY signal anywhere in the system was a chat bubble
// reading:
//
//     [error: Chat agent failed: 400 status code (no body)]
//
// That string is the SDK's own wording for "the server said 400 and sent no
// body". It tells the recruiter nothing (they think they typed something
// wrong), and it tells the developer almost nothing either — not which agent,
// not which model, not what the gateway actually objected to. Diagnosis took
// ~20 minutes of manual gateway probing.
//
// So every LLM failure now flows through `normalizeLlmError()`, which splits
// the failure into two audiences that must never be mixed:
//
//   * `userMessage`   — safe to render verbatim in the UI. Never contains an
//                       HTTP status, an SDK wrapper string, a stack, or the
//                       provider's body.
//   * `detail` / the  — everything a developer needs: agent, model, status,
//     structured        provider body (INCLUDING the fact that it was empty,
//     log fields        which is what used to get silently discarded),
//                       request id, and the full `.cause` chain.
//
// The cause-chain walk (`walkCauses`) used to live inline in the orchestrator's
// catch block. It is here now because all three agents need it, not just chat:
// the OpenAI SDK hides the real error (TLS handshake, DNS, socket reset) inside
// `.cause`, sometimes `.cause.cause`, behind a generic APIConnectionError whose
// message is the useless string "Connection error.".

// ---------- audiences ----------

// The three agents whose failures can reach the browser over SSE. This is the
// pinned cross-repo contract (the position app pipes our SSE bytes straight to
// its chat UI), so it must not grow casually.
export type SseErrorAgent = "chat" | "panel" | "final";

// Everywhere we call an LLM. `health` is the model probe, which never reaches
// the browser but must still be logged the same way.
export type LlmCallSite = SseErrorAgent | "health";

// Stable machine codes carried on the SSE `error` event. The UI switches on
// these; they are a contract, so treat additions as a contract change.
export type LlmErrorCode =
  | "llm_unavailable"
  | "llm_request_rejected"
  | "cost_cap_reached"
  | "unknown";

// Our internal, finer-grained classification. `code` is derived from this.
// The distinction that actually matters operationally is
// request-rejected (our REQUEST is wrong → another model may accept it)
// versus everything else (the provider is unwell → another model will not help
// and trying one would mask a real outage).
export type LlmFailureKind =
  | "request-rejected"
  | "auth"
  | "rate-limited"
  | "unavailable"
  | "cost-cap"
  | "unknown";

export interface NormalizedLlmError {
  agent: LlmCallSite;
  model: string;
  kind: LlmFailureKind;
  code: LlmErrorCode;
  /** Whether the UI should offer a retry button. */
  retryable: boolean;
  /** Whether trying the configured alternative model could plausibly help. */
  fallbackEligible: boolean;
  status: number | null;
  /** The provider's response body, stringified. `null` when there wasn't one. */
  providerBody: string | null;
  /**
   * True when the provider returned an error status with NO body at all. This
   * is recorded explicitly because it is exactly the 2026-08-04 signature, and
   * because "no body" used to be indistinguishable from "we forgot to log the
   * body".
   */
  providerBodyEmpty: boolean;
  requestId: string | null;
  /** Any "…does not support…" style hint we could find, for the fallback log. */
  featureHint: string | null;
  /** Safe to render in the UI verbatim. */
  userMessage: string;
  /** LOG ONLY. Full chain + stack. Never goes near the browser. */
  detail: string;
}

// ---------- cost cap ----------

/**
 * Thrown by the LLM chokepoint when a draft has already spent its budget.
 * A distinct class (rather than a generic Error) so the normalizer can
 * classify it without string-matching a message.
 */
export class CostCapError extends Error {
  readonly draftId: string;
  readonly spentCents: number;
  readonly capCents: number;

  constructor(draftId: string, spentCents: number, capCents: number) {
    super(
      `Draft ${draftId} reached its LLM cost cap (${spentCents.toFixed(2)}¢ of ${capCents}¢)`,
    );
    this.name = "CostCapError";
    this.draftId = draftId;
    this.spentCents = spentCents;
    this.capCents = capCents;
  }
}

/**
 * What the LLM chokepoint throws once a call has definitively failed (primary
 * AND fallback, where a fallback exists).
 *
 * It is a real `Error` so ordinary `try/catch` and stack traces keep working,
 * but it carries the whole `NormalizedLlmError` so callers never have to
 * re-parse anything. `message` is the DEVELOPER message; the recruiter-safe
 * string is `normalized.userMessage`.
 */
export class LlmCallError extends Error {
  readonly normalized: NormalizedLlmError;

  constructor(normalized: NormalizedLlmError) {
    super(
      `${normalized.agent} agent failed on ${normalized.model} (${normalized.kind}${
        normalized.status !== null ? `, status ${normalized.status}` : ""
      })`,
    );
    this.name = "LlmCallError";
    this.normalized = normalized;
  }
}

/** Narrow an unknown catch value to our normalized failure, if it is one. */
export function asLlmCallError(err: unknown): LlmCallError | null {
  return err instanceof LlmCallError ? err : null;
}

// ---------- user-facing copy ----------

// One sentence per failure kind. Rules: no status codes, no model names, no
// provider wording — and always say the draft is safe, because the recruiter's
// first fear is that they lost their work.
const USER_MESSAGES: Record<LlmFailureKind, string> = {
  "request-rejected":
    "The AI service rejected this request. Your draft is saved — this one needs a fix on our side, so please let the team know.",
  auth: "The AI service isn't configured correctly right now. Your draft is saved — please let the team know.",
  "rate-limited":
    "The AI is busy right now. Your draft is saved — wait a moment and try again.",
  unavailable:
    "The AI is temporarily unavailable. Your draft is saved — try again.",
  "cost-cap":
    "This draft has used up its AI budget. Your draft is saved — you can still edit it by hand, but the assistant can't make more changes.",
  unknown:
    "Something went wrong talking to the AI. Your draft is saved — try again.",
};

const CODE_BY_KIND: Record<LlmFailureKind, LlmErrorCode> = {
  // Our request is malformed/unsupported. Retrying the identical request will
  // fail identically, so don't invite the user to hammer it.
  "request-rejected": "llm_request_rejected",
  // Auth is a deployment problem; from the recruiter's seat the AI is simply
  // not there, so it reads as "unavailable".
  auth: "llm_unavailable",
  "rate-limited": "llm_unavailable",
  unavailable: "llm_unavailable",
  "cost-cap": "cost_cap_reached",
  unknown: "unknown",
};

const RETRYABLE_BY_KIND: Record<LlmFailureKind, boolean> = {
  "request-rejected": false,
  auth: false,
  "rate-limited": true,
  unavailable: true,
  "cost-cap": false,
  unknown: true,
};

// ---------- unknown-shape readers (no `any`) ----------

function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : null;
}
function asString(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}
function asNumber(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/**
 * Flatten an error and its `.cause` chain into readable lines.
 *
 * Lifted verbatim-in-spirit out of `orchestrator.ts`'s inline catch block so
 * all three agents share it. Depth-capped at 5 because a cyclic `.cause` is a
 * real thing in wrapped fetch errors.
 */
export function walkCauses(err: unknown): string {
  const parts: string[] = [];
  let cur: unknown = err;
  let depth = 0;
  const seen = new Set<unknown>();
  while (cur && depth < 5 && !seen.has(cur)) {
    seen.add(cur);
    const rec = asRecord(cur);
    const name = asString(rec?.name) ?? "?";
    const msg = asString(rec?.message) ?? String(cur);
    const code = rec?.code ? ` code=${String(rec.code)}` : "";
    const status = rec?.status ? ` status=${String(rec.status)}` : "";
    const errno = rec?.errno ? ` errno=${String(rec.errno)}` : "";
    parts.push(`  [${depth}] ${name}: ${msg}${code}${status}${errno}`);
    cur = rec?.cause;
    depth++;
  }
  return parts.join("\n");
}

// Node/undici transport-level failure codes. These mean "we never got an
// answer", which is categorically different from "the answer was 400".
const NETWORK_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ENOTFOUND",
  "ETIMEDOUT",
  "EPIPE",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
]);

const NETWORK_NAMES = /APIConnection(Timeout)?Error|AbortError|TimeoutError|FetchError|TypeError/i;

// "…does not support response_format", "unsupported parameter: stream", etc.
// Used only to enrich the fallback log line — classification is by status, not
// by this regex, because provider wording changes without notice.
const FEATURE_REJECTION =
  /(?:does not support|not supported|unsupported|unrecognized|unknown)[^.\n]{0,80}/i;

/** Walk the chain and return the first record for which `pick` yields a value. */
function findInChain<T>(err: unknown, pick: (rec: Record<string, unknown>) => T | null): T | null {
  let cur: unknown = err;
  let depth = 0;
  const seen = new Set<unknown>();
  while (cur && depth < 5 && !seen.has(cur)) {
    seen.add(cur);
    const rec = asRecord(cur);
    if (rec) {
      const hit = pick(rec);
      if (hit !== null && hit !== undefined) return hit;
    }
    cur = rec?.cause;
    depth++;
  }
  return null;
}

function classify(status: number | null, isNetwork: boolean): LlmFailureKind {
  if (status === 401 || status === 403) return "auth";
  if (status === 429) return "rate-limited";
  if (status !== null && status >= 400 && status < 500) {
    // Every other 4xx says "the server understood you and refused" — i.e. OUR
    // request is the problem. That is the one class where switching models can
    // legitimately help, and it covers the 2026-08-04 empty-body 400.
    return "request-rejected";
  }
  if (status !== null && status >= 500) return "unavailable";
  if (isNetwork) return "unavailable";
  return "unknown";
}

/**
 * Turn any thrown value into a fully-attributed failure record.
 *
 * `agent` and `model` are supplied by the caller rather than sniffed, because
 * "which agent failed" is the single most valuable field in the log and the
 * error object has no idea.
 */
export function normalizeLlmError(
  err: unknown,
  ctx: { agent: LlmCallSite; model: string },
): NormalizedLlmError {
  if (err instanceof CostCapError) {
    return {
      agent: ctx.agent,
      model: ctx.model,
      kind: "cost-cap",
      code: "cost_cap_reached",
      retryable: false,
      fallbackEligible: false,
      status: null,
      providerBody: null,
      providerBodyEmpty: false,
      requestId: null,
      featureHint: null,
      userMessage: USER_MESSAGES["cost-cap"],
      detail: `${err.name}: ${err.message}`,
    };
  }

  const status = findInChain(err, (rec) => asNumber(rec.status));

  const codeStr = findInChain(err, (rec) => asString(rec.code));
  const nameStr = findInChain(err, (rec) => asString(rec.name));
  const isNetwork =
    (codeStr !== null && NETWORK_CODES.has(codeStr)) ||
    (status === null && nameStr !== null && NETWORK_NAMES.test(nameStr));

  const kind = classify(status, isNetwork);

  // The SDK parks the parsed provider body on `.error`. When the gateway sends
  // an error status with an empty body, `.error` is undefined and the ONLY
  // trace of the body's emptiness is the SDK's message text. Record both.
  const bodyValue = findInChain(err, (rec) =>
    rec.error !== undefined && rec.error !== null ? rec.error : null,
  );
  const providerBody =
    bodyValue === null
      ? null
      : typeof bodyValue === "string"
        ? bodyValue
        : safeStringify(bodyValue);
  const providerBodyEmpty = status !== null && providerBody === null;

  const requestId =
    findInChain(err, (rec) => asString(rec.request_id)) ??
    findInChain(err, (rec) => asString(rec.requestID));

  const chain = walkCauses(err);
  const topMessage =
    err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  const stack = err instanceof Error ? (err.stack ?? "") : "";

  const featureHint =
    (providerBody ?? "").match(FEATURE_REJECTION)?.[0]?.trim() ??
    topMessage.match(FEATURE_REJECTION)?.[0]?.trim() ??
    null;

  return {
    agent: ctx.agent,
    model: ctx.model,
    kind,
    code: CODE_BY_KIND[kind],
    retryable: RETRYABLE_BY_KIND[kind],
    // Only a request-shape rejection justifies trying a different model. A 5xx
    // or a socket reset means the provider is unwell; swapping models there
    // would quietly convert a real outage into "everything is fine, we just
    // used the other model", which is precisely the risk this ticket names.
    fallbackEligible: kind === "request-rejected",
    status,
    providerBody,
    providerBodyEmpty,
    requestId,
    featureHint,
    userMessage: USER_MESSAGES[kind],
    detail:
      `${topMessage}\n--- cause chain ---\n${chain}` +
      (providerBody !== null ? `\n--- provider body ---\n${providerBody}` : "") +
      (providerBodyEmpty ? `\n--- provider body ---\n(empty — server sent a status with no body)` : "") +
      (stack ? `\n--- stack ---\n${stack}` : ""),
  };
}

/**
 * The structured payload for the `llm.call.failed` log event. Kept as its own
 * function so the shape can't drift between the three agents.
 */
export function llmFailureLogPayload(
  n: NormalizedLlmError,
  extra: { latencyMs: number; turnIdx?: number },
): Record<string, unknown> {
  return {
    agent: n.agent,
    model: n.model,
    status: n.status,
    providerBody: n.providerBody,
    providerBodyEmpty: n.providerBodyEmpty,
    requestId: n.requestId,
    kind: n.kind,
    code: n.code,
    retryable: n.retryable,
    featureHint: n.featureHint,
    latencyMs: extra.latencyMs,
    ...(extra.turnIdx !== undefined ? { turnIdx: extra.turnIdx } : {}),
    detail: n.detail,
  };
}

function safeStringify(v: unknown): string {
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}
