// Job-description generator — stubbed out for the scorecard wizard.
// This is the equivalent of the JD generator from position-creation,
// where the recruiter could produce candidate-facing JD copy at finalize.
// Not applicable for an interview scorecard; kept so imports compile.
// The /api/draft/:id/job-description route in draft.ts returns an
// error response when called.

import type { PartialPosition } from "../types.js";
import type { JDStyleId } from "../prompts/job-description-styles.js";

export type JobDescriptionSection =
  | { heading: string; kind: "paragraph"; body: string }
  | { heading: string; kind: "bullets"; body: string[] };

export interface JobDescription {
  title: string;
  hook: string;
  sections: JobDescriptionSection[];
}

export interface JobDescriptionResult {
  ok: boolean;
  jd?: JobDescription;
  error?: string;
  diag: { model: string; latencyMs: number; raw: string; style: JDStyleId };
}

export interface GenerateJobDescriptionOptions {
  style?: JDStyleId;
  customPrompt?: string;
  refinement?: string;
}

export async function generateJobDescription(
  _fields: PartialPosition,
  _opts: GenerateJobDescriptionOptions = {},
): Promise<JobDescriptionResult> {
  return {
    ok: false,
    error: "JD generation is not applicable for the scorecard wizard.",
    diag: { model: "stub", latencyMs: 0, raw: "", style: "factual" },
  };
}
