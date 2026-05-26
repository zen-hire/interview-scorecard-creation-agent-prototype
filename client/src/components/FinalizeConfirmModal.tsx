// Confirm modal before /api/finalize for the scorecard wizard.
// V1: just a "review the data" view. The JD-style picker and JD
// generation from position-creation aren't applicable here, so this
// modal is now a single-tab review screen.

import type { PartialScorecard } from "../types";
import { SECTIONS, getByPath, formatPillValue, isPillFilled } from "../lib/panel-projection";

interface Props {
  draftId: string;
  fields: PartialScorecard;
  busy: boolean;
  error: string | null;
  onSkip: () => void;
  onConfirm: () => void;
}

export function FinalizeConfirmModal({
  draftId: _draftId,
  fields,
  busy,
  error,
  onSkip,
  onConfirm,
}: Props) {
  return (
    <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4 animate-fade-in">
      <div className="bg-white rounded-2xl shadow-xl w-full max-w-3xl flex flex-col max-h-[88vh]">
        <div className="px-6 pt-6 pb-3 flex-shrink-0">
          <h2 className="text-2xl font-bold text-slate-800 mb-1">Review and confirm</h2>
          <p className="text-sm text-slate-500">
            We&apos;ll create the interview scorecard from these details. You can still go back and tweak
            anything before confirming.
          </p>
        </div>

        <div className="px-6 py-4 flex-1 overflow-y-auto scrollbar-hide">
          <DataTableView fields={fields} />
        </div>

        <div className="px-6 pb-6 pt-2 border-t border-slate-100 flex-shrink-0">
          {error ? (
            <div className="mb-4 p-3 rounded-lg bg-red-50 border border-red-200 text-red-700 text-sm">
              {error}
            </div>
          ) : null}
          <div className="flex justify-end gap-2">
            <button
              onClick={onSkip}
              disabled={busy}
              type="button"
              className="px-5 py-2.5 rounded-xl text-slate-600 hover:bg-slate-100 text-sm font-medium disabled:opacity-50"
            >
              Skip and go back
            </button>
            <button
              onClick={onConfirm}
              disabled={busy}
              type="button"
              className="px-6 py-2.5 rounded-xl bg-zen-primary text-white hover:bg-zen-primary-dark text-sm font-semibold flex items-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {busy ? (
                <>
                  <iconify-icon icon="lucide:loader-2" class="animate-spin"></iconify-icon>
                  Creating…
                </>
              ) : (
                <>
                  Confirm &amp; create
                  <iconify-icon icon="lucide:arrow-right"></iconify-icon>
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function DataTableView({ fields }: { fields: PartialScorecard }) {
  return (
    <div className="space-y-6">
      {SECTIONS.map((section) => {
        const rows = section.pills
          .map((pill) => ({
            label: pill.label,
            value: getByPath(fields, pill.path),
            path: pill.path,
          }))
          .filter((row) => isPillFilled(row.path, row.value));
        if (rows.length === 0) return null;
        return (
          <section key={section.title}>
            <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500 mb-2">
              {section.title}
            </h3>
            <div className="border border-zen-border rounded-xl overflow-hidden">
              <table className="w-full text-sm">
                <tbody>
                  {rows.map((row, i) => (
                    <tr
                      key={row.label}
                      className={i % 2 === 0 ? "bg-white" : "bg-slate-50"}
                    >
                      <td className="px-4 py-2.5 text-slate-500 font-medium w-1/3 align-top">
                        {row.label}
                      </td>
                      <td className="px-4 py-2.5 text-slate-800 align-top whitespace-pre-wrap break-words">
                        {formatPillValue(row.path, row.value)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        );
      })}
    </div>
  );
}
