// SPEC.md §4 Phase 3 — chat surface with streaming bubbles, single+multi chips.

import { useEffect, useMemo, useRef, useState } from "react";
import type { ChatMessageView } from "../types";

interface Props {
  chatHistory: ChatMessageView[];
  // Id of the streaming message, if any, so we can render its cursor caret.
  streamingId: string | null;
  busy: boolean;
  onSendMessage: (text: string) => void;
  // Whether the last assistant turn finished and we are awaiting user input.
  awaitingUser: boolean;
  // True while Agent 3 is auto-firing the full-scorecard generation. We
  // show an ephemeral status indicator below the latest bot message that
  // cycles through "preparing competencies…", "preparing questions…",
  // "mapping…" — so the recruiter sees progress in the chat itself, not
  // just on the right panel overlay.
  generating?: boolean;
}

export function ChatSurface({
  chatHistory,
  streamingId,
  busy,
  onSendMessage,
  awaitingUser,
  generating,
}: Props) {
  const [input, setInput] = useState("");
  // Multi-select state is lifted here so the Done button can live in the
  // input area (replacing the send button) — that way clicking individual
  // chips never reflows the row.
  const [multiSelected, setMultiSelected] = useState<Set<string>>(new Set());
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    scrollerRef.current?.scrollTo({
      top: scrollerRef.current.scrollHeight,
      behavior: "smooth",
    });
  }, [chatHistory, streamingId]);

  const handleSend = (text: string) => {
    const trimmed = text.trim();
    if (!trimmed || busy) return;
    setInput("");
    if (textareaRef.current) textareaRef.current.style.height = "auto";
    onSendMessage(trimmed);
  };

  // Find the latest assistant message that has quick replies, so we render
  // its chips at the bottom. Hide chips while a new assistant turn streams.
  const lastAssistantIdx = (() => {
    for (let i = chatHistory.length - 1; i >= 0; i--) {
      if (chatHistory[i]!.role === "assistant") return i;
    }
    return -1;
  })();
  const lastAssistant = lastAssistantIdx === -1 ? null : chatHistory[lastAssistantIdx]!;
  const showChipsBelow =
    lastAssistant !== null &&
    lastAssistant.id !== streamingId &&
    (lastAssistant.quickReplies?.length ?? 0) > 0;
  const inMultiMode =
    showChipsBelow && lastAssistant?.quickRepliesMode === "multi";

  // Reset the multi-select set whenever the active assistant message
  // changes (new turn, new chip set).
  useEffect(() => {
    setMultiSelected(new Set());
  }, [lastAssistant?.id]);

  const handleDoneClick = () => {
    if (multiSelected.size === 0) return;
    const joined = Array.from(multiSelected).join(", ");
    setMultiSelected(new Set());
    onSendMessage(joined);
  };

  const toggleMulti = useMemo(
    () => (opt: string) => {
      setMultiSelected((prev) => {
        const next = new Set(prev);
        if (next.has(opt)) next.delete(opt);
        else next.add(opt);
        return next;
      });
    },
    [],
  );

  return (
    <div className="flex flex-col bg-white rounded-2xl border border-zen-border shadow-sm overflow-hidden flex-1 min-h-0 animate-fade-in">
      {/* Messages */}
      <div
        ref={scrollerRef}
        className="flex-1 overflow-y-auto p-6 space-y-6 scrollbar-hide bg-slate-50/30 pt-8"
      >
        {chatHistory.length === 0 ? (
          <div className="text-slate-400 text-center mt-12">
            Start by telling me about the role…
          </div>
        ) : null}
        {chatHistory.map((m) => (
          <MessageBubble
            key={m.id}
            message={m}
            isStreaming={m.id === streamingId}
            renderChipsInline={false}
          />
        ))}
        {generating ? <GeneratingStatus /> : null}
      </div>

      {/* Chips strip — sits between the scroller and the input. Multi-mode
          chips are now CONTROLLED (selection state lives in ChatSurface) so
          the Done button can be hoisted into the input area. */}
      {showChipsBelow && lastAssistant ? (
        <Chips
          options={lastAssistant.quickReplies!}
          mode={lastAssistant.quickRepliesMode ?? "single"}
          onSend={handleSend}
          busy={busy}
          multiSelected={multiSelected}
          onToggleMulti={toggleMulti}
        />
      ) : null}

      {/* Slim input — keeps the chat surface from feeling chunky. */}
      <div className="bg-white border-t border-zen-border px-3 py-2.5 flex items-center gap-2">
        <div className="relative flex-1 bg-slate-50 border border-zen-border rounded-xl focus-within:border-zen-primary focus-within:ring-1 focus-within:ring-zen-primary/20 transition-all">
          <textarea
            ref={textareaRef}
            rows={1}
            value={input}
            placeholder="Type your response…"
            // text-sm has a default line-height of 20px. With py-2 (8px top
            // + 8px bottom) and min-height = 36px (= 8 + 20 + 8), the single
            // line of text sits perfectly centered. Send button is h-9 (36px)
            // so wrapper + button align exactly.
            className="w-full bg-transparent px-3 py-2 outline-none resize-none text-sm text-zen-dark scrollbar-hide max-h-[120px] block"
            style={{ minHeight: 36 }}
            onChange={(e) => {
              setInput(e.target.value);
              e.target.style.height = "auto";
              e.target.style.height = `${e.target.scrollHeight}px`;
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                handleSend(input);
              }
            }}
          />
        </div>
        {/* Right-side action. In multi-select mode this becomes the Done
            button (wider, shows count) so the user doesn't have to look for
            it on a wrapped chip row. Otherwise it's a slim send button. */}
        {inMultiMode ? (
          <button
            type="button"
            disabled={busy || multiSelected.size === 0}
            onClick={handleDoneClick}
            title={busy ? "Assistant is replying…" : "Submit selected"}
            className="h-9 px-4 rounded-xl bg-zen-primary text-white text-sm font-semibold flex items-center gap-1.5 flex-shrink-0 hover:bg-zen-primary-dark transition-colors shadow-sm disabled:opacity-40 disabled:cursor-not-allowed"
          >
            {busy ? (
              <iconify-icon icon="lucide:loader-2" class="text-sm animate-spin"></iconify-icon>
            ) : (
              <>
                Done
                <span className="tabular-nums">({multiSelected.size})</span>
              </>
            )}
          </button>
        ) : (
          <button
            type="button"
            disabled={busy || !input.trim()}
            onClick={() => handleSend(input)}
            title={busy ? "Assistant is replying…" : "Send"}
            className="h-9 px-3.5 rounded-xl bg-zen-primary text-white flex items-center justify-center flex-shrink-0 hover:bg-zen-primary-dark transition-colors shadow-sm disabled:opacity-40 disabled:cursor-not-allowed"
          >
            {busy ? (
              <iconify-icon icon="lucide:loader-2" class="text-base animate-spin"></iconify-icon>
            ) : (
              <iconify-icon icon="lucide:send" class="text-base"></iconify-icon>
            )}
          </button>
        )}
      </div>
    </div>
  );
}

function MessageBubble({
  message,
  isStreaming,
}: {
  message: ChatMessageView;
  isStreaming: boolean;
  renderChipsInline: boolean;
}) {
  const isUser = message.role === "user";
  if (isUser) {
    return (
      <div className="flex items-start gap-4 flex-row-reverse animate-slide-up">
        <div className="w-8 h-8 rounded-full bg-slate-200 flex-shrink-0 flex items-center justify-center text-slate-600 mt-1 text-xs font-bold">
          ME
        </div>
        <div className="flex flex-col gap-2 max-w-[80%] items-end">
          <div className="bg-white border border-zen-border text-zen-dark px-4 py-2.5 rounded-xl shadow-sm relative">
            {/* WhatsApp-style tail. Inline SVG instead of the CSS
                border-trick because the latter leaves sub-pixel diagonal
                ring widths (~0.7px) that browsers anti-alias away on
                one of the two slants, giving the impression that only
                one edge is bordered. With SVG, both slants get a clean
                uniform 1px stroke matching the bubble's own border.
                Path is open (M-L-L, no Z) so only the two visible slants
                are stroked — the implicit close along the bubble's
                right edge is fill-only, so the tail blends seamlessly
                into the bubble. Tip y = top(10) + path_y(8) = 18px,
                which is the visual center of the 32px avatar circle
                with mt-1. */}
            <svg
              width="8"
              height="16"
              viewBox="0 0 8 16"
              className="absolute -right-2 pointer-events-none overflow-visible"
              style={{ top: 10 }}
              aria-hidden="true"
            >
              <path
                d="M 0 0 L 8 8 L 0 16"
                fill="#ffffff"
                stroke="#e2e8f0"
                strokeWidth="1"
                strokeLinejoin="miter"
              />
            </svg>
            <p className="text-[13.5px] whitespace-pre-wrap leading-relaxed">{message.content}</p>
          </div>
        </div>
      </div>
    );
  }
  return (
    <div className="flex items-start gap-4 animate-slide-up">
      <div className="w-8 h-8 rounded-full bg-zen-primary flex-shrink-0 flex items-center justify-center text-white mt-1">
        <iconify-icon icon="lucide:bot" class="text-sm"></iconify-icon>
      </div>
      <div className="flex flex-col gap-3 max-w-[85%]">
        <div className="bg-zen-accent text-zen-text-dark border border-zen-primary/30 px-4 py-2.5 rounded-xl shadow-sm relative">
          {/* WhatsApp-style tail. See user-bubble tail comment for why
              inline SVG is used over the CSS border-trick. */}
          <svg
            width="8"
            height="16"
            viewBox="0 0 8 16"
            className="absolute -left-2 pointer-events-none overflow-visible"
            style={{ top: 10 }}
            aria-hidden="true"
          >
            <path
              d="M 8 0 L 0 8 L 8 16"
              style={{
                fill: "rgb(var(--zen-accent))",
                stroke: "rgb(var(--zen-primary) / 0.3)",
              }}
              strokeWidth="1"
              strokeLinejoin="miter"
            />
          </svg>
          {isStreaming && message.content === "" ? (
            // Pre-first-delta state: orchestrator is awaiting Agent 3
            // (panel extractor) before Agent 1 (chat) starts streaming.
            // That window is ~1.5-2s of dead air with the serial flow;
            // the three-dot indicator gives a clear "I heard you, I'm
            // thinking" signal so the user doesn't think the send was
            // lost. Replaced by the streaming text + caret the moment
            // the first delta arrives.
            <div className="flex items-center gap-1 h-[20px]" aria-label="Bot is thinking">
              <span className="w-1.5 h-1.5 rounded-full bg-zen-primary/60 animate-pulse-dot" style={{ animationDelay: "-0.32s" }} />
              <span className="w-1.5 h-1.5 rounded-full bg-zen-primary/60 animate-pulse-dot" style={{ animationDelay: "-0.16s" }} />
              <span className="w-1.5 h-1.5 rounded-full bg-zen-primary/60 animate-pulse-dot" />
            </div>
          ) : (
            <p className="text-[13.5px] leading-relaxed whitespace-pre-wrap">
              {message.content}
              {isStreaming ? <span className="opacity-70 animate-pulse">▍</span> : null}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

// Ephemeral status row shown beneath the latest bot message while
// Agent 3's auto-fire generation is running. All lines (including the
// two "real work phase" ones) live in a single pool that's shuffled
// per mount, so the order is fully random each session. NOT persisted
// to chat history — removed the instant `generating` flips false.
const STATUS_LINES = [
  "Preparing competencies…",
  "Preparing questions…",
  "Mapping questions to competencies (and arguing with the AI about each one)…",
  "Reminding the model that 5/5 importance is not for every skill…",
  "Pairing questions with rubrics, like a dating app for evaluators…",
  "Untangling the spaghetti of soft skills…",
  "Convincing the AI that 'communication' doesn't belong on every question…",
  "Negotiating with the LLM about who's a 'must-have'…",
  "Double-checking nobody asked 'what's your biggest weakness?' twice…",
  "Calibrating the rubrics so 'meets expectations' actually means something…",
  "Talking the model down from a 12-question marathon…",
  "Making sure the scenarios aren't all variations of 'angry customer'…",
];

function shuffle<T>(arr: T[]): T[] {
  const out = arr.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

function GeneratingStatus() {
  // Shuffle once per mount so every generation sees a different order.
  const linesRef = useRef<string[]>(shuffle(STATUS_LINES));
  const [stageIdx, setStageIdx] = useState(0);
  useEffect(() => {
    const id = setInterval(() => {
      setStageIdx((i) => i + 1);
    }, 5000);
    return () => clearInterval(id);
  }, []);

  const label = linesRef.current[stageIdx % linesRef.current.length];

  return (
    <div className="flex items-start gap-4 animate-slide-up">
      <div className="w-8 h-8 rounded-full bg-zen-primary flex-shrink-0 flex items-center justify-center text-white mt-1">
        <iconify-icon icon="lucide:bot" class="text-sm"></iconify-icon>
      </div>
      <div className="flex flex-col gap-3 max-w-[85%]">
        <div className="bg-zen-accent text-zen-text-dark border border-zen-primary/30 px-4 py-2.5 rounded-xl rounded-tl-sm shadow-sm">
          <div className="flex items-center gap-2 min-h-[20px]">
            <span className="w-1.5 h-1.5 rounded-full bg-zen-primary/60 animate-pulse-dot" style={{ animationDelay: "-0.32s" }} />
            <span className="w-1.5 h-1.5 rounded-full bg-zen-primary/60 animate-pulse-dot" style={{ animationDelay: "-0.16s" }} />
            <span className="w-1.5 h-1.5 rounded-full bg-zen-primary/60 animate-pulse-dot" />
            <span className="text-[13.5px] text-zen-text-dark/80 italic ml-1.5">
              {label}
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}

function Chips({
  options,
  mode,
  onSend,
  busy,
  multiSelected,
  onToggleMulti,
}: {
  options: string[];
  mode: "single" | "multi";
  onSend: (text: string) => void;
  busy: boolean;
  multiSelected: Set<string>;
  onToggleMulti: (opt: string) => void;
}) {
  if (mode === "single") {
    return (
      <div className="px-6 py-3 bg-white border-t border-zen-border flex flex-wrap gap-2">
        {options.map((opt) => (
          <button
            key={opt}
            disabled={busy}
            onClick={() => onSend(opt)}
            className="border border-zen-primary text-zen-primary bg-white hover:bg-zen-primary hover:text-white px-4 py-2 rounded-full text-sm font-medium transition-colors shadow-sm disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {opt}
          </button>
        ))}
      </div>
    );
  }

  // Multi — chips toggle into parent state; Done lives in the input area now.
  return (
    <div className="px-6 py-3 bg-white border-t border-zen-border flex flex-wrap items-center gap-2">
      {options.map((opt) => {
        const on = multiSelected.has(opt);
        return (
          <button
            key={opt}
            disabled={busy}
            onClick={() => onToggleMulti(opt)}
            className={`border px-4 py-2 rounded-full text-sm font-medium transition-colors shadow-sm disabled:opacity-50 disabled:cursor-not-allowed ${
              on
                ? "bg-zen-primary text-white border-zen-primary"
                : "bg-white text-zen-primary border-zen-primary hover:bg-zen-primary/10"
            }`}
          >
            {opt}
          </button>
        );
      })}
    </div>
  );
}
