// JD upload extractor — stubbed out for the scorecard wizard.
// This route doesn't apply to interview-scorecard creation, but the
// file stays to keep imports compiling. The /api/extract-jd route is
// no longer mounted in server/index.ts.

import type { PartialPosition } from "../types.js";

export interface JdExtractionResult {
  ok: false;
  error: string;
  diag: { model: string; latencyMs: number };
}

export async function extractJd(
  _fields: PartialPosition,
  _rawText: string,
): Promise<JdExtractionResult> {
  return {
    ok: false,
    error: "JD upload is not supported in the scorecard wizard.",
    diag: { model: "stub", latencyMs: 0 },
  };
}
