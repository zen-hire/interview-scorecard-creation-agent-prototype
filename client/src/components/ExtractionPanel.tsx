// Right-panel renderer for the interview-scorecard wizard.
//
// Three sections: Basics, Competencies, Questions. The Questions section
// is one flat list — questions carry their group as a small badge on the
// row rather than living in separate sections.

import { Fragment, useState } from "react";
import {
  SECTIONS,
  formatPillValue,
  getByPath,
  isPillFilled,
} from "../lib/panel-projection";
import type {
  CompetencyItem,
  PartialScorecard,
  QuestionGroupKey,
  QuestionItem,
} from "../types";

interface Props {
  fields: PartialScorecard;
  completionPercentage: number;
  isComplete: boolean;
  onEdit: (path: string) => void;
  onPatchField: (field: string, newValue: unknown) => void;
  onContinue: () => void;
  busy: boolean;
  // True while Agent 3's auto-fire generation is running. Renders a
  // dim+spinner overlay on the right panel so the recruiter sees that
  // questions/competencies are being drafted (~5-10s).
  generating?: boolean;
  attemptedFinalize: boolean;
  activePillPath: string | null;
}

export function ExtractionPanel({
  fields,
  completionPercentage,
  isComplete,
  onEdit,
  onPatchField,
  onContinue,
  busy,
  generating,
  attemptedFinalize,
  activePillPath,
}: Props) {
  return (
    <div className="bg-white rounded-2xl border border-zen-border shadow-sm h-full flex flex-col min-h-0 relative">
      {/* Header — title + completion gauge */}
      <div className="px-5 pt-5 pb-3 flex-shrink-0 border-b border-zen-border">
        <div className="flex items-center justify-between mb-2">
          <h2 className="text-base font-bold text-slate-800">Scorecard fields</h2>
          <span
            className={`text-xs font-semibold tabular-nums px-2 py-0.5 rounded-full ${
              isComplete
                ? "bg-emerald-100 text-emerald-700"
                : "bg-slate-100 text-slate-600"
            }`}
          >
            {completionPercentage}%
          </span>
        </div>
        <div className="h-1.5 bg-slate-100 rounded-full overflow-hidden">
          <div
            className={`h-full transition-all duration-500 ${
              isComplete ? "bg-emerald-400" : "bg-zen-primary"
            }`}
            style={{ width: `${completionPercentage}%` }}
          />
        </div>
      </div>

      {/* Sections (scrollable). Question rows are NOT truncated — the
          list grows freely; the scroll container handles overflow. */}
      <div className="flex-1 overflow-y-auto px-5 py-4 space-y-6 scrollbar-hide">
        {SECTIONS.map((section) => (
          <Section
            key={section.title}
            section={section}
            fields={fields}
            attemptedFinalize={attemptedFinalize}
            activePillPath={activePillPath}
            onEdit={onEdit}
            onPatchField={onPatchField}
          />
        ))}
      </div>

      {/* Continue button pinned to the bottom */}
      <div className="px-5 py-4 border-t border-zen-border flex-shrink-0">
        <button
          type="button"
          onClick={onContinue}
          disabled={busy}
          className={`w-full px-5 py-2.5 rounded-xl text-sm font-semibold flex items-center justify-center gap-2 transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${
            isComplete
              ? "bg-zen-primary text-white hover:bg-zen-primary-dark shadow-sm"
              : "bg-slate-200 text-slate-500 cursor-not-allowed"
          }`}
        >
          {isComplete ? (
            <>
              Continue to review
              <iconify-icon icon="lucide:arrow-right" class="text-base"></iconify-icon>
            </>
          ) : (
            "Fill all to continue"
          )}
        </button>
      </div>

      {/* Generation overlay — covers the panel while Agent 3 drafts the
          full scorecard. Cleared by the next panel-meta event. */}
      {generating ? (
        <div className="absolute inset-0 bg-white/70 backdrop-blur-[1px] flex flex-col items-center justify-center rounded-2xl z-10">
          <iconify-icon
            icon="lucide:loader-2"
            class="text-3xl text-zen-primary animate-spin mb-3"
          ></iconify-icon>
          <p className="text-sm font-semibold text-zen-text-dark">Drafting your scorecard…</p>
          <p className="text-xs text-slate-500 mt-1">
            Picking competencies, writing questions, mapping them. ~5–10s.
          </p>
        </div>
      ) : null}
    </div>
  );
}

function Section({
  section,
  fields,
  attemptedFinalize,
  activePillPath,
  onEdit,
  onPatchField,
}: {
  section: (typeof SECTIONS)[number];
  fields: PartialScorecard;
  attemptedFinalize: boolean;
  activePillPath: string | null;
  onEdit: (path: string) => void;
  onPatchField: (field: string, newValue: unknown) => void;
}) {
  // Competencies — render each as a row.
  if (section.pills.length === 1 && section.pills[0]!.path === "competencies") {
    const comps = (fields.competencies ?? []) as CompetencyItem[];
    const isActive = "competencies" === activePillPath;
    return (
      <SectionShell title={section.title} active={isActive}>
        {comps.length === 0 ? (
          <Pill
            label="No competencies yet"
            value=""
            required={section.pills[0]!.required}
            filled={false}
            showAsMissing={attemptedFinalize && section.pills[0]!.required}
            isActive={isActive}
            onClick={() => onEdit("competencies")}
          />
        ) : (
          <div className="space-y-1.5">
            {comps.map((c, i) => (
              <CompetencyRow
                key={`${c.name}-${i}`}
                competency={c}
                onClick={() => onEdit(`competencies.${i}`)}
                onIncrease={() => bumpImportance(comps, i, +1, onPatchField)}
                onDecrease={() => bumpImportance(comps, i, -1, onPatchField)}
              />
            ))}
            <button
              type="button"
              onClick={() => onEdit("competencies")}
              className="text-xs font-medium text-zen-primary hover:underline px-1 pt-1"
            >
              + Add competency
            </button>
          </div>
        )}
      </SectionShell>
    );
  }

  // Questions — single flat list. The question.group lives on each row
  // as a small badge so the info is preserved without separate sections.
  // Supports: per-row delete, inline "+ add" between rows, drag-and-drop
  // reorder (vanilla HTML5 DnD — no extra deps).
  if (section.pills.length === 1 && section.pills[0]!.path === "questions") {
    const allQs = (fields.questions ?? []) as QuestionItem[];
    const isActive = "questions" === activePillPath;
    return (
      <SectionShell title={section.title} active={isActive}>
        {allQs.length === 0 ? (
          <Pill
            label="No questions yet"
            value=""
            required={section.pills[0]!.required}
            filled={false}
            showAsMissing={attemptedFinalize && section.pills[0]!.required}
            isActive={isActive}
            onClick={() => onEdit("questions.default.new")}
          />
        ) : (
          <QuestionsList
            questions={allQs}
            onEdit={onEdit}
            onPatchField={onPatchField}
          />
        )}
      </SectionShell>
    );
  }

  // Basics — generic pill grid.
  return (
    <SectionShell title={section.title}>
      <div
        className={
          section.pills.length >= 2 ? "grid grid-cols-2 gap-2" : "space-y-2"
        }
      >
        {section.pills.map((pill) => {
          const value = getByPath(fields, pill.path);
          const filled = isPillFilled(pill.path, value);
          return (
            <Pill
              key={pill.path}
              label={pill.label}
              value={filled ? formatPillValue(pill.path, value) : ""}
              required={pill.required}
              filled={filled}
              showAsMissing={attemptedFinalize && pill.required && !filled}
              isActive={pill.path === activePillPath}
              onClick={() => onEdit(pill.path)}
            />
          );
        })}
      </div>
    </SectionShell>
  );
}

function bumpImportance(
  comps: CompetencyItem[],
  idx: number,
  delta: number,
  onPatchField: (field: string, newValue: unknown) => void,
) {
  const next = comps.map((c, i) =>
    i === idx
      ? { ...c, importance: Math.max(1, Math.min(5, c.importance + delta)) }
      : c,
  );
  onPatchField("competencies", next);
}

function SectionShell({
  title,
  active,
  children,
}: {
  title: string;
  active?: boolean;
  children: React.ReactNode;
}) {
  return (
    <section
      className={
        active
          ? "rounded-xl ring-2 ring-zen-primary/40 animate-pill-pulse p-2 -m-2"
          : ""
      }
    >
      <h3 className="text-xs font-bold uppercase tracking-wider text-slate-700 mb-2.5">
        {title}
      </h3>
      {children}
    </section>
  );
}

function CompetencyRow({
  competency,
  onClick,
  onIncrease,
  onDecrease,
}: {
  competency: CompetencyItem;
  onClick: () => void;
  onIncrease: () => void;
  onDecrease: () => void;
}) {
  const atMin = competency.importance <= 1;
  const atMax = competency.importance >= 5;
  return (
    <div className="group flex items-center gap-2 border border-zen-primary/30 bg-zen-accent rounded-lg px-2.5 py-1.5 text-[13px]">
      <iconify-icon icon="lucide:check" class="text-xs text-zen-primary flex-shrink-0"></iconify-icon>
      <button
        type="button"
        onClick={onClick}
        className="flex-1 text-left font-medium truncate min-w-0 text-zen-text-dark hover:underline"
        title={competency.description ?? competency.name}
      >
        {competency.name}
        <span className="ml-2 text-[10px] uppercase tracking-wide font-semibold text-zen-primary/70 px-1.5 py-0.5 rounded bg-white/60">
          {competency.category}
        </span>
      </button>
      <div className="flex items-center gap-0 flex-shrink-0">
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onDecrease();
          }}
          disabled={atMin}
          title="Lower importance"
          className="w-4 h-5 flex items-center justify-center rounded hover:bg-emerald-100 disabled:opacity-30 disabled:cursor-not-allowed text-zen-primary"
        >
          <iconify-icon icon="lucide:chevron-down" class="text-sm"></iconify-icon>
        </button>
        <span
          className="w-3 text-center text-xs font-semibold tabular-nums"
          title="Importance (1 = nice-to-have, 5 = must-have)"
        >
          {competency.importance}
        </span>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onIncrease();
          }}
          disabled={atMax}
          title="Raise importance"
          className="w-4 h-5 flex items-center justify-center rounded hover:bg-emerald-100 disabled:opacity-30 disabled:cursor-not-allowed text-zen-primary"
        >
          <iconify-icon icon="lucide:chevron-up" class="text-sm"></iconify-icon>
        </button>
      </div>
    </div>
  );
}

function QuestionsList({
  questions,
  onEdit,
  onPatchField,
}: {
  questions: QuestionItem[];
  onEdit: (path: string) => void;
  onPatchField: (field: string, newValue: unknown) => void;
}) {
  // HTML5 drag-and-drop bookkeeping. dragIdx = the row being dragged;
  // overIdx = the row being hovered over (used to render the drop
  // indicator line). After drop, splice the array and patch the field.
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const [overIdx, setOverIdx] = useState<number | null>(null);

  const move = (from: number, to: number) => {
    if (from === to || from < 0 || to < 0 || from >= questions.length) return;
    const next = questions.slice();
    const [item] = next.splice(from, 1);
    // After splice, indices shift — adjust `to` if we're moving down.
    const insertAt = from < to ? to - 1 : to;
    next.splice(insertAt, 0, item!);
    onPatchField("questions", next);
  };

  const removeAt = (idx: number) => {
    const next = questions.filter((_, i) => i !== idx);
    onPatchField("questions", next);
  };

  return (
    <div className="space-y-1">
      {questions.map((q, idx) => (
        <Fragment key={`q-${idx}`}>
          {/* Insert-here slot ABOVE this question (appears on hover). */}
          <InsertSlot
            position={idx}
            highlighted={dragIdx !== null && overIdx === idx && dragIdx !== idx && dragIdx !== idx - 1}
            onClick={() => onEdit(`questions.${idx}.insert`)}
            onDragOver={(e) => {
              e.preventDefault();
              setOverIdx(idx);
            }}
            onDrop={() => {
              if (dragIdx !== null) move(dragIdx, idx);
              setDragIdx(null);
              setOverIdx(null);
            }}
          />
          <QuestionRow
            question={q}
            number={idx + 1}
            isDragging={dragIdx === idx}
            onClick={() => onEdit(`questions.${idx}`)}
            onDelete={() => removeAt(idx)}
            onDragStart={() => setDragIdx(idx)}
            onDragEnd={() => {
              setDragIdx(null);
              setOverIdx(null);
            }}
            onDragOver={(e) => {
              e.preventDefault();
              // Determine if we're in the top or bottom half of the row
              // to decide whether the drop lands above or below.
              const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
              const above = e.clientY < rect.top + rect.height / 2;
              setOverIdx(above ? idx : idx + 1);
            }}
            onDrop={() => {
              if (dragIdx !== null && overIdx !== null) move(dragIdx, overIdx);
              setDragIdx(null);
              setOverIdx(null);
            }}
          />
        </Fragment>
      ))}
      {/* Insert-here slot AFTER the final question (always visible — the
          "+ Add question" button essentially). */}
      <InsertSlot
        position={questions.length}
        highlighted={
          dragIdx !== null && overIdx === questions.length && dragIdx !== questions.length - 1
        }
        onClick={() => onEdit("questions.default.new")}
        onDragOver={(e) => {
          e.preventDefault();
          setOverIdx(questions.length);
        }}
        onDrop={() => {
          if (dragIdx !== null) move(dragIdx, questions.length);
          setDragIdx(null);
          setOverIdx(null);
        }}
        labelOverride="+ Add question"
        alwaysVisible
      />
    </div>
  );
}

// Thin clickable separator between question rows. Doubles as a drop
// target. `highlighted` shows a colored line during drag-over;
// `alwaysVisible` makes the last "+ Add question" trailer permanently
// visible (others appear on hover for a clean grid).
function InsertSlot({
  position,
  highlighted,
  onClick,
  onDragOver,
  onDrop,
  labelOverride,
  alwaysVisible,
}: {
  position: number;
  highlighted: boolean;
  onClick: () => void;
  onDragOver: (e: React.DragEvent) => void;
  onDrop: () => void;
  labelOverride?: string;
  alwaysVisible?: boolean;
}) {
  return (
    <div
      onDragOver={onDragOver}
      onDrop={onDrop}
      className={`group relative ${alwaysVisible ? "h-7" : "h-2"} -my-1 flex items-center justify-center`}
    >
      <div
        className={`absolute inset-x-0 h-[2px] rounded-full transition-colors ${
          highlighted ? "bg-zen-primary" : "bg-transparent"
        }`}
      />
      <button
        type="button"
        onClick={onClick}
        title={`Insert question at position ${position + 1}`}
        className={`relative z-10 text-[11px] font-medium text-zen-primary bg-white px-2 py-0.5 rounded-full border border-zen-primary/30 ${
          alwaysVisible
            ? "opacity-100"
            : "opacity-0 group-hover:opacity-100 transition-opacity"
        } ${highlighted ? "opacity-100" : ""} hover:bg-zen-primary hover:text-white`}
      >
        {labelOverride ?? "+ insert"}
      </button>
    </div>
  );
}

function QuestionRow({
  question,
  number,
  isDragging,
  onClick,
  onDelete,
  onDragStart,
  onDragEnd,
  onDragOver,
  onDrop,
}: {
  question: QuestionItem;
  number: number;
  isDragging: boolean;
  onClick: () => void;
  onDelete: () => void;
  onDragStart: () => void;
  onDragEnd: () => void;
  onDragOver: (e: React.DragEvent) => void;
  onDrop: () => void;
}) {
  const time = `${Math.round(question.timeLimit)}s`;
  const groupLabel = labelForGroup(question.group);
  return (
    <div
      draggable
      onDragStart={(e) => {
        // Hint to the browser that this is a move; required for some browsers.
        e.dataTransfer.effectAllowed = "move";
        // Some browsers need a non-empty payload to start the drag.
        e.dataTransfer.setData("text/plain", String(number));
        onDragStart();
      }}
      onDragEnd={onDragEnd}
      onDragOver={onDragOver}
      onDrop={(e) => {
        e.preventDefault();
        onDrop();
      }}
      className={`group/q relative w-full text-left border bg-white rounded-lg px-3 py-2.5 hover:border-zen-primary/40 transition-colors cursor-grab active:cursor-grabbing ${
        isDragging ? "opacity-40 border-zen-primary border-dashed" : "border-zen-border"
      }`}
    >
      {/* Top row: number + drag handle + group + category + time + delete */}
      <div className="flex items-center flex-wrap gap-1.5 mb-2">
        <span className="text-[11px] font-bold tabular-nums text-slate-700 px-1.5 py-0.5 rounded bg-slate-100">
          Q{number}
        </span>
        <iconify-icon
          icon="lucide:grip-vertical"
          class="text-slate-300 text-base mr-0.5"
        ></iconify-icon>
        <span className="text-[10px] uppercase tracking-wider font-bold text-zen-primary px-1.5 py-0.5 rounded bg-zen-primary/10">
          {groupLabel}
        </span>
        <span className="text-[10px] uppercase tracking-wider font-bold text-slate-700 px-1.5 py-0.5 rounded bg-slate-100">
          #{question.category}
        </span>
        <span className="ml-auto text-[11px] text-slate-500 tabular-nums font-medium">
          {time}
        </span>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onDelete();
          }}
          title="Delete question"
          className="w-5 h-5 flex items-center justify-center rounded text-slate-300 hover:text-rose-600 hover:bg-rose-50 opacity-0 group-hover/q:opacity-100 transition-opacity"
        >
          <iconify-icon icon="lucide:trash-2" class="text-xs"></iconify-icon>
        </button>
      </div>
      {/* Full question text — no truncation. */}
      <button
        type="button"
        onClick={onClick}
        className="text-left w-full block"
      >
        <div className="text-[13px] text-zen-text-dark leading-relaxed whitespace-pre-wrap">
          {question.text}
        </div>
      </button>
      {/* Competency tags — slightly larger font per request (text-[11px]) */}
      {question.competenciesMeasured.length > 0 ? (
        <div className="flex flex-wrap gap-1 mt-2.5">
          {question.competenciesMeasured.map((c) => (
            <span
              key={c}
              className="inline-block text-[11px] px-2 py-0.5 rounded bg-zen-accent text-zen-text-dark border border-zen-primary/20 font-medium"
            >
              {c}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function labelForGroup(g: QuestionGroupKey): string {
  if (g === "demo") return "demo";
  if (g === "default") return "main";
  if (g === "speechProcessing") return "personality";
  return g;
}

function Pill({
  label,
  value,
  required,
  filled,
  showAsMissing,
  isActive,
  onClick,
}: {
  label: string;
  value: string;
  required: boolean;
  filled: boolean;
  showAsMissing: boolean;
  isActive: boolean;
  onClick: () => void;
}) {
  let stateClass = "";
  if (filled) stateClass = "bg-zen-accent border-zen-primary/30 text-zen-text-dark";
  else if (showAsMissing) stateClass = "bg-red-50 border-red-200 text-red-700";
  else stateClass = "bg-slate-50 border-zen-border text-slate-500";
  const ringClass = isActive ? "ring-2 ring-zen-primary/40 animate-pill-pulse" : "";
  return (
    <button
      type="button"
      onClick={onClick}
      className={`text-left rounded-lg border px-3 py-2 text-xs transition-all min-w-0 ${stateClass} ${ringClass}`}
    >
      <div className="text-[10px] uppercase tracking-wider font-semibold opacity-70 mb-0.5">
        {label}
        {required ? <span className="ml-0.5 text-rose-500">*</span> : null}
      </div>
      <div className="text-[12.5px] font-medium truncate">{filled ? value : "—"}</div>
    </button>
  );
}
