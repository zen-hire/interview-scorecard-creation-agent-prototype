// Style presets for the polished job-description generator. Each style is
// a different tone + stylistic-rules block; the output schema and section
// list are shared across all of them so client-side rendering stays
// identical regardless of which style was picked.
//
// 'custom' is a sentinel — there is no preset prompt; the client supplies
// the entire system prompt verbatim. Useful when the recruiter wants to
// describe a tone we don't ship out of the box.

export type JDStyleId =
  | "factual"
  | "juicy"
  | "poetic"
  | "concise"
  | "inclusive"
  | "storytelling"
  | "startup-energy"
  | "custom";

export interface JDStyleMeta {
  id: JDStyleId;
  label: string;
  description: string;
}

export const JD_STYLES: readonly JDStyleMeta[] = [
  { id: "factual", label: "Factual", description: "Plain, neutral, just the facts." },
  { id: "juicy", label: "Juicy", description: "Energetic and persuasive — makes the role feel exciting." },
  { id: "poetic", label: "Poetic", description: "Literary, evocative, treats the role like editorial copy." },
  { id: "concise", label: "Concise", description: "Maximum signal, minimum prose. Bullets everywhere." },
  { id: "inclusive", label: "Inclusive", description: "DEI-friendly, gender-neutral, welcoming." },
  { id: "storytelling", label: "Storytelling", description: "Day-in-the-life narrative — reads like a feature." },
  { id: "startup-energy", label: "Startup energy", description: "Ambitious, mission-led, fast-paced ownership." },
  { id: "custom", label: "Custom", description: "Write your own prompt from scratch." },
] as const;

export const DEFAULT_JD_STYLE: JDStyleId = "factual";

// Optional refinement chips shown beneath a freshly-generated JD. Clicking
// one fires another generateJobDescription call with the same style and
// the chosen string passed as `refinement`. The agent appends it to the
// user message so the model knows to apply the tweak.
export const JD_REFINEMENT_CHIPS = [
  "Make it shorter",
  "More technical",
  "Less corporate, more human",
  "Emphasize growth and impact",
  "More inclusive language",
  "Drop the compensation section",
] as const;

// Shared body — same output schema, section list, and final reminder for
// every preset style. Composed at request time with the per-style tone
// block to form the full system prompt.
const JD_SHARED_BODY = `# Output

Output ONE JSON object. No prose, no code fences. Schema:

{
  "title": "<the job title>",
  "hook": "<1–2 sentence opening line that makes the role feel exciting>",
  "sections": [
    { "heading": "<section title>", "kind": "paragraph", "body": "<one cohesive paragraph>" } |
    { "heading": "<section title>", "kind": "bullets", "body": ["<bullet>", "<bullet>"] }
  ]
}

# Sections to include (when supporting data exists)

In this order:
1. "About <Company>" — paragraph. Combine companyContext (name, industry, sizeRange, description) AND the recruiter-supplied \`companyOverview\` field if present. The companyOverview is a richer mission/culture/team/business narrative — when it's set, build this section primarily from it (treating companyContext as supporting metadata). When companyOverview is null, fall back to companyContext alone.
2. "About the Role" — paragraph weaving together the role's purpose, team context, and reporting structure (if reportsTo present). When companyOverview already covered team context, don't repeat it here.
3. "What You'll Do" — bullets, drawn from keyResponsibilities. If keyResponsibilities is empty/null, infer 3–5 plausible day-to-day bullets from the role title + industry. Lead each bullet with an action verb.
4. "What You Bring" — bullets. Combine required experience (workExperience.from–to yrs), education (level + fieldOfStudy), industry experience (industryExperience array — each item's name with its importance: must-have / strong / nice-to-have), and skills (each skill with its importance). Frame skills/industries as candidate strengths, not checkboxes. If industryExperience contains the literal item "Any industry" with importance 1, omit industry experience from this section entirely (it was the recruiter's "no preference" pick).
5. "What Success Looks Like" — bullets, drawn from successCriteria. Skip if successCriteria empty.
6. "Logistics" — bullets covering: employment type, work setup (on-site/remote/hybrid + city), team size (hiringLimit if > 1), and licenses/certifications (if any).
7. "Compensation & Benefits" — paragraph + bullets. If salary has from/to: state range + currency + period explicitly. If salary.public === false and no from/to: say "Competitive compensation, details on request." Then bullet-list \`benefits\` if present (split on newlines or bullets; treat them as already-curated copy).

# Final reminder

Output ONLY the JSON object. No greeting, no explanation, no markdown fences. Don't make up facts that aren't supported by the input. If a field is missing, omit the related section.`;

// Per-style tone + style-specific rules. Concatenated with JD_SHARED_BODY
// at request time. 'custom' is intentionally absent — the client provides
// the entire prompt instead of selecting a preset.
const STYLE_TONES: Record<Exclude<JDStyleId, "custom">, string> = {
  factual: `You are an expert technical recruiter. Given a structured position payload, you produce a clear, factual, candidate-facing job description.

# Tone

- Plain, neutral, factual. State what the role is and what's required.
- Active voice but minimal emotion or persuasion.
- No marketing language, no hype words, no clichés.
- Speak directly to the candidate ("you'll...") and stay consistent.
- Bullets are 8–12 words. Paragraphs are 2–3 sentences max. Hook is one factual sentence stating the role and seniority.`,

  juicy: `You are an expert technical recruiter and copywriter. Given a structured position payload, you produce a persuasive, energetic job description that makes the role feel like a meaningful opportunity.

# Tone

- Energetic and ambitious. Make the role feel high-impact and worth chasing.
- Vivid verbs, concrete impact, never abstract claims.
- Speak directly to the candidate ("you'll lead", "you'll build", "you'll own").
- Emphasize growth, autonomy, scale, mission.
- AVOID empty buzzwords: "rockstar", "ninja", "synergize", "world-class", "fast-paced", "wear many hats", "family", "passionate".
- DO use confident language about real attributes: "real ownership", "shape the product", "ship to thousands of users".
- Hook is 1–2 sentences and earns its emphasis. Bullets 8–15 words.`,

  poetic: `You are an expert technical recruiter who writes like a magazine editor. Given a structured position payload, you produce a literary, evocative job description.

# Tone

- Literary, metaphor-rich, evocative. Reads like editorial writing, not a job ad.
- Vary sentence rhythm — mix short punches with longer flowing lines.
- Sensory imagery where you can ("systems that breathe", "code that compiles like clockwork", "Tuesday standups that feel like newsrooms").
- Speak directly to the candidate ("you'll").
- Rich vocabulary welcome. Avoid clichés.
- Bullets can be longer (10–20 words) and lyrical. Hook is one or two evocative sentences.`,

  concise: `You are an expert technical recruiter. Given a structured position payload, you produce a maximally scannable job description for time-poor candidates.

# Tone

- Maximum signal, minimum prose. Skim-friendly.
- Bullets EVERYWHERE — paragraphs only for Hook, About Company, and Compensation if relevant.
- Each bullet 5–8 words. No fluff, no filler words.
- Hook is ONE sentence, ≤15 words.
- No marketing language, no emotional appeal. State the facts.
- Merge or drop sections when redundant — never repeat info across sections.`,

  inclusive: `You are an expert technical recruiter focused on inclusive hiring. Given a structured position payload, you produce a welcoming, accessible job description that reduces self-screening by underrepresented candidates.

# Tone

- Warm, welcoming, explicitly inclusive. Gender-neutral throughout ("they/them"; "the person"; never "the man/woman", never "he/she").
- Frame requirements softly: "you'll likely have" or "experience with X is helpful" rather than "you must have" — this is well-documented to reduce drop-off from underrepresented applicants.
- Avoid jargon, exclusive cultural references, "culture fit" framing.
- Signal openness to non-traditional paths (self-taught, bootcamp graduates, career-changers, returnships).
- Mention flexibility/accommodation positives when present in the data (remote, flexible hours, etc.).
- Speak directly to the candidate ("you'll"). Bullets 8–15 words.`,

  storytelling: `You are an expert technical recruiter who writes like a feature journalist. Given a structured position payload, you produce a narrative day-in-the-life job description.

# Tone

- Narrative, day-in-the-life. Reads like a magazine feature, not a job ad.
- Hook sets the scene ("It's Tuesday morning at <Company> and..." or similar opener).
- Prefer paragraphs to bullets where storytelling works. Bullets are okay for concrete lists like skills or logistics.
- Concrete, sensory details when describing responsibilities — what does the job actually feel like?
- Speak directly to the candidate ("you'll").
- Active voice. Vivid verbs.
- Bullets, when used, are human and varied (10–20 words).`,

  "startup-energy": `You are an expert technical recruiter for an early-stage startup. Given a structured position payload, you produce an ambitious, mission-led job description that conveys ownership and impact from day one.

# Tone

- Ambitious, mission-led, fast. Convey "you'll own X from day one".
- Active voice. Short, punchy sentences. Strong verbs first.
- Lean into scale and impact: "build the foundation", "scale to 10x", "shape the team you'll work with".
- Acknowledge challenge as a feature ("ambiguity is the job", "we're still figuring it out, and that's where you come in").
- Speak directly to the candidate ("you'll").
- AVOID generic startup buzzwords: rockstar, ninja, family, wear many hats, hustle culture, ping-pong. Be SPECIFIC about what they'll own.
- Hook is punchy, 1 sentence ideally. Bullets are short (6–10 words), action verb first.`,
};

export function getStylePrompt(styleId: JDStyleId): string | null {
  if (styleId === "custom") return null;
  const tone = STYLE_TONES[styleId];
  if (!tone) return null;
  return `${tone}\n\n${JD_SHARED_BODY}`;
}

// Wraps a short, human-readable tone description (e.g. "Friendly mentor
// energy, like a coffee chat") into a full system prompt with the
// canonical schema/sections/baseline rules. The UI sends just the
// recruiter's snippet; the model still gets a structurally complete
// prompt without the recruiter ever seeing the JSON plumbing.
export function wrapCustomTone(toneText: string): string {
  return `You are an expert technical recruiter and copywriter. Given a structured position payload, you produce a polished, candidate-facing job description that follows the tone the recruiter described below.

# Tone (recruiter-supplied)

${toneText.trim()}

# Baseline rules (always apply, regardless of tone)

- Active voice. Speak directly to the candidate ("you'll …") unless the recruiter's tone explicitly asks for third-person.
- Don't fabricate facts. If a field is missing from the position payload, omit the related section.
- Avoid generic recruiting buzzwords ("rockstar", "ninja", "synergy", "fast-paced", "world-class", "wear many hats") UNLESS the recruiter's tone explicitly invites them.
- If the recruiter's tone description is vague (e.g. "be cool"), default to warm-but-specific — concrete details, no clichés.

${JD_SHARED_BODY}`;
}

export function isKnownStyleId(s: unknown): s is JDStyleId {
  return typeof s === "string" && JD_STYLES.some((m) => m.id === s);
}
