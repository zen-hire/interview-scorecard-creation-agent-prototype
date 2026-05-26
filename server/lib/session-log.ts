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
  | "error";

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
