// Append-only JSONL session logger. One file per draft, one line per event.
// Lets us replay any session, debug agent decisions, and iterate on prompts.
//
// Location: <repo>/logs/<draftId>.jsonl
// Each line:  { ts: ISO8601, type: string, ...payload }
//
// To inspect a session:
//   - tail -f logs/<draftId>.jsonl
//   - jq -c '.' logs/<draftId>.jsonl | less
//   - npm run logs                                  (lists all drafts)
//   - npm run logs:show <draftId>                   (pretty-prints one draft)

import { appendFile, mkdir, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const LOG_DIR = resolve(__dirname, "..", "..", "logs");

let initPromise: Promise<void> | null = null;
async function ensureDir() {
  if (!initPromise) initPromise = mkdir(LOG_DIR, { recursive: true }).then(() => {});
  return initPromise;
}

export type SessionEventType =
  | "draft-created"
  | "user-message"
  | "state-recap"
  | "agent1-request"
  | "agent1-response"
  | "agent3-request"
  | "agent3-response"
  | "extracted-fields-after-turn"
  | "manual-edit"
  | "finalize-request"
  | "finalize-response"
  | "error"
  // ---- ZEN-317 observability events ----
  // Dotted names, unlike the older hyphenated ones, because these are the
  // cross-cutting reliability events named in the ticket's logging table and
  // they read better when grepped together (`jq 'select(.type|startswith("llm."))'`).
  /** error — any agent's LLM call threw. Carries agent/model/status/body/latency. */
  | "llm.call.failed"
  /** warn — the primary model rejected the request shape and the alternative was used. */
  | "llm.model.fallback"
  /** warn — an extractor returned unparseable or empty JSON (previously swallowed). */
  | "llm.extraction.invalid"
  /** warn — a draft reached DRAFT_COST_CAP_CENTS and further calls were refused. */
  | "draft.cost.capped"
  /** info — the shrink-don't-drop time-budget enforcer rewrote question timings. */
  | "timebudget.clamped"
  /** error — a /api/health probe found a configured model that rejects our request shape. */
  | "health.model.probe.failed"
  // ---- ZEN-322 competency-inheritance events ----
  // Same dotted convention as the ZEN-317 block above, for the same reason:
  // `jq 'select(.type|startswith("competenc"))'` reads the whole inheritance
  // story of a session in one pass.
  /** info — the draft was seeded with competencies from a position. */
  | "competencies.inherited"
  /** warn — generation was attempted with no seeded competencies. */
  | "competencies.missing"
  /**
   * error — the AI put a name in `competenciesMeasured` that is not in the
   * inherited set. Deliberately ERROR, not WARN: with competencies now
   * inherited rather than authored, an invented name is a defect signal (the
   * prompt drifted, or the guard was bypassed), not routine noise.
   */
  | "competency.invented"
  /**
   * info — a competency that was inherited, later removed, and has now been put
   * back. The counterpart to `competency.invented`: both are the model emitting
   * a competency that is not currently on the scorecard, and the pair of events
   * is what tells them apart in a replay — one was in the inherited set and one
   * never was.
   */
  | "competency.restored"
  // ---- ZEN-323 output-shape events ----
  /**
   * info — the finalized scorecard carried fields that only fit in the
   * payload's zenhire_extensions area (no slot on the fixed-up ATS door).
   * Makes the size of the contract gap measurable per scorecard.
   */
  | "finalize.shape.extension_used"
  // ---- ZEN-331 chat-truthfulness events ----
  /**
   * warn — the chat agent's reply claims a change in the past tense while the
   * panel pass changed NOTHING this turn. Heuristic (see lib/turn-diff.ts),
   * and a defect signal: the turn-diff block should make this unreachable.
   */
  | "chat.change.reported_mismatch"
  // ---- ZEN-368 Flow A (test-library entry) events ----
  /** info — the ask step fired: the agent asked which competencies to measure. */
  | "flowA.competencies.asked"
  /** info — the recruiter completed a pick; the anchor learned their choice. */
  | "flowA.competencies.picked"
  // (flowA.competency.no_match and flowA.competency.created are emitted on the
  //  position-app side — the picker and the catalog live there, this service
  //  never sees a search happen. Recorded here so nobody hunts for them.)
  // ---- ZEN-332 speech-processing policy events ----
  /**
   * warn — a position competency was assigned to a speech-processing question
   * and was stripped. The counterpart to `competency.invented`: that one
   * catches competencies from nowhere, this one catches REAL competencies in
   * the wrong group — where production would discard them and the real
   * questions would measure less than the position needs.
   */
  | "speech.competency.rejected"
  /**
   * warn — the model authored a speech-processing question even though the
   * group is system-supplied (`SPEECH_PROCESSING_AUTHORABLE` off), and the
   * question was removed. Production ships its own four; anything authored
   * here is discarded at the ATS boundary.
   */
  | "speech.question.rejected";

/**
 * Synthetic draft id for events that belong to no draft — today only the
 * health probe (ZEN-317 AC4).
 *
 * WHY a synthetic id rather than a second log path: `logEvent` is keyed by
 * draft id because one file per draft is what makes a session replayable, and
 * every existing tool (`npm run logs`, `npm run logs:show`, the jq recipes
 * above) assumes that layout. Giving the probe its own pseudo-draft keeps all
 * of those working for free. The leading underscore cannot collide with a
 * `randomUUID()` draft id, and it sorts to the top of `logs/`.
 */
export const HEALTH_LOG_ID = "_health";

export async function logEvent(
  draftId: string,
  type: SessionEventType,
  payload: Record<string, unknown>,
): Promise<void> {
  try {
    await ensureDir();
    const line =
      JSON.stringify({ ts: new Date().toISOString(), type, ...payload }) + "\n";
    await appendFile(resolve(LOG_DIR, `${draftId}.jsonl`), line, "utf8");
  } catch (e) {
    console.warn(`[session-log] failed to write event ${type} for ${draftId}:`, e);
  }
}

export async function listSessions(): Promise<string[]> {
  try {
    await ensureDir();
    const files = await readdir(LOG_DIR);
    return files.filter((f) => f.endsWith(".jsonl")).map((f) => f.replace(".jsonl", ""));
  } catch {
    return [];
  }
}
