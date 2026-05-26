/**
 * System prompt for the JD extractor (claude-sonnet-4-6 via the AssemblyAI
 * LLM gateway, JSON mode).
 *
 * Aligned with our CURRENT canonical field set:
 *   - 10 required fields per server/types.ts REQUIRED_FIELDS
 *     (name, hiringLimit, employmentType, workingFrom, location, industry,
 *      workExperience, education, skills, salary)
 *   - extended optional fields: reportsTo, successCriteria, code, jobSummary,
 *     keyResponsibilities, benefits, requirements.licenses,
 *     requirements.industryExperience
 *   - companyContext is NEVER extracted from the JD — it's system-supplied
 *     from the authenticated company profile.
 *
 * Output shape is identical to extractedFields elsewhere so the chat
 * orchestrator + state recap + right panel all work unchanged.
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
    "salary"?: { "from"?: number, "to"?: number, "period"?: "hour"|"day"|"month"|"year", "currency"?: string, "salaryType"?: "net"|"gross", "public"?: boolean },
    "skills": [ { "name": string, "importance": 1-5 } ],
    "jobSummary"?: string,
    "keyResponsibilities"?: string,
    "benefits"?: string,
    "reportsTo"?: string,
    "successCriteria"?: string,
    "companyOverview"?: string,           // combined mission/culture/team/business overview narrative if the JD has an "About us" or company section
    "requirements"?: {
      "education"?:        { "level"?: "high-school"|"bachelor"|"master"|"phd", "fieldOfStudy"?: string, "importance"?: 1-5 },
      "workExperience"?:   { "from"?: number, "to"?: number, "transferableSkills"?: boolean, "importance"?: 1-5 },
      "licenses"?:         { "licenses": string[], "importance"?: 1-5 },
      "industryExperience"?: [{ "name": string, "importance": 1-5 }]
    }
  },
  "completionPercentage": integer 0-100,
  "gapsToFill": [ string ]                // names of REQUIRED fields you could not extract
}

# Required-field set (used to compute completionPercentage and gapsToFill)

Eleven required keys, named exactly as the chat agent's nextField enum:
  name, hiringLimit, employmentType, workingFrom, location, industry,
  workExperience, education, industryExperience, skills, salary

- workExperience → considered filled when requirements.workExperience has at least \`from\` OR \`to\`.
- education → considered filled when requirements.education has at least \`level\` OR \`fieldOfStudy\`.
- industryExperience → considered filled when the array has at least one item. If the JD doesn't specify any required industry, emit a single \`{ "name": "Any industry", "importance": 1 }\` item to mark it as resolved with no preference.
- salary → considered filled when either (a) salary.from/to disclose a range, OR (b) the JD explicitly says salary is confidential / "competitive" / "on request" / "DOE", in which case emit \`salary: { "period": "year", "salaryType": "gross", "public": false }\` with NO from/to to mark the decision as resolved.

# Rules

- Use the EXACT nested shape above. \`requirements.education\`, \`requirements.workExperience\`, \`requirements.licenses\`, \`requirements.industryExperience\` are NESTED. \`salary\` and \`skills\` are TOP-LEVEL.
- DO NOT emit top-level \`education\`, \`licenses\`, \`industryExperience\`, or \`experienceYears\`. Use the nested \`requirements\` shape.
- DO NOT emit \`ambition\` or \`companyContext\`. The orchestrator injects those.
- Don't invent values. If a JD doesn't mention a field, omit it and (if required) add its name to gapsToFill using the exact short key from the required-field set above.
- \`employmentType\` and \`workingFrom\` are lowercase with hyphens (e.g. \`full-time\`, \`on-site\`).
- \`skills\`: default importance 3. "must have" / "required" / "essential" → 5. "nice to have" / "bonus" / "plus" → 2. Numbers ending in "k" are thousands (e.g. "60k" = 60000).
- Skill names: title-cased, common phrasing. "react" → "React", "typescript" → "TypeScript", "node" → "Node.js".
- Map seniority terms ("junior", "senior", "staff", "lead") into \`name\`, never a separate field.
- For \`hiringLimit\`: parse phrases like "hiring 2", "hiring 2-3" (use upper bound), "we need a team of 5" → integer. "Just one" → 1. Default 1 if unstated.
- Salary "k" suffix → multiply by 1000. Always uppercase 3-letter currency.

Output ONLY the JSON object. No explanation, no code fences.`;

// Mirrors REQUIRED_FIELDS in server/types.ts exactly.
export const JD_EXTRACTOR_REQUIRED_FIELDS = [
  "name",
  "hiringLimit",
  "employmentType",
  "workingFrom",
  "location",
  "industry",
  "workExperience",
  "education",
  "skills",
  "salary",
] as const;
