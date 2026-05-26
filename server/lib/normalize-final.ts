// Tolerant normalizer for the Final Extractor (Agent 2) output in the
// scorecard wizard. V1 fills in safe defaults for the system-supplied
// scorecard-level fields and wraps each question's plain text into the
// minimal Lexical envelope the production system expects.

import { PartialScorecard, QuestionItem } from "../types.js";

type Obj = Record<string, unknown>;

export function normalizeFinal(value: unknown): PartialScorecard {
  if (!isObj(value)) return {} as PartialScorecard;
  const out: Obj = { ...value };

  // Auto-default the production-shape settings the wizard doesn't
  // currently ask the recruiter about.
  if (!isObj(out.antifraudSettings)) {
    out.antifraudSettings = { detectAiAnswers: { enabled: true } };
  }
  if (!isObj(out.percentiles)) {
    out.percentiles = { low: 40, medium: 80, top: 100 };
  }
  if (out.connectToAi === undefined) out.connectToAi = true;

  // Derive audioOnly from interviewType if it wasn't set.
  if (out.audioOnly === undefined && typeof out.interviewType === "string") {
    out.audioOnly = out.interviewType === "1-way-audio";
  }

  // Wrap question text into the minimal Lexical envelope. Keep the raw
  // text alongside in `text` so the right panel can still render it
  // plain; the Lexical version lives under `textLexical` for downstream.
  if (Array.isArray(out.questions)) {
    out.questions = (out.questions as Array<Partial<QuestionItem>>).map(
      (q) => ({
        ...q,
        text: typeof q.text === "string" ? q.text : "",
        // Tag with isSpeechProcessing convenience flag.
        isSpeechProcessing: q.group === "speechProcessing",
        // Add a Lexical envelope sibling so downstream tooling that
        // expects Lexical can pick it up.
        ...(typeof q.text === "string" && q.text.length > 0
          ? { textLexical: wrapPlainTextLexical(q.text) }
          : {}),
      }),
    );
  }

  return out as PartialScorecard;
}

// Minimal Lexical (the editor format the production system uses) JSON
// envelope for a plain-text paragraph. Good enough for V1 — the
// production system will accept it as a single paragraph; richer
// formatting can be added later.
export function wrapPlainTextLexical(plain: string): string {
  const paragraphs = plain.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  const children = paragraphs.map((para) => ({
    children: [
      {
        detail: 0,
        format: 0,
        mode: "normal",
        style: "",
        text: para,
        type: "text",
        version: 1,
      },
    ],
    direction: "ltr",
    format: "",
    indent: 0,
    type: "paragraph",
    version: 1,
  }));
  return JSON.stringify({
    root: {
      children: children.length > 0 ? children : [
        {
          children: [],
          direction: "ltr",
          format: "",
          indent: 0,
          type: "paragraph",
          version: 1,
        },
      ],
      direction: "ltr",
      format: "",
      indent: 0,
      type: "root",
      version: 1,
    },
  });
}

function isObj(v: unknown): v is Obj {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}
