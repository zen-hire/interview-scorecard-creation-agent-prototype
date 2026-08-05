// SPEC.md §4 Phase 3 — POST /api/chat with SSE.
// Body: { draftId: string, userMessage: string }
// SSE events: delta, user-saved, meta, done, error.

import { Router } from "express";
import { runChatTurn, SseEvent } from "../orchestrator.js";

export const chatRouter = Router();

chatRouter.post("/", async (req, res) => {
  const { draftId, userMessage } = req.body ?? {};
  if (typeof draftId !== "string" || typeof userMessage !== "string") {
    res.status(400).json({ error: "Missing draftId or userMessage" });
    return;
  }

  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  // Force the headers out so the client sees the response immediately.
  res.flushHeaders?.();
  res.write(": connected\n\n");
  // Disable Nagle on the underlying TCP socket so each SSE event is sent
  // on its own without waiting for more data to fill a packet.
  res.socket?.setNoDelay(true);
  console.log(`[chat-route] opened SSE for draft ${draftId}`);

  const emit = (event: SseEvent) => {
    const payload = `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
    res.write(payload);
    console.log(`[chat-route] emit ${event.type}`);
  };

  let closed = false;
  // Listen on the RESPONSE close, not the request — req emits "close" when the
  // request body finishes streaming in (early in the lifecycle), which would
  // cause every subsequent emit to be silently dropped.
  res.on("close", () => {
    closed = true;
    console.log("[chat-route] response closed");
  });

  try {
    await runChatTurn(draftId, userMessage, (e) => {
      if (!closed) emit(e);
    });
  } catch (e) {
    // ZEN-317 last-resort net. `runChatTurn` handles agent failures itself and
    // emits a proper error event; anything reaching here is a bug in the
    // orchestrator, not a model problem — so it must NOT leak the raw
    // exception message to the browser the way it used to.
    console.error("[chat-route] unhandled error in runChatTurn:", e);
    if (!closed) {
      emit({
        type: "error",
        message:
          "Something went wrong on our side. Your draft is saved — try again.",
        code: "unknown",
        retryable: true,
        agent: "chat",
      });
      emit({ type: "done" });
    }
  } finally {
    if (!closed) res.end();
  }
});
