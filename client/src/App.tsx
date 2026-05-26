// Top-level orchestration: picker → workspace → final result.

import { useCallback, useState } from "react";
import {
  createDraft,
  finalizeDraft,
  patchDraft,
  streamChat,
} from "./lib/api";
import type {
  ChatMessageView,
  ChatMeta,
  DraftState,
  PanelMeta,
  PartialPosition,
} from "./types";
import { SetupModePicker } from "./components/SetupModePicker";
import { ChatSurface } from "./components/ChatSurface";
import { ExtractionPanel } from "./components/ExtractionPanel";
import { PillEditModal } from "./components/PillEditModal";
import { FinalizeConfirmModal } from "./components/FinalizeConfirmModal";
import { FinalResultView } from "./components/FinalResultView";
import { UploadJdView } from "./components/UploadJdView";
import { pillPathForNextField } from "./lib/panel-projection";
import { applyPaletteToRoot, generatePalette } from "./lib/brand-color";
import { useEffect } from "react";

type View = "picker" | "upload-jd" | "workspace" | "final";

export default function App() {
  const [view, setView] = useState<View>("picker");
  const [draft, setDraft] = useState<DraftState | null>(null);
  const [chatHistory, setChatHistory] = useState<ChatMessageView[]>([]);
  const [streamingId, setStreamingId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [editingField, setEditingField] = useState<string | null>(null);
  const [confirmingFinalize, setConfirmingFinalize] = useState(false);
  const [finalizeBusy, setFinalizeBusy] = useState(false);
  const [finalizeError, setFinalizeError] = useState<string | null>(null);
  const [finalResult, setFinalResult] = useState<{
    positionId: string;
    finalJson: PartialPosition;
  } | null>(null);
  const [creatingDraft, setCreatingDraft] = useState(false);
  const [attemptedFinalize, setAttemptedFinalize] = useState(false);
  // True while Agent 3 is auto-firing to generate the full scorecard
  // (competencies + questions + mapping). Cleared by the next panel-meta.
  const [panelGenerating, setPanelGenerating] = useState(false);
  // Brand color drives every zen-* token via CSS variables. Default is the
  // ZenHire green; the SetupModePicker exposes a color picker to change it.
  const [brandColor, setBrandColor] = useState<string>("#1e977f");
  useEffect(() => {
    applyPaletteToRoot(generatePalette(brandColor));
  }, [brandColor]);

  const handleChooseUpload = useCallback(() => {
    setView("upload-jd");
  }, []);

  const handleUploaded = useCallback(
    (uploadedDraft: DraftState) => {
      setDraft(uploadedDraft);
      setChatHistory(
        uploadedDraft.chatHistory.map((m) => ({
          ...m,
          id: m.id ?? crypto.randomUUID(),
        })),
      );
      setView("workspace");
    },
    [],
  );

  const handleChooseChat = useCallback(async () => {
    setCreatingDraft(true);
    try {
      const d = await createDraft();
      setDraft(d);
      // The server's chatHistory entries don't have client ids — assign them.
      setChatHistory(
        d.chatHistory.map((m) => ({ ...m, id: m.id ?? crypto.randomUUID() })),
      );
      setView("workspace");
    } catch (e) {
      console.error(e);
      alert(`Failed to start: ${(e as Error).message}`);
    } finally {
      setCreatingDraft(false);
    }
  }, []);

  const handleSendMessage = useCallback(
    async (text: string) => {
      if (!draft || busy) return;
      const userMsg: ChatMessageView = {
        id: crypto.randomUUID(),
        role: "user",
        content: text,
        timestamp: new Date().toISOString(),
      };
      const assistantId = crypto.randomUUID();
      const assistantMsg: ChatMessageView = {
        id: assistantId,
        role: "assistant",
        content: "",
        timestamp: new Date().toISOString(),
        streaming: true,
      };
      setChatHistory((prev) => [...prev, userMsg, assistantMsg]);
      setStreamingId(assistantId);
      setBusy(true);

      const updateAssistant = (mut: (m: ChatMessageView) => ChatMessageView) =>
        setChatHistory((prev) => prev.map((m) => (m.id === assistantId ? mut(m) : m)));

      try {
        await streamChat(draft.draftId, text, {
          onDelta: (delta) => {
            updateAssistant((m) => ({ ...m, content: m.content + delta }));
          },
          // chat-meta — chips ready. Render them as soon as this fires; do NOT
          // wait for panel-meta. Also clear streamingId so the typing caret
          // disappears from the bubble.
          onChatMeta: (meta: ChatMeta) => {
            updateAssistant((m) => ({
              ...m,
              quickReplies: meta.quickReplies,
              quickRepliesMode: meta.quickRepliesMode,
              nextField: meta.nextField,
              streaming: false,
            }));
            setStreamingId(null);
          },
          // panel-meta — right-panel fields catch up. Also clears the
          // panelGenerating overlay (set by onPanelGenerating below).
          onPanelMeta: (meta: PanelMeta) => {
            setDraft((prev) =>
              prev
                ? {
                    ...prev,
                    extractedFields: meta.extractedFields,
                    completionPercentage: meta.completionPercentage,
                    isComplete: meta.isComplete,
                  }
                : prev,
            );
            setPanelGenerating(false);
          },
          // Auto-fire Agent 3 generation is starting — show overlay on
          // the questions/competencies sections until the next panel-meta.
          onPanelGenerating: () => {
            setPanelGenerating(true);
          },
          onError: (msg) => {
            updateAssistant((m) => ({
              ...m,
              content: m.content + (m.content ? "\n\n" : "") + `[error: ${msg}]`,
              streaming: false,
            }));
          },
        });
      } catch (e) {
        console.error(e);
        updateAssistant((m) => ({
          ...m,
          content: `[network error: ${(e as Error).message}]`,
          streaming: false,
        }));
      } finally {
        setStreamingId(null);
        setBusy(false);
        setPanelGenerating(false);
      }
    },
    [draft, busy],
  );

  const handleSavePill = useCallback(
    async (field: string, newValue: unknown) => {
      if (!draft) return;
      try {
        const updated = await patchDraft(draft.draftId, field, newValue);
        setDraft(updated);
      } catch (e) {
        alert(`Save failed: ${(e as Error).message}`);
      } finally {
        setEditingField(null);
      }
    },
    [draft],
  );

  // Direct patch without going through the modal — used by inline controls
  // like the per-skill up/down/delete buttons in the right panel.
  const handleInlinePatch = useCallback(
    async (field: string, newValue: unknown) => {
      if (!draft) return;
      try {
        const updated = await patchDraft(draft.draftId, field, newValue);
        setDraft(updated);
      } catch (e) {
        alert(`Save failed: ${(e as Error).message}`);
      }
    },
    [draft],
  );

  const handleConfirmFinalize = useCallback(async () => {
    if (!draft) return;
    setFinalizeBusy(true);
    setFinalizeError(null);
    try {
      const result = await finalizeDraft(draft.draftId);
      setFinalResult(result);
      setConfirmingFinalize(false);
      setView("final");
    } catch (e) {
      setFinalizeError((e as Error).message);
    } finally {
      setFinalizeBusy(false);
    }
  }, [draft]);

  const handleStartOver = useCallback(() => {
    setDraft(null);
    setChatHistory([]);
    setFinalResult(null);
    setFinalizeError(null);
    setView("picker");
  }, []);

  return (
    <div className="bg-zen-bg font-sans text-zen-dark h-screen flex flex-col selection:bg-zen-primary selection:text-white overflow-hidden">
      <main className="flex-1 w-full max-w-[1440px] mx-auto p-6 md:p-8 overflow-x-hidden relative flex flex-col min-h-0">
        {view === "picker" && (
          <SetupModePicker
            onChooseChat={handleChooseChat}
            onChooseUpload={handleChooseUpload}
            busy={creatingDraft}
            brandColor={brandColor}
            onBrandColorChange={setBrandColor}
          />
        )}
        {view === "upload-jd" && (
          <UploadJdView
            onBack={() => setView("picker")}
            onUploaded={handleUploaded}
          />
        )}
        {view === "workspace" && draft && (
          <Workspace
            chatHistory={chatHistory}
            draft={draft}
            streamingId={streamingId}
            busy={busy}
            panelGenerating={panelGenerating}
            attemptedFinalize={attemptedFinalize}
            onSendMessage={handleSendMessage}
            onEditField={setEditingField}
            onPatchField={handleInlinePatch}
            onContinue={() => {
              if (!draft.isComplete) {
                setAttemptedFinalize(true);
                return;
              }
              setFinalizeError(null);
              setConfirmingFinalize(true);
            }}
          />
        )}
        {view === "final" && finalResult && (
          <FinalResultView
            positionId={finalResult.positionId}
            finalJson={finalResult.finalJson}
            onStartOver={handleStartOver}
          />
        )}
      </main>

      {editingField && draft && (
        <PillEditModal
          field={editingField}
          fields={draft.extractedFields}
          onClose={() => setEditingField(null)}
          onSave={(v) => handleSavePill(editingField, v)}
        />
      )}
      {confirmingFinalize && draft && (
        <FinalizeConfirmModal
          draftId={draft.draftId}
          fields={draft.extractedFields}
          busy={finalizeBusy}
          error={finalizeError}
          onSkip={() => setConfirmingFinalize(false)}
          onConfirm={handleConfirmFinalize}
        />
      )}
    </div>
  );
}

function Workspace({
  chatHistory,
  draft,
  streamingId,
  busy,
  panelGenerating,
  attemptedFinalize,
  onSendMessage,
  onEditField,
  onPatchField,
  onContinue,
}: {
  chatHistory: ChatMessageView[];
  draft: DraftState;
  streamingId: string | null;
  busy: boolean;
  panelGenerating: boolean;
  attemptedFinalize: boolean;
  onSendMessage: (text: string) => void;
  onEditField: (path: string) => void;
  onPatchField: (field: string, newValue: unknown) => void;
  onContinue: () => void;
}) {
  // The pill that should pulse: derived from the latest assistant message's
  // nextField (the question the bot most recently asked).
  const activePillPath = (() => {
    for (let i = chatHistory.length - 1; i >= 0; i--) {
      const m = chatHistory[i]!;
      if (m.role === "assistant" && m.nextField) {
        return pillPathForNextField(m.nextField);
      }
    }
    return null;
  })();

  // Both columns stretch to the viewport via flex; their bottoms always align
  // regardless of window height. The left column has the heading above the
  // chat, which shrinks to its content (`flex-shrink-0`); the chat then
  // takes the remaining vertical space with `flex-1 min-h-0`. The right
  // column has only the panel, which uses `h-full`.
  return (
    <div className="w-full flex-1 min-h-0 flex flex-col">
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 lg:gap-12 items-stretch flex-1 min-h-0">
        <div className="lg:col-span-7 max-w-2xl flex flex-col min-h-0">
          <div className="mb-5 flex-shrink-0">
            {draft.extractedFields.scorecardContext ? (
              <div className="inline-flex items-center gap-1.5 mb-2 px-2.5 py-1 rounded-full bg-zen-primary/10 text-zen-primary text-xs font-medium">
                <iconify-icon icon="lucide:building-2" class="text-sm"></iconify-icon>
                Interview at {draft.extractedFields.scorecardContext.name}
                {draft.extractedFields.scorecardContext.industry ? (
                  <span className="text-zen-primary/60">
                    · {draft.extractedFields.scorecardContext.industry}
                  </span>
                ) : null}
              </div>
            ) : null}
            <h1 className="text-2xl md:text-[28px] font-bold tracking-tight mb-1 leading-tight">
              Let&apos;s build your scorecard
            </h1>
            <p className="text-sm text-slate-500 leading-relaxed">
              Define the structure of the interview scorecard you&apos;re building.
            </p>
          </div>
          <ChatSurface
            chatHistory={chatHistory}
            streamingId={streamingId}
            busy={busy}
            generating={panelGenerating}
            onSendMessage={onSendMessage}
            awaitingUser={!busy}
          />
        </div>
        <div className="lg:col-span-5 min-h-0">
          <ExtractionPanel
            fields={draft.extractedFields}
            completionPercentage={draft.completionPercentage}
            isComplete={draft.isComplete}
            onEdit={onEditField}
            onPatchField={onPatchField}
            onContinue={onContinue}
            busy={busy}
            generating={panelGenerating}
            attemptedFinalize={attemptedFinalize}
            activePillPath={activePillPath}
          />
        </div>
      </div>
    </div>
  );
}
