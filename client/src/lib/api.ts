// Thin API client for the interview-scorecard wizard. Server is
// exposed via the Vite proxy at /api.

import type { ChatMeta, DraftState, PanelMeta, PartialScorecard } from "../types";

export async function createDraft(): Promise<DraftState> {
  const res = await fetch("/api/draft", { method: "POST" });
  if (!res.ok) throw new Error(`createDraft failed: ${res.status}`);
  return (await res.json()) as DraftState;
}

export async function getDraft(id: string): Promise<DraftState> {
  const res = await fetch(`/api/draft/${id}`);
  if (!res.ok) throw new Error(`getDraft failed: ${res.status}`);
  return (await res.json()) as DraftState;
}

export async function patchDraft(
  id: string,
  field: string,
  newValue: unknown,
): Promise<DraftState> {
  const res = await fetch(`/api/draft/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ field, newValue }),
  });
  if (!res.ok) throw new Error(`patchDraft failed: ${res.status}`);
  return (await res.json()) as DraftState;
}

export interface ChatStreamHandlers {
  onDelta?: (delta: string) => void;
  onChatMeta?: (meta: ChatMeta) => void;
  onPanelMeta?: (meta: PanelMeta) => void;
  // Fires right before the auto-fire Agent 3 generation kicks off so the
  // client can show a "drafting…" overlay on the right panel. The next
  // onPanelMeta clears the overlay.
  onPanelGenerating?: (status: string) => void;
  onError?: (message: string) => void;
  onDone?: () => void;
}

// SSE over POST — native EventSource only supports GET, so we use fetch + reader.
export async function streamChat(
  draftId: string,
  userMessage: string,
  handlers: ChatStreamHandlers,
  signal?: AbortSignal,
): Promise<void> {
  const res = await fetch("/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
    body: JSON.stringify({ draftId, userMessage }),
    signal,
  });
  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => "");
    throw new Error(`streamChat failed: ${res.status} ${text}`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let sep: number;
    while ((sep = buffer.indexOf("\n\n")) !== -1) {
      const rawEvent = buffer.slice(0, sep);
      buffer = buffer.slice(sep + 2);
      const lines = rawEvent.split("\n");
      let eventName = "message";
      let data = "";
      for (const ln of lines) {
        if (ln.startsWith("event:")) eventName = ln.slice(6).trim();
        else if (ln.startsWith("data:")) data += ln.slice(5).trim();
      }
      if (!data) continue;
      try {
        const parsed = JSON.parse(data);
        switch (eventName) {
          case "delta":
            handlers.onDelta?.(parsed.delta);
            break;
          case "chat-meta":
            handlers.onChatMeta?.(parsed.payload as ChatMeta);
            break;
          case "panel-meta":
            handlers.onPanelMeta?.(parsed.payload as PanelMeta);
            break;
          case "panel-generating":
            handlers.onPanelGenerating?.(parsed.payload?.status ?? "drafting");
            break;
          case "error":
            handlers.onError?.(parsed.message);
            break;
          case "done":
            handlers.onDone?.();
            break;
        }
      } catch (e) {
        console.warn("[sse] failed to parse event", eventName, data, e);
      }
    }
  }
}

export interface FinalizeResult {
  // Stub — server still returns the position-creation shape for now.
  // After Phase 7 lands this'll be `{ scorecardId, finalJson }`.
  positionId: string;
  finalJson: PartialScorecard;
}

export async function finalizeDraft(id: string): Promise<FinalizeResult> {
  const res = await fetch("/api/finalize", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ draftId: id }),
  });
  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    throw new Error(
      `finalize failed: ${res.status} — ${
        (errBody as { errors?: string[] }).errors?.join("; ") ?? "unknown"
      }`,
    );
  }
  return (await res.json()) as FinalizeResult;
}
