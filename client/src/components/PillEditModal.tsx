// Pill / row click opens an inline edit modal. Per-field variants for
// the scorecard wizard: text fields, interview-type select, duration
// number, and richer editors for competencies and individual questions.

import { useState } from "react";
import type {
  CompetencyCategory,
  CompetencyItem,
  InterviewType,
  PartialScorecard,
  QuestionCategory,
  QuestionGroupKey,
  QuestionItem,
  QuestionRubric,
} from "../types";

interface Props {
  field: string;
  fields: PartialScorecard;
  onClose: () => void;
  onSave: (field: string, newValue: unknown) => void;
}

// Human-readable label for each field path the modal can edit.
const LABELS: Record<string, string> = {
  name: "Scorecard name",
  role: "Role",
  interviewType: "Interview type",
  totalTimeLimit: "Total time (minutes)",
  competencies: "Competencies",
};

export function PillEditModal({ field, fields, onClose, onSave }: Props) {
  return (
    <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4 animate-fade-in">
      <div className="bg-white rounded-2xl shadow-xl w-full max-w-2xl p-6 max-h-[90vh] overflow-y-auto">
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-lg font-bold text-slate-800">
            {humanLabel(field)}
          </h2>
          <button
            onClick={onClose}
            className="w-8 h-8 rounded-full hover:bg-slate-100 flex items-center justify-center text-slate-500"
            type="button"
            aria-label="Close"
          >
            <iconify-icon icon="lucide:x"></iconify-icon>
          </button>
        </div>
        <Editor field={field} fields={fields} onSave={onSave} onCancel={onClose} />
      </div>
    </div>
  );
}

function humanLabel(field: string): string {
  if (LABELS[field]) return `Edit · ${LABELS[field]}`;
  if (field === "competencies") return "Edit · Competencies";
  if (field.startsWith("competencies.")) return "Edit · Competency";
  if (field.startsWith("questions.")) {
    if (field.endsWith(".new")) return "Add question";
    return "Edit · Question";
  }
  return `Edit · ${field}`;
}

function Editor({
  field,
  fields,
  onSave,
  onCancel,
}: {
  field: string;
  fields: PartialScorecard;
  onSave: (field: string, newValue: unknown) => void;
  onCancel: () => void;
}) {
  switch (field) {
    case "name":
    case "role":
      return (
        <StringEditor
          current={(fields as Record<string, unknown>)[field] as string | undefined}
          onSave={(v) => onSave(field, v)}
          onCancel={onCancel}
        />
      );
    case "interviewType":
      return (
        <InterviewTypeEditor
          current={fields.interviewType}
          onSave={(v) => onSave("interviewType", v)}
          onCancel={onCancel}
        />
      );
    case "totalTimeLimit":
      return (
        <DurationEditor
          currentSeconds={fields.totalTimeLimit}
          onSave={(v) => onSave("totalTimeLimit", v)}
          onCancel={onCancel}
        />
      );
    case "competencies":
      return (
        <CompetencyListEditor
          current={fields.competencies ?? []}
          onSave={(v) => onSave("competencies", v)}
          onCancel={onCancel}
        />
      );
    default:
      // competencies.<index> — single competency edit
      if (field.startsWith("competencies.")) {
        const idx = Number(field.split(".")[1]);
        const all = fields.competencies ?? [];
        const target = all[idx];
        if (!target) return <CompetencyListEditor current={all} onSave={(v) => onSave("competencies", v)} onCancel={onCancel} />;
        return (
          <CompetencySingleEditor
            current={target}
            onSave={(updated) => {
              const next = all.map((c, i) => (i === idx ? updated : c));
              onSave("competencies", next);
            }}
            onCancel={onCancel}
          />
        );
      }
      // Question field paths:
      //   questions.<idx>           — edit question at idx
      //   questions.<group>.new     — append a new question with default group
      //   questions.<idx>.insert    — insert a new question AT position idx
      if (field.startsWith("questions.")) {
        const tail = field.slice("questions.".length);
        const all = fields.questions ?? [];
        if (tail.endsWith(".new")) {
          const group = tail.slice(0, -".new".length) as QuestionGroupKey;
          return (
            <QuestionSingleEditor
              current={blankQuestion(group)}
              competencyOptions={(fields.competencies ?? []).map((c) => c.name)}
              onSave={(q) => onSave("questions", [...all, q])}
              onCancel={onCancel}
            />
          );
        }
        if (tail.endsWith(".insert")) {
          const insertIdx = Number(tail.slice(0, -".insert".length));
          // Default new inserted question to the group of the neighbour at
          // (or just before) the insert position, so the new question slots
          // in naturally with its neighbours.
          const neighbour = all[insertIdx] ?? all[insertIdx - 1];
          const group: QuestionGroupKey = neighbour?.group ?? "default";
          return (
            <QuestionSingleEditor
              current={blankQuestion(group)}
              competencyOptions={(fields.competencies ?? []).map((c) => c.name)}
              onSave={(q) => {
                const next = all.slice();
                next.splice(insertIdx, 0, q);
                onSave("questions", next);
              }}
              onCancel={onCancel}
            />
          );
        }
        const idx = Number(tail);
        const target = all[idx];
        if (!target) return null;
        return (
          <QuestionSingleEditor
            current={target}
            competencyOptions={(fields.competencies ?? []).map((c) => c.name)}
            onSave={(updated) => {
              const next = all.map((q, i) => (i === idx ? updated : q));
              onSave("questions", next);
            }}
            onDelete={() => {
              const next = all.filter((_, i) => i !== idx);
              onSave("questions", next);
            }}
            onCancel={onCancel}
          />
        );
      }
      return (
        <StringEditor
          current={(fields as Record<string, unknown>)[field] as string | undefined}
          onSave={(v) => onSave(field, v)}
          onCancel={onCancel}
        />
      );
  }
}

function blankQuestion(group: QuestionGroupKey): QuestionItem {
  return {
    text: "",
    category: group === "demo" ? "general" : group === "default" ? "scenario" : "behavioral",
    timeLimit: group === "default" ? 120 : 60,
    preparationTime: group === "default" ? 90 : 10,
    importance: 3,
    group,
    isSpeechProcessing: group === "speechProcessing",
    competenciesMeasured: [],
    rubrics: [],
  };
}

// ---------- editor sub-components ----------

function Footer({
  onSave,
  onCancel,
  onDelete,
  saveLabel = "Save",
  disabled,
}: {
  onSave: () => void;
  onCancel: () => void;
  onDelete?: () => void;
  saveLabel?: string;
  disabled?: boolean;
}) {
  return (
    <div className="mt-6 flex items-center gap-2">
      {onDelete ? (
        <button
          type="button"
          onClick={onDelete}
          className="px-3 py-2 rounded-lg text-rose-600 hover:bg-rose-50 text-sm font-medium"
        >
          Delete
        </button>
      ) : null}
      <div className="ml-auto flex gap-2">
        <button
          type="button"
          onClick={onCancel}
          className="px-4 py-2 rounded-lg text-slate-600 hover:bg-slate-100 text-sm font-medium"
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={onSave}
          disabled={disabled}
          className="px-5 py-2 rounded-lg bg-zen-primary text-white hover:bg-zen-primary-dark text-sm font-semibold disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {saveLabel}
        </button>
      </div>
    </div>
  );
}

function StringEditor({
  current,
  onSave,
  onCancel,
}: {
  current?: string;
  onSave: (v: string) => void;
  onCancel: () => void;
}) {
  const [v, setV] = useState(current ?? "");
  return (
    <>
      <input
        autoFocus
        value={v}
        onChange={(e) => setV(e.target.value)}
        className="w-full px-3 py-2 rounded-lg border border-zen-border focus:border-zen-primary outline-none text-sm"
      />
      <Footer onSave={() => onSave(v.trim())} onCancel={onCancel} disabled={v.trim().length === 0} />
    </>
  );
}

function InterviewTypeEditor({
  current,
  onSave,
  onCancel,
}: {
  current?: InterviewType;
  onSave: (v: InterviewType) => void;
  onCancel: () => void;
}) {
  const [v, setV] = useState<InterviewType>(current ?? "1-way-audio");
  const options: { id: InterviewType; label: string; hint: string }[] = [
    { id: "1-way-audio", label: "1-way audio", hint: "Async, voice-only" },
    { id: "1-way-video", label: "1-way video", hint: "Async, with video" },
    { id: "2-way-live", label: "2-way live", hint: "Live conversation with interviewer" },
  ];
  return (
    <>
      <div className="space-y-2">
        {options.map((opt) => (
          <button
            key={opt.id}
            type="button"
            onClick={() => setV(opt.id)}
            className={`w-full text-left px-3 py-2 rounded-lg border transition-colors ${
              v === opt.id
                ? "border-zen-primary bg-zen-accent text-zen-text-dark"
                : "border-zen-border hover:border-zen-primary/40"
            }`}
          >
            <div className="text-sm font-semibold">{opt.label}</div>
            <div className="text-xs text-slate-500">{opt.hint}</div>
          </button>
        ))}
      </div>
      <Footer onSave={() => onSave(v)} onCancel={onCancel} />
    </>
  );
}

function DurationEditor({
  currentSeconds,
  onSave,
  onCancel,
}: {
  currentSeconds?: number;
  onSave: (seconds: number) => void;
  onCancel: () => void;
}) {
  const [minutes, setMinutes] = useState(
    currentSeconds != null ? Math.round(currentSeconds / 60) : 10,
  );
  const presets = [5, 10, 15, 30, 60];
  return (
    <>
      <div className="flex flex-wrap gap-2 mb-3">
        {presets.map((m) => (
          <button
            key={m}
            type="button"
            onClick={() => setMinutes(m)}
            className={`px-3 py-1.5 rounded-full text-sm font-medium border ${
              minutes === m
                ? "bg-zen-primary text-white border-zen-primary"
                : "bg-white text-zen-primary border-zen-primary hover:bg-zen-primary/10"
            }`}
          >
            {m} min
          </button>
        ))}
      </div>
      <div className="flex items-center gap-2">
        <input
          type="number"
          min={1}
          max={180}
          value={minutes}
          onChange={(e) => setMinutes(Math.max(1, Math.min(180, Number(e.target.value))))}
          className="w-24 px-3 py-2 rounded-lg border border-zen-border focus:border-zen-primary outline-none text-sm text-center"
        />
        <span className="text-sm text-slate-500">minutes</span>
      </div>
      <Footer onSave={() => onSave(minutes * 60)} onCancel={onCancel} />
    </>
  );
}

function CompetencyListEditor({
  current,
  onSave,
  onCancel,
}: {
  current: CompetencyItem[];
  onSave: (v: CompetencyItem[]) => void;
  onCancel: () => void;
}) {
  const [list, setList] = useState<CompetencyItem[]>(
    current.length > 0
      ? current
      : [
          {
            name: "",
            category: "Job Related Skills - Soft",
            importance: 3,
            willBeScoredByAi: true,
          },
        ],
  );
  const update = (i: number, patch: Partial<CompetencyItem>) =>
    setList((prev) => prev.map((c, j) => (j === i ? { ...c, ...patch } : c)));
  const remove = (i: number) => setList((prev) => prev.filter((_, j) => j !== i));
  const add = () =>
    setList((prev) => [
      ...prev,
      { name: "", category: "Job Related Skills - Soft", importance: 3, willBeScoredByAi: true },
    ]);
  return (
    <>
      <div className="space-y-2 max-h-[50vh] overflow-y-auto pr-1">
        {list.map((row, i) => (
          <div key={i} className="flex items-center gap-2">
            <input
              value={row.name}
              onChange={(e) => update(i, { name: e.target.value })}
              placeholder="Competency name (e.g. Customer Focus)"
              className="flex-1 px-3 py-2 rounded-lg border border-zen-border focus:border-zen-primary outline-none text-sm"
            />
            <select
              value={row.category}
              onChange={(e) => update(i, { category: e.target.value as CompetencyCategory })}
              className="px-2 py-2 rounded-lg border border-zen-border focus:border-zen-primary outline-none text-sm"
            >
              <option value="Job Related Skills - Soft">Job Related Skills - Soft</option>
              <option value="Job Related Skills - Hard">Job Related Skills - Hard</option>
              <option value="Personality Traits & Culture Fit">Personality Traits & Culture Fit</option>
              <option value="Cognitive abilities">Cognitive abilities</option>
              <option value="Language skills">Language skills</option>
            </select>
            <input
              type="number"
              min={1}
              max={5}
              value={row.importance}
              onChange={(e) =>
                update(i, {
                  importance: Math.max(1, Math.min(5, Number(e.target.value))),
                })
              }
              className="w-14 px-2 py-2 rounded-lg border border-zen-border outline-none text-sm text-center"
              title="Importance 1-5"
            />
            <button
              onClick={() => remove(i)}
              type="button"
              className="w-8 h-8 rounded-lg text-slate-400 hover:bg-slate-100 flex items-center justify-center"
            >
              <iconify-icon icon="lucide:x"></iconify-icon>
            </button>
          </div>
        ))}
      </div>
      <button
        type="button"
        onClick={add}
        className="mt-3 text-sm text-zen-primary font-medium hover:underline"
      >
        + Add competency
      </button>
      <Footer onSave={() => onSave(list.filter((r) => r.name.trim().length > 0))} onCancel={onCancel} />
    </>
  );
}

function CompetencySingleEditor({
  current,
  onSave,
  onCancel,
}: {
  current: CompetencyItem;
  onSave: (v: CompetencyItem) => void;
  onCancel: () => void;
}) {
  const [state, setState] = useState<CompetencyItem>(current);
  return (
    <>
      <div className="space-y-3">
        <div>
          <label className="text-xs font-semibold text-slate-600 block mb-1">Name</label>
          <input
            value={state.name}
            onChange={(e) => setState({ ...state, name: e.target.value })}
            className="w-full px-3 py-2 rounded-lg border border-zen-border focus:border-zen-primary outline-none text-sm"
          />
        </div>
        <div>
          <label className="text-xs font-semibold text-slate-600 block mb-1">Description</label>
          <textarea
            rows={3}
            value={state.description ?? ""}
            onChange={(e) => setState({ ...state, description: e.target.value })}
            className="w-full px-3 py-2 rounded-lg border border-zen-border focus:border-zen-primary outline-none text-sm"
          />
        </div>
        <div className="flex gap-3">
          <div className="flex-1">
            <label className="text-xs font-semibold text-slate-600 block mb-1">Category</label>
            <select
              value={state.category}
              onChange={(e) =>
                setState({ ...state, category: e.target.value as CompetencyCategory })
              }
              className="w-full px-3 py-2 rounded-lg border border-zen-border outline-none text-sm"
            >
              <option value="Job Related Skills - Soft">Job Related Skills - Soft</option>
              <option value="Job Related Skills - Hard">Job Related Skills - Hard</option>
              <option value="Personality Traits & Culture Fit">Personality Traits & Culture Fit</option>
              <option value="Cognitive abilities">Cognitive abilities</option>
              <option value="Language skills">Language skills</option>
            </select>
          </div>
          <div className="w-28">
            <label className="text-xs font-semibold text-slate-600 block mb-1">Importance</label>
            <input
              type="number"
              min={1}
              max={5}
              value={state.importance}
              onChange={(e) =>
                setState({
                  ...state,
                  importance: Math.max(1, Math.min(5, Number(e.target.value))),
                })
              }
              className="w-full px-3 py-2 rounded-lg border border-zen-border outline-none text-sm text-center"
            />
          </div>
        </div>
      </div>
      <Footer
        onSave={() => onSave(state)}
        onCancel={onCancel}
        disabled={state.name.trim().length === 0}
      />
    </>
  );
}

function QuestionSingleEditor({
  current,
  competencyOptions,
  onSave,
  onCancel,
  onDelete,
}: {
  current: QuestionItem;
  competencyOptions: string[];
  onSave: (v: QuestionItem) => void;
  onCancel: () => void;
  onDelete?: () => void;
}) {
  const [state, setState] = useState<QuestionItem>(current);
  const toggleCompetency = (name: string) => {
    const has = state.competenciesMeasured.includes(name);
    const nextCompetencies = has
      ? state.competenciesMeasured.filter((c) => c !== name)
      : [...state.competenciesMeasured, name];
    const nextRubrics: QuestionRubric[] = nextCompetencies.map((c) => {
      const existing = (state.rubrics ?? []).find((r) => r.competencyName === c);
      return existing ?? { competencyName: c, context: null };
    });
    setState({ ...state, competenciesMeasured: nextCompetencies, rubrics: nextRubrics });
  };
  const setRubric = (name: string, context: string) => {
    const next = (state.rubrics ?? []).map((r) =>
      r.competencyName === name ? { ...r, context: context.length === 0 ? null : context } : r,
    );
    if (!next.some((r) => r.competencyName === name)) {
      next.push({ competencyName: name, context: context.length === 0 ? null : context });
    }
    setState({ ...state, rubrics: next });
  };
  return (
    <>
      <div className="space-y-3">
        <div>
          <label className="text-xs font-semibold text-slate-600 block mb-1">Question text</label>
          <textarea
            rows={6}
            value={state.text}
            onChange={(e) => setState({ ...state, text: e.target.value })}
            placeholder="Plain text. Use blank lines for paragraph breaks."
            className="w-full px-3 py-2 rounded-lg border border-zen-border focus:border-zen-primary outline-none text-sm leading-relaxed"
          />
        </div>
        <div className="flex gap-3">
          <div className="flex-1">
            <label className="text-xs font-semibold text-slate-600 block mb-1">Category</label>
            <select
              value={state.category}
              onChange={(e) =>
                setState({ ...state, category: e.target.value as QuestionCategory })
              }
              className="w-full px-3 py-2 rounded-lg border border-zen-border outline-none text-sm"
            >
              <option value="behavioral">Behavioral</option>
              <option value="situational">Situational</option>
              <option value="technical">Technical</option>
              <option value="hypothetical">Hypothetical</option>
              <option value="scenario">Scenario</option>
              <option value="general">General</option>
            </select>
          </div>
          <div className="w-32">
            <label className="text-xs font-semibold text-slate-600 block mb-1">Time (sec)</label>
            <input
              type="number"
              min={10}
              max={600}
              value={state.timeLimit}
              onChange={(e) =>
                setState({ ...state, timeLimit: Math.max(10, Math.min(600, Number(e.target.value))) })
              }
              className="w-full px-3 py-2 rounded-lg border border-zen-border outline-none text-sm text-center"
            />
          </div>
          <div className="w-32">
            <label className="text-xs font-semibold text-slate-600 block mb-1">Prep (sec)</label>
            <input
              type="number"
              min={0}
              max={300}
              value={state.preparationTime}
              onChange={(e) =>
                setState({
                  ...state,
                  preparationTime: Math.max(0, Math.min(300, Number(e.target.value))),
                })
              }
              className="w-full px-3 py-2 rounded-lg border border-zen-border outline-none text-sm text-center"
            />
          </div>
        </div>
        <div>
          <label className="text-xs font-semibold text-slate-600 block mb-1">Measures competencies</label>
          <div className="flex flex-wrap gap-1.5">
            {competencyOptions.length === 0 ? (
              <span className="text-xs text-slate-400 italic">
                No competencies defined yet. Add some in the Competencies section first.
              </span>
            ) : (
              competencyOptions.map((name) => {
                const on = state.competenciesMeasured.includes(name);
                return (
                  <button
                    key={name}
                    type="button"
                    onClick={() => toggleCompetency(name)}
                    className={`px-2.5 py-1 rounded-full text-xs font-medium border transition-colors ${
                      on
                        ? "bg-zen-primary text-white border-zen-primary"
                        : "bg-white text-zen-primary border-zen-primary/40 hover:bg-zen-primary/10"
                    }`}
                  >
                    {name}
                  </button>
                );
              })
            )}
          </div>
        </div>
        {state.competenciesMeasured.length > 0 ? (
          <div>
            <label className="text-xs font-semibold text-slate-600 block mb-1">
              Per-competency rubrics (optional)
            </label>
            <div className="space-y-2">
              {state.competenciesMeasured.map((name) => {
                const rubric =
                  (state.rubrics ?? []).find((r) => r.competencyName === name)?.context ?? "";
                return (
                  <div key={name}>
                    <div className="text-[11px] font-medium text-slate-600 mb-0.5">{name}</div>
                    <textarea
                      rows={2}
                      value={rubric}
                      onChange={(e) => setRubric(name, e.target.value)}
                      placeholder={`How should the AI score "${name}" for THIS question? (leave blank to use the competency's default rubric)`}
                      className="w-full px-2.5 py-1.5 rounded-lg border border-zen-border focus:border-zen-primary outline-none text-xs"
                    />
                  </div>
                );
              })}
            </div>
          </div>
        ) : null}
      </div>
      <Footer
        onSave={() => onSave(state)}
        onCancel={onCancel}
        onDelete={onDelete}
        disabled={state.text.trim().length === 0}
      />
    </>
  );
}
