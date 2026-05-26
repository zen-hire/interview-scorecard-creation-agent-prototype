// Company-level defaults that the recruiter can pull from when answering
// the wizard's benefits / company-overview steps. In the prototype these
// live here as a hardcoded fallback overrideable via env vars. In prod
// this function should be replaced (or rebuilt internally) to fetch from
// whatever stores the authenticated company's profile — a DB, API, or
// host-app injection — without callers needing to change.
//
// Override per deployment with:
//   COMPANY_DEFAULT_BENEFITS="..."
//   COMPANY_DEFAULT_OVERVIEW="..."
//
// `getCompanyDefaults()` is the single integration point — callers
// (chat-applier, state-recap) should NEVER read process.env directly.

export interface CompanyDefaults {
  benefits: string;
  overview: string;
}

// Stub baseline for ZenHire. Tuned to feel realistic — long enough that
// pulling them into the position adds visible value, short enough that
// the chat agent's response stays readable when it previews them.
const STUB: CompanyDefaults = {
  benefits: [
    "Equity from day one",
    "Unlimited PTO, 30-day take-it-or-lose-it minimum",
    "Private health, dental, and mental-health cover",
    "EUR 2,400 / year learning & conferences budget",
    "Fully remote across EU timezones with quarterly off-sites in Berlin",
  ].join("\n• "),
  overview: [
    "Mission: help every recruiter hire faster and fairer through AI-native workflows that replace busywork with conversation.",
    "Culture: small, async-first, low-process. We bias toward shipping; product decisions are owned by the person closest to the customer, not by a committee.",
    "Team: 18 people across product, engineering, and GTM. Engineering org is 9 people split into a platform pod and a wizards pod.",
    "Business: B2B SaaS, Series A, ~120 paying customers (mid-market HR teams in EU + UK), ARR growing ~12% MoM. Headquartered in Berlin.",
  ].join("\n\n"),
};

// Prefix the bullets with the leading marker — the join above leaves the
// first item bare. Cheaper than complicating the bullet rendering.
STUB.benefits = "• " + STUB.benefits;

export function getCompanyDefaults(): CompanyDefaults {
  const envBenefits = process.env.COMPANY_DEFAULT_BENEFITS;
  const envOverview = process.env.COMPANY_DEFAULT_OVERVIEW;
  return {
    benefits: envBenefits && envBenefits.trim().length > 0 ? envBenefits : STUB.benefits,
    overview: envOverview && envOverview.trim().length > 0 ? envOverview : STUB.overview,
  };
}
