# Competency Agent — Spec

**Companion to:** `SPEC.md` (main wizard spec)
**Status:** Ready to build
**Where it sits:** Runs once at finalize, between Agent 2 (final JSON extractor) and the actual position-creation submission.

> **Read this if you skipped SPEC.md:** The main wizard collects free-text skills like "React, TypeScript, must-have CSS" during a chat. The Competency Agent (also called the "Reconciliation Agent") is what turns those free-text strings into the canonical IDs your hiring system uses. Without it, every position creates new disconnected "skill" entries instead of mapping back to the company's existing competency catalog, which means analytics and candidate matching break.

---

## Table of contents

1. [What and why](#1-what-and-why)
2. [Where it fits in the flow](#2-where-it-fits-in-the-flow)
3. [Input / output contract](#3-input--output-contract)
4. [Step-by-step algorithm](#4-step-by-step-algorithm)
5. [The fuzzy-match logic — what matches what](#5-the-fuzzy-match-logic--what-matches-what)
6. [LLM prompt (paste verbatim)](#6-llm-prompt-paste-verbatim)
7. [Fallback hierarchy](#7-fallback-hierarchy)
8. [Prototype mock for the company catalog](#8-prototype-mock-for-the-company-catalog)
9. [Test scenarios](#9-test-scenarios)
10. [Adapter to ZenHire production](#10-adapter-to-zenhire-production)

---

## 1. What and why

### Terminology

| Word | Meaning |
|---|---|
| **Skill string** | What the recruiter typed: free-text, possibly misspelled, possibly verbose. "React.js", "TypeScript (advanced)", "must-have Postgres". |
| **Competency** / **Microdimension** | A canonical entry in the company's skills catalog. Has a stable ID, a normalized name, and metadata (description, icon, type). The hiring system uses these IDs for analytics, matching, and reporting. |
| **Catalog** | The set of competencies that exist for a given company. Some are global (built-in by the platform), some are USER_DEFINED (created by the company's admins or by this agent). |
| **Reconciliation** | The act of deciding: "does this skill string match an existing competency, or do we need to create a new one?" |

### Why this matters

Without reconciliation:

- "React" and "React.js" and "ReactJS" become three separate entries. Recruiter sets up Position A asking for "React", Position B asking for "React.js" — analytics shows 1 React role and 1 ReactJS role, which is nonsense. Candidate matching can't find React experts for "ReactJS" roles.
- The company's catalog bloats by dozens of near-duplicates per week.

The Competency Agent fixes this by being a **conservative semantic matcher**: when in doubt, it prefers to CREATE a new entry rather than wrongly match an existing one. The cost of a false positive (silently merging two different skills under one ID) is much worse than the cost of a false negative (a near-duplicate that an admin can later clean up).

### Why it's a separate agent

- **Different inputs:** This agent doesn't see chat history; it sees the FINAL skills list + the company's catalog. Pure structured input.
- **Different objective:** Not conversation-driven — it's a one-shot classification task per skill.
- **Different model tier:** Benefits from a high-fidelity model (Claude Sonnet) because mistakes are silent and expensive. Cost is paid once per position, so the per-position $0.02 is worth it.

---

## 2. Where it fits in the flow

```
                  ┌─────────────────────────────┐
                  │  USER clicks "Confirm &     │
                  │   Create" in finalize modal │
                  └──────────┬──────────────────┘
                             ▼
                  ┌─────────────────────────────┐
                  │  Agent 2 (Final Extractor)  │
                  │  produces canonical JSON    │
                  │  with skills: [             │
                  │    {name, importance}, …    │
                  │  ]                          │
                  └──────────┬──────────────────┘
                             ▼
                  ┌─────────────────────────────┐
                  │  JSON Schema validation     │
                  │  (deterministic)            │
                  └──────────┬──────────────────┘
                             ▼
                ┌──────────────────────────────────┐
                │  COMPETENCY AGENT (this doc)     │
                │  Input: skills[] + companyId     │
                │  Output: {microDimId, weight}[]  │
                │  Side-effect: may CREATE new     │
                │   USER_DEFINED competencies      │
                └──────────┬───────────────────────┘
                           ▼
                  ┌─────────────────────────────┐
                  │  POST /positions            │
                  │  with the reconciled        │
                  │  microDims[] payload        │
                  └─────────────────────────────┘
```

The Competency Agent runs **once per finalize**, not per chat turn. Per-turn extraction (Agents 1 and 3) deals with skill *strings*; only at finalize do we commit to actual catalog IDs.

---

## 3. Input / output contract

### Input

```ts
interface CompetencyAgentInput {
  skills: { name: string; importance: number }[];   // from the final JSON's skills field
  companyId: string;                                  // identifies whose catalog to look up
  userId: string;                                     // who's doing this (audit + ownership of new entries)
  draftId?: string;                                   // optional, for cost-tracking
}
```

### Output

```ts
interface CompetencyAgentOutput {
  /** Skills that matched an existing competency. */
  mappedToExisting: Array<{
    skillName: string;       // the original string from input
    microdimId: string;      // catalog ID that was matched
    microdimName: string;    // catalog's canonical name (for display)
  }>;

  /** Skills that didn't match anything — a new USER_DEFINED entry was created. */
  created: Array<{
    skillName: string;       // the original string
    microdimId: string;      // new entry's ID
    microdimName: string;    // title-cased version of the input name
  }>;

  /** The shape your downstream submission needs. Use this for POST /positions. */
  microDimsForPayload: Array<{
    microDimId: string;      // the competency ID (existing match OR newly created)
    weight: number;          // = the input importance, 1-5
  }>;
}
```

The **order of `microDimsForPayload`** is the same as the input `skills` order. The lengths are equal: every input skill ends up in exactly one entry.

---

## 4. Step-by-step algorithm

```
function reconcile(input):
  # Step 1 — Pre-LLM dedup
  skills = dedupeSkills(input.skills)
  # "React" + "react" + "REACT" → one entry, importance = max(all three)
  # Empty/whitespace-only skill names dropped.

  if skills is empty:
    return { mappedToExisting: [], created: [], microDimsForPayload: [] }

  # Step 2 — Load the company's catalog
  catalog = await catalogStore.listForCompany(input.companyId)
  # Each entry: { id, name, description? }
  # Includes BOTH globals (built-in) AND USER_DEFINED entries for this company.

  # Step 3 — Ask the LLM to match each skill
  llmResult = await llm.chatJson({
    model: "claude-sonnet-4-6",         # high-fidelity
    temperature: 0.1,                    # near-deterministic
    maxTokens: 2000,
    systemPrompt: RECONCILIATION_PROMPT,
    userMessage: buildUserMessage(skills, catalog),
    responseFormat: "json_object",
  })
  # Result shape: { results: [{ skillName, matchedMicrodimId | null, confidence, proposedDescription?, proposedIcon? }] }

  # Step 4 — Walk each input skill and resolve to a final entry
  catalogById = Map(catalog by id)
  output = { mappedToExisting: [], created: [], microDimsForPayload: [] }

  for skill in skills:
    llmEntry = llmResult.results.find(r => normalize(r.skillName) == normalize(skill.name))

    if llmEntry is missing:
      # LLM dropped this skill from its response — never silently lose data.
      # Auto-create as a fallback.
      newEntry = await catalogStore.create({
        name: titleCase(skill.name),
        description: "",
        icon: "star",
        companyId: input.companyId,
        type: "COMPETENCY",
        enum: "USER_DEFINED",
      })
      output.created.push({ skillName: skill.name, microdimId: newEntry.id, microdimName: newEntry.name })
      output.microDimsForPayload.push({ microDimId: newEntry.id, weight: skill.importance })
      continue

    if llmEntry.matchedMicrodimId AND catalogById.has(llmEntry.matchedMicrodimId):
      # Confident match.
      match = catalogById.get(llmEntry.matchedMicrodimId)
      output.mappedToExisting.push({ skillName: skill.name, microdimId: match.id, microdimName: match.name })
      output.microDimsForPayload.push({ microDimId: match.id, weight: skill.importance })
    else:
      # No match (either matchedMicrodimId was null, or LLM returned a hallucinated ID not in the catalog).
      # Create new.
      newEntry = await catalogStore.create({
        name: titleCase(skill.name),
        description: llmEntry.proposedDescription ?? "",
        icon: llmEntry.proposedIcon ?? "star",
        companyId: input.companyId,
        type: "COMPETENCY",
        enum: "USER_DEFINED",
      })
      output.created.push({ skillName: skill.name, microdimId: newEntry.id, microdimName: newEntry.name })
      output.microDimsForPayload.push({ microDimId: newEntry.id, weight: skill.importance })

  return output
```

### Helper functions

```ts
function normalize(name: string): string {
  return name.trim().toLowerCase();
}

function titleCase(name: string): string {
  const trimmed = name.trim();
  return trimmed.replace(/\w\S*/g, (w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase());
}

function clampImportance(v: number | undefined): number {
  if (typeof v !== "number" || Number.isNaN(v)) return 3;
  return Math.max(1, Math.min(5, Math.round(v)));
}

function dedupeSkills(skills: { name: string; importance: number }[]): { name: string; importance: number }[] {
  // Case-insensitive collapse. Multiple inputs for the same skill keep the HIGHEST importance.
  const byKey = new Map<string, { name: string; importance: number }>();
  for (const s of skills) {
    if (!s?.name?.trim()) continue;
    const key = normalize(s.name);
    const existing = byKey.get(key);
    if (!existing || (s.importance ?? 0) > (existing.importance ?? 0)) {
      byKey.set(key, { name: s.name.trim(), importance: clampImportance(s.importance) });
    }
  }
  return Array.from(byKey.values());
}

function buildUserMessage(
  skills: { name: string; importance: number }[],
  catalog: { id: string; name: string; description?: string }[]
): string {
  const skillsBlock = skills.map((s) => `- ${s.name}`).join("\n") || "(none)";
  const catalogBlock = catalog.length > 0
    ? catalog.map((m) => `- ${m.id}: ${m.name}${m.description ? ` — ${m.description}` : ""}`).join("\n")
    : "(no existing microdimensions for this company)";
  return `New skills to reconcile:\n${skillsBlock}\n\nExisting microdimensions for the company:\n${catalogBlock}`;
}
```

### Important behaviors

1. **Pre-LLM dedup happens BEFORE we call the model.** Saves tokens and prevents the LLM from being asked to decide "React" vs "react".
2. **Conservation:** every input skill ends up somewhere — either mapped or created. We never drop a skill silently.
3. **Importance is the recruiter's, not the LLM's.** The LLM never sees importance; reconciliation is purely about identity matching. The recruiter's stated importance becomes the `weight` on the payload entry verbatim.
4. **Order is preserved:** the output's `microDimsForPayload` is in the same order as the input `skills`.

---

## 5. The fuzzy-match logic — what matches what

The LLM does the matching. Here are the rules and examples the prompt gives it.

### Matches (same meaning, different surface form)

| Input skill | Existing catalog entry | Match? |
|---|---|---|
| `"React"` | `"React.js"` | ✅ Yes |
| `"React.js"` | `"ReactJS"` | ✅ Yes |
| `"React"` | `"React (Frontend)"` | ✅ Yes |
| `"TypeScript"` | `"Typescript"` | ✅ Yes (just casing) |
| `"Python (Django)"` | `"Python"` | ✅ Yes (parenthetical narrowing, same core skill) |
| `"Project management"` | `"Project Management"` | ✅ Yes |
| `"k8s"` | `"Kubernetes"` | ✅ Yes (well-known abbreviation) |
| `"PostgreSQL"` | `"Postgres"` | ✅ Yes |
| `"Postgres"` | `"PostgreSQL"` | ✅ Yes (symmetric) |
| `"GraphQL"` | `"Graph QL"` | ✅ Yes |

### NON-matches (related but different)

| Input skill | Existing catalog entry | Match? |
|---|---|---|
| `"TypeScript"` | `"JavaScript"` | ❌ No — related languages, distinct skills |
| `"React"` | `"React Native"` | ❌ No — different platforms |
| `"PostgreSQL"` | `"MySQL"` | ❌ No — both SQL but different products |
| `"Vue"` | `"Vue 3"` | ⚠️ Conservative: NO (a version-specific entry is a deliberate distinction) |
| `"Frontend Development"` | `"React"` | ❌ No — one is a category, the other a specific tech |
| `"Senior Backend"` | `"Backend Development"` | ❌ No — seniority isn't a skill; should never have made it past the chat agent |
| `"AWS"` | `"Amazon Web Services"` | ✅ Yes — different names for the same thing |
| `"AWS"` | `"AWS Lambda"` | ❌ No — Lambda is a specific service |

### When in doubt → null + auto-create

If the LLM has confidence < ~0.7 on a match, it returns `matchedMicrodimId: null`. The orchestrator creates a new USER_DEFINED entry. This is the *correct* failure mode: silently merging two different skills under one ID is much worse than having a near-duplicate that a human admin can clean up later.

---

## 6. LLM prompt (paste verbatim)

**Model:** `claude-sonnet-4-6` (Anthropic) or any high-fidelity JSON-mode model. Avoid the cheapest tier — semantic matching mistakes are silent.
**Temperature:** `0.1`
**Max tokens:** `2000`
**Response format:** `json_object` (strict JSON, no prose, no code fences)

### System prompt

```
You are matching a list of skill names from a new job position to a company's existing microdimensions library.

For each skill, decide if it matches an existing microdimension. A match means the meaning is the same or very close. Examples:

- "React" matches an existing "React.js" or "ReactJS".
- "TypeScript" does NOT match "JavaScript" — they're related, not the same.
- "Python (Django)" matches an existing "Python".
- "Project management" matches an existing "Project Management".
- "k8s" matches an existing "Kubernetes".
- "PostgreSQL" matches an existing "Postgres".
- "AWS" matches an existing "Amazon Web Services" but does NOT match "AWS Lambda" (which is a specific sub-service).
- "Vue" does NOT match an existing "Vue 3" — version-specific entries are deliberate distinctions.

Be conservative. If you are not confident about the match, return null for matchedMicrodimId — the system will auto-create a new microdimension instead, which is the safer fallback. False positives (matching to a wrong microdim) corrupt position data silently; false negatives just create a near-duplicate that an admin can clean up later.

Return ONLY valid JSON in this shape — no prose, no code fences:

{
  "results": [
    {
      "skillName": "<original skill name>",
      "matchedMicrodimId": "<id from the existing list>" | null,
      "confidence": 0.0-1.0,
      "proposedDescription": "<one-sentence description, only when matchedMicrodimId is null>",
      "proposedIcon": "<lucide icon name in lowercase, e.g. 'code', 'briefcase', 'star', only when matchedMicrodimId is null>"
    }
  ]
}

Rules:
- Output exactly one entry per input skill, in the same order as the input.
- "skillName" must be the exact original input text.
- Only set proposedDescription and proposedIcon when matchedMicrodimId is null.
- "confidence" reflects your certainty about the match decision (1.0 = certain, 0.0 = uncertain).
- Output valid JSON. Do not wrap in code fences.
```

### User message (built per call)

```
New skills to reconcile:
- React
- TypeScript
- PostgreSQL
- Docker

Existing microdimensions for the company:
- 6610a1f3c8a5d7001d2a8b91: React.js — A JavaScript library for building user interfaces
- 6610a1f3c8a5d7001d2a8b92: TypeScript — A typed superset of JavaScript
- 6610a1f3c8a5d7001d2a8b93: Python — A general-purpose programming language
- 6610a1f3c8a5d7001d2a8b94: Postgres — Open-source relational database
- 6610a1f3c8a5d7001d2a8b95: Kubernetes — Container orchestration platform
```

### Expected response

```json
{
  "results": [
    {
      "skillName": "React",
      "matchedMicrodimId": "6610a1f3c8a5d7001d2a8b91",
      "confidence": 0.98
    },
    {
      "skillName": "TypeScript",
      "matchedMicrodimId": "6610a1f3c8a5d7001d2a8b92",
      "confidence": 1.0
    },
    {
      "skillName": "PostgreSQL",
      "matchedMicrodimId": "6610a1f3c8a5d7001d2a8b94",
      "confidence": 0.95
    },
    {
      "skillName": "Docker",
      "matchedMicrodimId": null,
      "confidence": 0.3,
      "proposedDescription": "Container platform for packaging and running applications.",
      "proposedIcon": "container"
    }
  ]
}
```

---

## 7. Fallback hierarchy

These are the four safety nets, in order. They make the agent robust against LLM weirdness.

### Fallback 1 — LLM dropped a skill

The LLM is supposed to emit one entry per input skill. Sometimes it skips one (especially with longer lists). When that happens, the orchestrator finds no entry for that skill via `normalize(skillName)` matching and **auto-creates** a USER_DEFINED entry with sensible defaults (`icon: "star"`, empty description).

### Fallback 2 — LLM returned an ID not in the catalog

The LLM may hallucinate an ID. The orchestrator checks `catalogById.has(llmEntry.matchedMicrodimId)`. If false → **auto-create** as if it were `null`.

### Fallback 3 — Auto-create races on duplicate name

If a USER_DEFINED entry with the same name already exists for this company (e.g., because two skills in this same conversation reconciled to the same target, or two near-simultaneous finalizes ran for the same recruiter), the catalog's `create` call may throw a unique-constraint error. The orchestrator catches that and **reuses the existing record** with the same name + companyId.

```ts
try {
  return await catalogStore.create({...});
} catch (err) {
  const existing = await catalogStore.findOne({ name: args.name, companyId });
  if (existing) return existing;
  throw err;  // genuine failure, not a dup race
}
```

### Fallback 4 — Whole LLM call failed

If `gateway.chatJson()` throws (timeout, 5xx, malformed JSON), the orchestrator logs the error, records the failure to the cost-log, and **rethrows**. Finalize fails. The recruiter sees: "Skills reconciliation failed — please retry." The draft is preserved; the recruiter can hit Continue again later.

Do NOT silently auto-create everything in this case — it makes catalog bloat worse and hides real bugs.

---

## 8. Prototype mock for the company catalog

For the prototype, the catalog can be a hard-coded in-memory list plus a Map for new entries. This lets you test the agent end-to-end without a database.

### `prototype/server/catalog-store.ts`

```ts
import { randomUUID } from "node:crypto";

interface Competency {
  id: string;
  name: string;
  description?: string;
  icon?: string;
  type: "COMPETENCY";
  enum: "GLOBAL" | "USER_DEFINED";
  companyId: string | null;   // null for globals
}

// Hard-coded global catalog (built-in skills that every company sees).
// Use ObjectId-shaped IDs so they look real and are 1:1 portable to Mongo.
const GLOBAL_CATALOG: Competency[] = [
  { id: "6610a1f3c8a5d7001d2a8b91", name: "React.js", description: "JavaScript library for building user interfaces", icon: "code", type: "COMPETENCY", enum: "GLOBAL", companyId: null },
  { id: "6610a1f3c8a5d7001d2a8b92", name: "TypeScript", description: "Typed superset of JavaScript", icon: "code", type: "COMPETENCY", enum: "GLOBAL", companyId: null },
  { id: "6610a1f3c8a5d7001d2a8b93", name: "Python", description: "General-purpose programming language", icon: "code", type: "COMPETENCY", enum: "GLOBAL", companyId: null },
  { id: "6610a1f3c8a5d7001d2a8b94", name: "Postgres", description: "Open-source relational database", icon: "database", type: "COMPETENCY", enum: "GLOBAL", companyId: null },
  { id: "6610a1f3c8a5d7001d2a8b95", name: "Kubernetes", description: "Container orchestration platform", icon: "box", type: "COMPETENCY", enum: "GLOBAL", companyId: null },
  { id: "6610a1f3c8a5d7001d2a8b96", name: "Node.js", description: "JavaScript runtime for backend services", icon: "code", type: "COMPETENCY", enum: "GLOBAL", companyId: null },
  { id: "6610a1f3c8a5d7001d2a8b97", name: "AWS", description: "Amazon Web Services cloud platform", icon: "cloud", type: "COMPETENCY", enum: "GLOBAL", companyId: null },
  { id: "6610a1f3c8a5d7001d2a8b98", name: "Project Management", description: "Planning, organizing, and overseeing project execution", icon: "briefcase", type: "COMPETENCY", enum: "GLOBAL", companyId: null },
];

const USER_DEFINED: Competency[] = [];

export const catalogStore = {
  async listForCompany(companyId: string): Promise<Competency[]> {
    return [
      ...GLOBAL_CATALOG,
      ...USER_DEFINED.filter((c) => c.companyId === companyId),
    ];
  },

  async create(input: {
    name: string;
    description?: string;
    icon?: string;
    companyId: string;
  }): Promise<Competency> {
    // Duplicate-name guard scoped to this company.
    const existing = USER_DEFINED.find(
      (c) => c.companyId === input.companyId && c.name.toLowerCase() === input.name.toLowerCase(),
    );
    if (existing) return existing;

    const created: Competency = {
      id: makeObjectIdLike(),
      name: input.name,
      description: input.description ?? "",
      icon: input.icon ?? "star",
      type: "COMPETENCY",
      enum: "USER_DEFINED",
      companyId: input.companyId,
    };
    USER_DEFINED.push(created);
    return created;
  },

  async findOne(filter: { name: string; companyId: string }): Promise<Competency | null> {
    return (
      USER_DEFINED.find((c) => c.companyId === filter.companyId && c.name === filter.name) ?? null
    );
  },

  // Test helper: reset state between tests.
  __reset() {
    USER_DEFINED.length = 0;
  },
};

function makeObjectIdLike(): string {
  // 24 hex chars, matches Mongo ObjectId shape for clean port-back.
  return randomUUID().replace(/-/g, "").slice(0, 24);
}
```

That's enough catalog infrastructure for all prototype scenarios. To swap for a real DB later, replace `catalogStore` with a Mongoose-backed adapter (signatures stay identical).

---

## 9. Test scenarios

Place at `prototype/tests/scenarios/competency-agent.json`. Run them through the full reconcile pipeline.

### Scenario 1 — All match existing

```json
{
  "name": "all-match-existing",
  "input": {
    "skills": [
      { "name": "React", "importance": 5 },
      { "name": "TypeScript", "importance": 4 },
      { "name": "Postgres", "importance": 3 }
    ],
    "companyId": "test-company-1",
    "userId": "test-user-1"
  },
  "expectedOutput": {
    "mappedToExisting": [
      { "skillName": "React",      "microdimName": "React.js" },
      { "skillName": "TypeScript", "microdimName": "TypeScript" },
      { "skillName": "Postgres",   "microdimName": "Postgres" }
    ],
    "created": [],
    "microDimsForPayload": [
      { "weight": 5 }, { "weight": 4 }, { "weight": 3 }
    ]
  }
}
```

Assertion notes:
- `microDimsForPayload` weights are exactly the input importances.
- `created` array is empty.
- IDs are not asserted directly (they're catalog-specific) but `microdimName` must match.

### Scenario 2 — Mixed match + create

```json
{
  "name": "mixed-match-and-create",
  "input": {
    "skills": [
      { "name": "React", "importance": 5 },
      { "name": "Svelte", "importance": 3 },
      { "name": "k8s", "importance": 4 }
    ]
  },
  "expectations": {
    "mappedToExisting": ["React → React.js", "k8s → Kubernetes"],
    "created": ["Svelte"]
  }
}
```

### Scenario 3 — Case-insensitive dedup

```json
{
  "name": "case-insensitive-dedup",
  "input": {
    "skills": [
      { "name": "react", "importance": 3 },
      { "name": "REACT", "importance": 5 },
      { "name": "React", "importance": 2 }
    ]
  },
  "expectations": {
    "outputLength": 1,
    "mappedToExisting": ["one entry, weight = 5 (the max)"],
    "created": []
  }
}
```

### Scenario 4 — Empty input

```json
{
  "name": "empty-input",
  "input": { "skills": [] },
  "expectedOutput": {
    "mappedToExisting": [],
    "created": [],
    "microDimsForPayload": []
  }
}
```

### Scenario 5 — Whitespace-only skill

```json
{
  "name": "whitespace-skill",
  "input": {
    "skills": [
      { "name": "  ", "importance": 3 },
      { "name": "React", "importance": 5 }
    ]
  },
  "expectations": {
    "outputLength": 1,
    "mappedToExisting": ["React → React.js"]
  }
}
```

### Scenario 6 — LLM returns hallucinated ID

Set up: stub the LLM call to return `matchedMicrodimId: "nonexistent-id-12345"` for one skill.

```json
{
  "name": "llm-hallucinated-id",
  "input": {
    "skills": [{ "name": "React", "importance": 5 }]
  },
  "stubbedLlmResponse": {
    "results": [
      { "skillName": "React", "matchedMicrodimId": "nonexistent-id-12345", "confidence": 0.9 }
    ]
  },
  "expectations": {
    "mappedToExisting": [],
    "created": ["React → React (auto-created because ID not in catalog)"]
  }
}
```

### Scenario 7 — LLM drops a skill

Stub the LLM to return only 2 entries for 3 input skills.

```json
{
  "name": "llm-drops-skill",
  "input": {
    "skills": [
      { "name": "React", "importance": 5 },
      { "name": "TypeScript", "importance": 4 },
      { "name": "Rust", "importance": 3 }
    ]
  },
  "stubbedLlmResponse": {
    "results": [
      { "skillName": "React", "matchedMicrodimId": "6610a1f3c8a5d7001d2a8b91", "confidence": 1 },
      { "skillName": "TypeScript", "matchedMicrodimId": "6610a1f3c8a5d7001d2a8b92", "confidence": 1 }
    ]
  },
  "expectations": {
    "outputLength": 3,
    "rustHandling": "Rust still gets created with icon='star', description=''"
  }
}
```

### Scenario 8 — Duplicate-name race on auto-create

Set up: pre-seed USER_DEFINED with `"Rust"` for this company, then run reconcile with `"Rust"` as input and have the LLM return `null` for it.

```json
{
  "name": "duplicate-name-race",
  "preSeed": [
    { "name": "Rust", "companyId": "test-company-1", "enum": "USER_DEFINED" }
  ],
  "input": { "skills": [{ "name": "Rust", "importance": 4 }] },
  "expectations": {
    "outputLength": 1,
    "no_new_record_created": true,
    "reusedExisting": true
  }
}
```

### Scenario 9 — Conservative LLM (low confidence)

Stub LLM with `confidence: 0.4` and `matchedMicrodimId: null` for "React" even though it could've matched.

```json
{
  "name": "conservative-llm",
  "input": { "skills": [{ "name": "React", "importance": 5 }] },
  "stubbedLlmResponse": {
    "results": [
      {
        "skillName": "React",
        "matchedMicrodimId": null,
        "confidence": 0.4,
        "proposedDescription": "Frontend JavaScript framework",
        "proposedIcon": "code"
      }
    ]
  },
  "expectations": {
    "created": ["React → uses proposedDescription + proposedIcon"],
    "comment": "Conservative wins. Better a duplicate than a wrong merge."
  }
}
```

---

## 10. Adapter to ZenHire production

The prototype's `catalogStore` interface is intentionally shaped like ZenHire's `MicrodimensionsService` and `MicrodimensionsModel`. Porting:

| Prototype | ZenHire |
|---|---|
| `catalogStore.listForCompany(cid)` | `microdimsModel.search({ companyId })` |
| `catalogStore.create({...})` | `microdimsService.create({ ..., type: MicroDimensionType.COMPETENCY, enum: MicroDimensionEnum.USER_DEFINED, protected: false, required: false })` |
| `catalogStore.findOne({ name, companyId })` | `microdimsModel.findOne({ name, companyId })` |

Replace the imports, swap string IDs for `mongoose.Types.ObjectId` where the downstream service wants them. The core algorithm — dedup, LLM call, fallbacks — moves verbatim.

The output's `microDimsForPayload` already matches ZenHire's `WeightedMicroDims` shape (`{ microDimId, weight }`). Drop straight into `CreatePositionDto.microDims`.

---

## Appendix — Why not just embedding-based matching?

Worth being explicit on this since it's a tempting alternative:

- **Embedding similarity** (vectorize the skill string + each catalog name, pick top-k by cosine similarity) feels cleaner and is cheaper at scale.
- **It fails on the cases that matter most:** "TypeScript" vs "JavaScript" are semantically very close in embedding space (both are JS-family languages), but the agent must say NO. An LLM with a system prompt explaining the conservative rule handles this naturally; cosine similarity does not.
- **Cost is not a problem at our scale:** Reconciliation runs once per position, not per chat turn. ~$0.02 per call × dozens of positions per company per month is irrelevant against the cost of catalog corruption.
- **Hybrid (embedding + LLM verify) is worth considering later** if call volume ever 10x's, but it's overengineering for V1. Stick with single LLM call.

— end of doc —
