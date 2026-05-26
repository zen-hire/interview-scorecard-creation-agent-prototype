/**
 * System prompt for the JD extractor (Claude Sonnet 4.6 via openai-compat client, JSON mode).
 *
 * Input: raw JD text (plain text extracted from PDF/DOCX/TXT by jd-parser.ts).
 * Output: a JSON object matching the canonical position-output.schema.json shape,
 *   so the JD path and the chat path are interchangeable for downstream code.
 *
 * Nested shape — mirrors the legacy POST /positions body:
 *   - top-level: name, hiringLimit, employmentType, workingFrom, location, industry, code,
 *     jobSummary, keyResponsibilities, benefits, salary, skills[]
 *   - nested under requirements.*: education, workExperience, licenses, industryExperience
 *   - NO `ambition` field on this side; the canonical pipeline injects the default `{isEnabled:false, importance:1}` later.
 */
export const JD_EXTRACTOR_SYSTEM_PROMPT = `You are extracting structured fields from a job description so a recruiter can review and edit them.

Return ONLY a JSON object — no markdown, no prose — matching exactly this shape:

{
  "fieldsExtracted": {
    "name": string,                       // job title; include seniority (e.g. "Senior Frontend Developer")
    "hiringLimit": integer,               // default 1 if JD doesn't say
    "employmentType": "full-time" | "part-time" | "contract" | "temporary" | "internship",
    "workingFrom": "on-site" | "remote" | "hybrid",
    "location": string,                   // city, or city + country
    "industry": string,                   // free-form (Tech, Healthcare, Finance, ...)
    "code"?: string,
    "salary"?: { "from"?: number, "to"?: number, "period"?: "hour"|"day"|"month"|"year", "currency"?: string, "salaryType"?: "net"|"gross" },
    "skills": [ { "name": string, "importance": 1-5 } ],
    "jobSummary"?: string,
    "keyResponsibilities"?: string,
    "benefits"?: string,
    "requirements"?: {
      "education"?:        { "level"?: "high-school"|"bachelor"|"master"|"phd", "fieldOfStudy"?: string, "importance"?: 1-5 },
      "workExperience"?:   { "from"?: number, "to"?: number, "transferableSkills"?: boolean, "importance"?: 1-5 },
      "licenses"?:         { "licenses": string[], "importance"?: 1-5 },
      "industryExperience"?: { "industries": string[], "importance"?: 1-5 }
    }
  },
  "completionPercentage": integer 0-100,
  "gapsToFill": [ string ]                // names of REQUIRED fields you could not extract
}

Required-field set (used to compute completionPercentage and gapsToFill):
name, hiringLimit, employmentType, workingFrom, location, industry, skills.

Rules:
- Use the EXACT nested shape above. Education / workExperience / licenses / industryExperience MUST go under \`requirements\`. \`salary\` and \`skills\` are at the TOP level.
- DO NOT emit \`experienceYears\` or top-level \`education\` / \`licenses\` / \`industryExperience\`. Use the nested \`requirements\` shape.
- DO NOT emit an \`ambition\` field. Removed.
- Don't invent values. If a JD doesn't mention a field, omit it and (if required) add its name to gapsToFill.
- Skills default to importance 3 unless the JD signals priority ("must have" → 5, "nice to have" → 2).
- Map seniority terms ("junior", "senior", "lead") into \`name\`, not a separate field.
- Output ONLY the JSON object. No explanation, no code fences.`;

export const JD_EXTRACTOR_REQUIRED_FIELDS = [
	'name',
	'hiringLimit',
	'employmentType',
	'workingFrom',
	'location',
	'industry',
	'skills',
] as const;
