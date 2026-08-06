// Stub source for company context. In production this would be replaced by an
// adapter call that fetches the authenticated recruiter's company record. For
// the prototype, the default is hardcoded but overridable via env vars so
// you can quickly try different scenarios without code changes.

import type { ScorecardContext } from "../types.js";

const DEFAULT_COMPANY: ScorecardContext = {
  id: "stub-co-zenhire",
  name: "ZenHire",
  industry: "Recruitment SaaS",
  sizeRange: "11-50",
  description:
    "AI-first recruitment platform helping companies hire faster through chat-based position setup and structured candidate evaluation. Headquartered in Berlin.",
};

export function loadCompanyContext(): ScorecardContext {
  return {
    id: process.env.COMPANY_ID ?? DEFAULT_COMPANY.id,
    name: process.env.COMPANY_NAME ?? DEFAULT_COMPANY.name,
    industry: process.env.COMPANY_INDUSTRY ?? DEFAULT_COMPANY.industry,
    sizeRange: process.env.COMPANY_SIZE ?? DEFAULT_COMPANY.sizeRange,
    description: process.env.COMPANY_DESCRIPTION ?? DEFAULT_COMPANY.description,
  };
}

export function formatCompanyContextLine(c: ScorecardContext): string {
  const bits = [c.name, c.industry, c.sizeRange ? `${c.sizeRange} employees` : null].filter(
    Boolean,
  );
  return bits.join(" · ");
}
