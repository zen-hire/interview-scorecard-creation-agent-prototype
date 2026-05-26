// Post-creation view — SPEC.md §4 Phase 5.
//
// In addition to the position id and the final JSON, this view shows a
// "Schema validation" checklist so the recruiter can SEE that the output
// satisfies the canonical schema (SPEC.md §7). The server already validated
// before returning, so every line here will be green — but seeing them
// itemized makes the validation feel concrete.

import { useState } from "react";
import type { PartialPosition } from "../types";
import { buildValidationSummary } from "../lib/validation-summary";

interface Props {
  positionId: string;
  finalJson: PartialPosition;
  onStartOver: () => void;
}

export function FinalResultView({ positionId, finalJson, onStartOver }: Props) {
  const [copied, setCopied] = useState(false);
  const [checksOpen, setChecksOpen] = useState(true);
  const jsonStr = JSON.stringify(finalJson, null, 2);
  const checks = buildValidationSummary(finalJson);
  const passed = checks.filter((c) => c.ok).length;
  const failed = checks.length - passed;

  return (
    <div className="max-w-3xl mx-auto pt-8 pb-20 animate-fade-in">
      <div className="text-center mb-8">
        <div className="w-20 h-20 rounded-full bg-emerald-50 flex items-center justify-center text-emerald-500 mx-auto mb-6">
          <iconify-icon icon="lucide:check" class="text-4xl"></iconify-icon>
        </div>
        <h1 className="text-3xl font-bold text-slate-800 mb-2">Position created</h1>
        <p className="text-slate-500">
          ID: <code className="text-slate-700">{positionId}</code>
        </p>
      </div>

      {/* Validation summary */}
      <div className="bg-white border border-zen-border rounded-2xl shadow-sm overflow-hidden mb-6">
        <button
          onClick={() => setChecksOpen((v) => !v)}
          className="w-full flex items-center justify-between px-5 py-4 border-b border-zen-border bg-slate-50 hover:bg-slate-100 transition-colors text-left"
        >
          <div className="flex items-center gap-3">
            <div
              className={`w-8 h-8 rounded-full flex items-center justify-center ${
                failed === 0 ? "bg-emerald-100 text-emerald-600" : "bg-red-100 text-red-600"
              }`}
            >
              <iconify-icon
                icon={failed === 0 ? "lucide:shield-check" : "lucide:shield-alert"}
                class="text-base"
              ></iconify-icon>
            </div>
            <div>
              <div className="text-sm font-semibold text-slate-800">
                Schema validation {failed === 0 ? "passed" : "issues"}
              </div>
              <div className="text-xs text-slate-500">
                {passed}/{checks.length} checks passed · canonical schema (SPEC §7)
              </div>
            </div>
          </div>
          <iconify-icon
            icon={checksOpen ? "lucide:chevron-up" : "lucide:chevron-down"}
            class="text-slate-400"
          ></iconify-icon>
        </button>
        {checksOpen && (
          <ul className="divide-y divide-slate-100">
            {checks.map((c, i) => (
              <li key={i} className="px-5 py-3 flex items-start gap-3">
                <div
                  className={`mt-0.5 w-5 h-5 rounded-full flex items-center justify-center flex-shrink-0 ${
                    c.ok ? "bg-emerald-100 text-emerald-700" : "bg-red-100 text-red-700"
                  }`}
                >
                  <iconify-icon
                    icon={c.ok ? "lucide:check" : "lucide:x"}
                    class="text-xs"
                  ></iconify-icon>
                </div>
                <div className="flex-1 min-w-0">
                  <div
                    className={`text-sm ${c.ok ? "text-slate-800" : "text-red-700 font-medium"}`}
                  >
                    {c.label}
                  </div>
                  {c.detail && (
                    <div className="text-xs text-slate-500 mt-0.5 font-mono break-all">
                      {c.detail}
                    </div>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* Final JSON */}
      <div className="bg-white border border-zen-border rounded-2xl shadow-sm overflow-hidden">
        <div className="flex items-center justify-between px-4 py-3 border-b border-zen-border bg-slate-50">
          <span className="text-xs font-semibold uppercase tracking-wider text-slate-500">
            Final JSON payload
          </span>
          <button
            onClick={() => {
              navigator.clipboard.writeText(jsonStr);
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            }}
            className="text-xs font-medium text-zen-primary hover:underline flex items-center gap-1"
          >
            <iconify-icon icon={copied ? "lucide:check" : "lucide:copy"}></iconify-icon>
            {copied ? "Copied" : "Copy"}
          </button>
        </div>
        <pre className="text-xs p-4 overflow-x-auto bg-slate-900 text-slate-100 max-h-[60vh]">
          <code>{jsonStr}</code>
        </pre>
      </div>

      <div className="mt-6 flex justify-end">
        <button
          onClick={onStartOver}
          className="px-5 py-2.5 rounded-xl bg-zen-primary text-white hover:bg-zen-primary-dark font-semibold flex items-center gap-2"
        >
          Create another position
          <iconify-icon icon="lucide:arrow-right"></iconify-icon>
        </button>
      </div>
    </div>
  );
}
