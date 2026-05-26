// Upload / paste a JD; server parses + extracts fields and returns a seeded
// draft. On success the parent transitions to the workspace and the chat
// agent fills any remaining gaps via the existing state-recap loop.

import { useRef, useState } from "react";
import type { DraftState } from "../types";

interface Props {
  onBack: () => void;
  onUploaded: (
    draft: DraftState,
    meta: {
      parser: string;
      completionPercentage: number;
      gapsToFill: string[];
      jdTextLength: number;
    },
  ) => void;
}

type Tab = "paste" | "file";

export function UploadJdView({ onBack, onUploaded }: Props) {
  const [tab, setTab] = useState<Tab>("paste");
  const [text, setText] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const submit = async () => {
    setError(null);
    setBusy(true);
    try {
      let res: Response;
      if (tab === "file") {
        if (!file) throw new Error("Pick a PDF, DOCX, or TXT file first.");
        const form = new FormData();
        form.append("jdFile", file);
        res = await fetch("/api/extract-jd", { method: "POST", body: form });
      } else {
        if (text.trim().length < 100) {
          throw new Error("Paste a longer JD (at least 100 characters) for the extractor to work with.");
        }
        res = await fetch("/api/extract-jd", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jdText: text }),
        });
      }
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? `Request failed: ${res.status}`);
      const { meta, ...draft } = data;
      onUploaded(draft as DraftState, meta);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex-1 flex flex-col items-center justify-start pt-8 pb-20 animate-fade-in w-full max-w-3xl mx-auto">
      <button
        onClick={onBack}
        disabled={busy}
        className="self-start mb-6 inline-flex items-center gap-1.5 text-sm font-medium text-slate-500 hover:text-zen-primary transition-colors disabled:opacity-50"
      >
        <iconify-icon icon="lucide:arrow-left" class="text-base"></iconify-icon>
        Back
      </button>

      <div className="text-center mb-8">
        <h1 className="text-3xl md:text-4xl font-bold tracking-tight text-slate-800 mb-3 leading-tight">
          Upload your job description
        </h1>
        <p className="text-base text-slate-500">
          We'll extract the structured fields and the assistant will only ask about what's missing.
        </p>
      </div>

      <div className="w-full bg-white border border-zen-border rounded-2xl shadow-sm p-6">
        <div className="inline-flex gap-1 p-1 bg-slate-100 rounded-xl mb-5">
          <TabBtn active={tab === "paste"} onClick={() => setTab("paste")} icon="lucide:clipboard">
            Paste text
          </TabBtn>
          <TabBtn active={tab === "file"} onClick={() => setTab("file")} icon="lucide:upload-cloud">
            Upload file
          </TabBtn>
        </div>

        {tab === "paste" ? (
          <div>
            <textarea
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder="Paste the full job description here…"
              rows={12}
              disabled={busy}
              className="w-full px-4 py-3 rounded-xl border border-zen-border focus:border-zen-primary focus:ring-2 focus:ring-zen-primary/15 outline-none text-sm font-mono text-slate-800 scrollbar-hide disabled:bg-slate-50"
            />
            <p className="text-xs text-slate-400 mt-2">
              {text.length} chars · paste at least 100 chars for the extractor to pick up enough signal.
            </p>
          </div>
        ) : (
          <FileDropzone
            file={file}
            onFile={setFile}
            disabled={busy}
            inputRef={fileInputRef}
          />
        )}

        {error ? (
          <div className="mt-4 p-3 rounded-lg bg-red-50 border border-red-200 text-red-700 text-sm">
            {error}
          </div>
        ) : null}

        <div className="mt-5 flex justify-end gap-2">
          <button
            onClick={submit}
            disabled={busy || (tab === "paste" ? text.trim().length === 0 : !file)}
            className="px-5 py-2.5 rounded-xl bg-zen-primary text-white text-sm font-semibold flex items-center gap-2 hover:bg-zen-primary-dark transition-colors shadow-sm disabled:opacity-40 disabled:cursor-not-allowed"
          >
            {busy ? (
              <>
                <iconify-icon icon="lucide:loader-2" class="animate-spin"></iconify-icon>
                Extracting fields…
              </>
            ) : (
              <>
                Extract and start
                <iconify-icon icon="lucide:arrow-right"></iconify-icon>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}

function TabBtn({
  active,
  onClick,
  icon,
  children,
}: {
  active: boolean;
  onClick: () => void;
  icon: string;
  children: React.ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      className={`flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-colors ${
        active ? "bg-white text-zen-text-dark shadow-sm" : "text-slate-500 hover:text-slate-700"
      }`}
    >
      <iconify-icon icon={icon} class="text-sm"></iconify-icon>
      {children}
    </button>
  );
}

function FileDropzone({
  file,
  onFile,
  disabled,
  inputRef,
}: {
  file: File | null;
  onFile: (f: File | null) => void;
  disabled: boolean;
  inputRef: React.MutableRefObject<HTMLInputElement | null>;
}) {
  const [dragOver, setDragOver] = useState(false);
  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    if (disabled) return;
    const f = e.dataTransfer.files?.[0];
    if (f) onFile(f);
  };
  return (
    <div
      onDragOver={(e) => {
        e.preventDefault();
        if (!disabled) setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={handleDrop}
      className={`border-2 border-dashed rounded-2xl p-8 text-center transition-colors ${
        dragOver
          ? "border-zen-primary bg-zen-accent"
          : "border-slate-300 bg-slate-50 hover:border-zen-primary/50"
      } ${disabled ? "opacity-60" : ""}`}
    >
      <input
        ref={inputRef}
        type="file"
        accept=".pdf,.docx,.txt,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/plain"
        disabled={disabled}
        onChange={(e) => onFile(e.target.files?.[0] ?? null)}
        className="hidden"
      />
      {file ? (
        <div className="flex flex-col items-center gap-2">
          <iconify-icon icon="lucide:file-text" class="text-3xl text-zen-primary"></iconify-icon>
          <div className="text-sm font-medium text-slate-800">{file.name}</div>
          <div className="text-xs text-slate-400">{(file.size / 1024).toFixed(1)} KB</div>
          <button
            type="button"
            disabled={disabled}
            onClick={() => onFile(null)}
            className="text-xs text-zen-primary hover:underline mt-1"
          >
            Choose a different file
          </button>
        </div>
      ) : (
        <div className="flex flex-col items-center gap-3">
          <iconify-icon icon="lucide:upload-cloud" class="text-4xl text-slate-400"></iconify-icon>
          <p className="text-sm text-slate-600">Drag and drop a JD, or</p>
          <button
            type="button"
            disabled={disabled}
            onClick={() => inputRef.current?.click()}
            className="px-4 py-2 rounded-xl bg-zen-primary text-white text-sm font-medium hover:bg-zen-primary-dark transition-colors"
          >
            Browse files
          </button>
          <p className="text-xs text-slate-400 mt-2">PDF, DOCX, or TXT · up to 10 MB</p>
        </div>
      )}
    </div>
  );
}
