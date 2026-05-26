# Position-Creation Chat Wizard — Product & Technical Spec

**Status:** Ready to build
**Spec owner:** Kristina Jovanovic (ZenHire)
**Last updated:** 2026-05-13
**Target:** Standalone prototype — designed to be portable into ZenHire's main app later via a documented adapter.

> **How to use this document.** Paste the whole file into your coding agent. The agent should be able to build the entire feature from this spec alone, including prompts, schemas, agent wiring, acceptance tests, and the eval harness. No prior ZenHire context is required.

---

## Table of contents

1. [Product brief](#1-product-brief)
2. [User story](#2-user-story)
3. [Glossary](#3-glossary)
4. [End-to-end flow](#4-end-to-end-flow)
5. [Multi-agent architecture](#5-multi-agent-architecture)
6. [State model](#6-state-model)
7. [Final output JSON — canonical schema](#7-final-output-json--canonical-schema)
8. [Right-panel view shape](#8-right-panel-view-shape)
9. [Agent 1 — Chat Agent prompt](#9-agent-1--chat-agent-prompt)
10. [Agent 2 — Final-JSON Extractor Agent prompt](#10-agent-2--final-json-extractor-agent-prompt)
11. [Agent 3 — Right-Panel Extractor Agent prompt](#11-agent-3--right-panel-extractor-agent-prompt)
12. [Manual-edit feedback loop](#12-manual-edit-feedback-loop)
13. [Acceptance criteria (Gherkin)](#13-acceptance-criteria-gherkin)
14. [Test plan](#14-test-plan)
15. [Sample transcripts](#15-sample-transcripts)
16. [Edge cases](#16-edge-cases)
17. [Non-goals](#17-non-goals)
18. [Adapter to ZenHire production](#18-adapter-to-zenhire-production)

---

## 1. Product brief

### What

A chat-first AI wizard that replaces a traditional 8-step form for creating a job position. The recruiter has a 60–90 second conversation; the system produces a fully-structured `Position` JSON payload ready to submit to a hiring platform's `POST /positions` endpoint.

### Why

- **Speed:** Recruiters set up positions in 60–90 seconds instead of 4–6 minutes.
- **Quality:** AI extracts and normalizes fields the recruiter forgot to fill in or expressed informally ("just one hire" → `hiringLimit: 1`).
- **Confidence:** A right-hand panel shows extracted fields live, with clear "still missing" indicators in red, so the recruiter can verify before submitting.
- **Editability:** Every extracted field is editable inline via the right panel, so when the AI mis-classifies something the recruiter can fix it directly (and the AI is told about the correction).

### What "done" looks like

- The recruiter can finish a position in 7±2 chat turns.
- 100% of required fields are filled before the "Continue" button enables.
- The recruiter never sees raw JSON, "[object Object]", or leaked agent metadata.
- The recruiter can either tap quick-reply chips or type freely; both produce equivalent results.
- For multi-pick fields (skills, licenses, industries, benefits), the chips render as toggleable with a Done button — not single-tap.
- Manual edits via the right panel are reflected in subsequent agent turns ("we noticed you set name=X; we won't ask about it again").

---

## 2. User story

> **As a recruiter, I want to chat with an AI agent that asks me 7 short questions about a role I'm hiring for, so that I can create a fully-defined job position in under 2 minutes without learning a form's field layout.**

### Acceptance hint

A recruiter typing the following sequence:

```
"I need a senior backend developer"
"Just one"
"Full-time"
"Remote"
"Berlin, Germany"
"Tech / SaaS"
"TypeScript, Node.js, PostgreSQL"
```

should result in a final JSON payload with all 7 required fields filled and matching the [canonical schema](#7-final-output-json--canonical-schema).

---

## 3. Glossary

| Term | Meaning |
|---|---|
| **Required field** | One of: `name`, `hiringLimit`, `employmentType`, `workingFrom`, `location`, `industry`, `skills`. The Continue button is disabled until all 7 are filled. |
| **Optional field** | Everything else: `salary`, `code`, `jobSummary`, `keyResponsibilities`, `benefits`, `requirements.*`. The agent only asks about these AFTER required fields are filled. |
| **Turn** | One user message + one assistant response (text + chips + extracted-field updates). |
| **Draft** | The in-progress position state. Identified by `draftId`. Persisted server-side. |
| **Quick reply chip** | A tappable button below an assistant message offering pre-suggested answers. Can be single-pick (one tap = send) or multi-pick (toggleable, with a Done button). |
| **Right panel** | The fixed sidebar that shows extracted fields as pills (chip-style display items). Each pill is clickable to open an inline edit modal. |
| **Manual edit** | A direct change to a field via the right panel (bypassing the chat). |
| **Finalize** | The action of submitting the completed draft → produces the final JSON via Agent 2. |
| **Reconciliation** | Mapping `skills` strings → existing skill entities (organization-scoped) in the host system. Out of scope for the prototype; mock with pass-through. |

---

## 4. End-to-end flow

Five phases. Each phase is decoupled enough to ship/test independently.

### Phase 1 — Setup picker (entry point)

The recruiter lands at `/create-position`. They see three options:

- **Chat with AI** (default focused) — opens an empty chat surface.
- **Use predefined template** — opens a template picker; selection pre-fills a draft, then transitions to chat.
- **Upload or paste JD** — opens an upload/paste dialog; submission pre-fills a draft, then transitions to chat.

For the **prototype V1**: implement only "Chat with AI". Template and JD-upload are listed under [edge cases](#16-edge-cases) and can be added in V2.

### Phase 2 — Entry to chat

When chat mode is selected, the UI shows:

```
+-------------------------------------------------+----------------------+
|  💬 Empty chat surface                          | Extraction Progress  |
|     "Start by telling me about the role…"       |  0%                  |
|                                                 |                      |
|     [ textarea ]                          [ ↑ ] |  ● Role Basics       |
|                                                 |    Job title: ❌      |
|                                                 |    How many: ❌       |
|                                                 |    Code: —           |
|                                                 |    Salary: —         |
|                                                 |  ● Location & Type   |
|                                                 |    Type: ❌           |
|                                                 |    From: ❌           |
|                                                 |    Location: ❌       |
|                                                 |    Industry: ❌       |
|                                                 |  ○ Experience        |
|                                                 |  ○ Education         |
|                                                 |  ○ Licenses          |
|                                                 |  ● Skills            |
|                                                 |    Skills: ❌         |
|                                                 |                      |
|                                                 |  [ Continue →    ]   |
|                                                 |   (disabled)         |
+-------------------------------------------------+----------------------+
```

Visual rules:
- Red pill background + ❌ for required-but-empty.
- Green pill background + ✓ for filled.
- Grey/dashed for optional-but-empty.
- Section dot: red if any required field in that section is missing; green if all in that section are filled; amber if some required filled.

### Phase 3 — Conversation loop (per turn)

```
                                 ┌──────────┐
        ┌──────────────────────┤  USER     │
        │ types message          └──────────┘
        ▼
┌──────────────────┐    SSE     ┌──────────────────┐
│  CHAT AGENT      │◄──stream───┤  ORCHESTRATOR    │
│  (Agent 1)       │            │  server-side     │
└────────┬─────────┘            └────────┬─────────┘
         │ produces:                       │
         │  - assistant text               │
         │  - quickReplies + mode          │
         │  - nextField hint               ▼
         │                       ┌──────────────────┐
         │                       │ PANEL AGENT      │
         │                       │ (Agent 3)        │
         │                       │ runs AFTER chat  │
         │                       │ agent finishes   │
         │                       │ for this turn.   │
         │                       └────────┬─────────┘
         │                                │ emits:
         │                                │  - updated extractedFields
         │                                │  - completionPercentage
         │                                │  - isComplete (advisory)
         ▼                                ▼
       ┌──────────────────────────────────────┐
       │  UI: render bubble + chips + pills   │
       └──────────────────────────────────────┘
```

**Per turn** (chat mode, V1 prototype):
1. UI sends `POST /chat { draftId, userMessage }` with SSE response.
2. Orchestrator persists the user message into `chatHistory`.
3. Orchestrator builds the state recap (see [§12](#12-manual-edit-feedback-loop)) and calls **Agent 1 (Chat)** with: system prompt + state recap + chatHistory.
4. Agent 1 streams `text-delta` events; orchestrator forwards them as SSE `delta` events.
5. Agent 1 also emits a tool call carrying `quickReplies` + `quickRepliesMode` + `nextField`. Orchestrator buffers these.
6. When Agent 1 finishes its turn, orchestrator persists the assistant message + chip metadata into `chatHistory`.
7. Orchestrator calls **Agent 3 (Panel)** with: panel system prompt + full chatHistory + lastManualEdit info.
8. Agent 3 returns updated `extractedFields` + `completionPercentage`.
9. Orchestrator merges the update into the draft and emits an SSE `meta` event with: `quickReplies, quickRepliesMode, extractedFields, completionPercentage, isComplete`.
10. UI updates the chat bubble's chip set and the right panel.

### Phase 4 — Finalize gate

The Continue button enables only when ALL 7 required fields are filled (server-checked, not just Agent 3's advisory `isComplete`).

When the recruiter clicks Continue:

1. UI opens a **confirmation modal** showing every captured field as a readable summary ("Title: Senior Backend Developer", "Location: Berlin, Germany", etc.) with two buttons:
   - **Skip and go back** — closes modal, returns to chat (no API call).
   - **Confirm & Create** — calls `POST /finalize`.
2. Server runs **Agent 2 (Final Extractor)** with: extractor system prompt + full chatHistory + current extractedFields.
3. Agent 2 emits the canonical JSON.
4. Server validates the JSON against the schema (deterministic — see [§7](#7-final-output-json--canonical-schema)).
5. If invalid → return error to UI ("Some fields didn't validate — please check {fields}"); modal stays open.
6. If valid → server submits to host system's `POST /positions` (in prototype: write to local file or echo response).
7. Server returns `{ positionId, finalJson }` to UI.

### Phase 5 — Post-creation

- Toast: "Position created — matched N existing skills, added M new ones." (skill reconciliation is mocked in prototype).
- Navigate to `/positions/{positionId}` (or for prototype: show the final JSON in a code block).

---

## 5. Multi-agent architecture

The wizard uses **three distinct agents**, each with its own system prompt, model, and call site. They never call each other directly; the orchestrator coordinates.

### System overview

```mermaid
flowchart TB
    UI[React UI]
    Orch[Orchestrator<br/>server-side]
    Draft[(Draft Store<br/>in-memory or DB)]
    A1[Agent 1<br/>CHAT<br/>gpt-4.1 streaming]
    A2[Agent 2<br/>FINAL EXTRACTOR<br/>claude-sonnet-4-6]
    A3[Agent 3<br/>PANEL EXTRACTOR<br/>gpt-4o-mini or haiku]

    UI -- chat msg --> Orch
    UI -- finalize --> Orch
    UI -- pill edit --> Orch

    Orch <--> Draft
    Orch -- per turn --> A1
    Orch -- per turn AFTER A1 --> A3
    Orch -- once on finalize --> A2

    A1 -- stream text+chips --> Orch
    A3 -- extractedFields update --> Orch
    A2 -- canonical JSON --> Orch
```

### Agents in one sentence each

| Agent | When it runs | Input | Output | Model recommendation | Why this model |
|---|---|---|---|---|---|
| **Agent 1 — Chat** | Every user turn (streaming) | system prompt + state recap + chatHistory | Streaming text + (tool call: quickReplies, quickRepliesMode, nextField) | `gpt-4.1` (or any OpenAI-compatible streaming model with strong tool-use) | Streaming-native, fast, great at following structured tool schemas. |
| **Agent 2 — Final Extractor** | Once, at finalize | system prompt + chatHistory + extractedFields | One JSON object matching the [canonical schema](#7-final-output-json--canonical-schema). No prose, no streaming. | `claude-sonnet-4-6` (or any high-fidelity JSON-mode model) | Best at producing strict, schema-compliant JSON from messy conversation input. Cost is paid once per position. |
| **Agent 3 — Panel Extractor** | Every user turn (after Agent 1 settles) | system prompt + chatHistory + lastManualEdit | `extractedFields` patch + `completionPercentage` + `isComplete` (advisory). | `gpt-4o-mini` or `claude-haiku-4-5` | Runs every turn, must be cheap and fast. Output is a "rolling view" for the right panel; final correctness is Agent 2's job. |

### Why three agents instead of one

- **Separation of concerns:** Agent 1 doesn't carry the schema — it only chats and emits hints. Agent 3 doesn't carry conversational tone — it only extracts. Easier to iterate prompts independently without regressions.
- **Different fidelity tiers:** Per-turn extraction (Agent 3) can tolerate small errors because Agent 2 does a fresh canonical pass at finalize. This lets us use cheap models per turn.
- **Resilient to mistakes:** If Agent 3 mis-classifies "remote" as `employmentType` instead of `workingFrom`, the right panel briefly shows it wrong; Agent 2 fixes it at finalize because it sees the full conversation context.

### Call cost per position (typical)

For a 7-turn conversation:

| Agent | Calls | Model | Approx tokens/call | Cost estimate |
|---|---|---|---|---|
| Agent 1 (Chat) | 7 | gpt-4.1 | ~800 prompt + 200 completion | ~$0.035 |
| Agent 3 (Panel) | 7 | gpt-4o-mini | ~1200 prompt + 200 completion | ~$0.004 |
| Agent 2 (Final) | 1 | claude-sonnet-4-6 | ~2000 prompt + 1000 completion | ~$0.024 |
| **Total** | **15** | | | **~$0.06 / position** |

Tune to your budget by swapping Agent 1 down to gpt-4o-mini if needed.

---

## 6. State model

### `DraftState`

The single source of truth for an in-progress position. Stored server-side, keyed by `draftId`.

```ts
interface DraftState {
  draftId: string;                  // ObjectId or UUID, doesn't matter for prototype
  userId: string;                   // forwards through to POST /positions; not used in conversation
  companyId: string | null;
  mode: "chat" | "upload" | "template";

  chatHistory: ChatMessage[];
  extractedFields: PartialPosition; // see §7
  completionPercentage: number;     // 0..100, computed server-side
  isComplete: boolean;              // server-computed: every required field is filled

  totalLlmCostCents: number;        // optional, useful for cost cap
  lastManualEdit?: {                // populated when user edits via right panel
    field: string;                  // dot-path e.g. "requirements.workExperience"
    newValue: unknown;
    timestamp: string;              // ISO
  };

  createdAt: string;
  updatedAt: string;
}

interface ChatMessage {
  role: "user" | "assistant";
  content: string;                  // plain text only — never tool-call payloads
  quickReplies?: string[];          // only on assistant messages
  quickRepliesMode?: "single" | "multi";
  timestamp: string;
}
```

### Why server-side?

Persisting to a server-side store (file, sqlite, redis, mongo — doesn't matter for prototype) ensures:
- The recruiter can refresh the page mid-flow without losing state.
- The orchestrator can resume from a known state if the SSE stream drops.
- Agent 2 at finalize sees an authoritative state — not a hopeful localStorage blob.

For the prototype: in-memory `Map<draftId, DraftState>` is fine, but please add a `--persist <file.json>` flag for testability.

### Required-field logic (single source of truth)

```ts
const REQUIRED_FIELDS = [
  "name",
  "hiringLimit",
  "employmentType",
  "workingFrom",
  "location",
  "industry",
  "skills",
] as const;

function isFilled(v: unknown): boolean {
  if (v === undefined || v === null) return false;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === "string") return v.trim().length > 0;
  if (typeof v === "object") return Object.keys(v as Record<string, unknown>).length > 0;
  return true;
}

function computeCompletion(fields: PartialPosition): { percentage: number; isComplete: boolean } {
  const filled = REQUIRED_FIELDS.filter((k) => isFilled((fields as Record<string, unknown>)[k]));
  return {
    percentage: Math.round((filled.length / REQUIRED_FIELDS.length) * 100),
    isComplete: filled.length === REQUIRED_FIELDS.length,
  };
}
```

The server runs this on every turn AFTER Agent 3 has produced its update. **Never trust** Agent 3's `isComplete` claim directly — always recompute server-side.

---

## 7. Final output JSON — canonical schema

This is the **exact** JSON shape Agent 2 must produce. It mirrors the legacy ZenHire `POST /positions` body 1:1 so the prototype output is drop-in compatible.

### Top-level shape

```json
{
  "name": "Senior Frontend Developer",
  "hiringLimit": 1,
  "employmentType": "full-time",
  "workingFrom": "remote",
  "location": "Berlin, Germany",
  "industry": "Tech",
  "code": "FE-2026-01",
  "defaultCountryCallingCode": "+49",
  "defaultLanguage": "en",
  "companyLocationId": null,
  "isJobDescriptionUpdated": false,
  "salary": {
    "from": 60000,
    "to": 80000,
    "currency": "EUR",
    "period": "year",
    "salaryType": "gross",
    "public": false
  },
  "skills": [
    { "name": "React", "importance": 5 },
    { "name": "TypeScript", "importance": 4 },
    { "name": "PostgreSQL", "importance": 3 }
  ],
  "jobSummary": "We're hiring a senior frontend engineer to ship our hiring platform's React UI…",
  "keyResponsibilities": "- Own the React + Redux UI for the hiring flow editor\n- Pair with backend on the chat-first wizard…",
  "benefits": "Equity, fully remote, learning budget…",
  "jobDescription": null,
  "requirements": {
    "education": {
      "level": "bachelor",
      "fieldOfStudy": "Computer Science",
      "importance": 3
    },
    "workExperience": {
      "from": 5,
      "to": 10,
      "transferableSkills": true,
      "importance": 4
    },
    "licenses": {
      "licenses": ["AWS Certified"],
      "importance": 2
    },
    "industryExperience": {
      "industries": ["SaaS", "Fintech"],
      "importance": 3
    },
    "ambition": {
      "isEnabled": false,
      "importance": 1
    }
  }
}
```

### Field-by-field constraints

All required fields MUST be present in valid output. Optional fields are emitted ONLY if the chat captured them (do not invent).

#### Top-level required

| Field | Type | Allowed values | Notes |
|---|---|---|---|
| `name` | string | non-empty, 1–120 chars | Job title including seniority. "Senior Frontend Developer". Never bare "developer". |
| `hiringLimit` | integer | ≥ 1 | "Just one" → 1. "A few" → ask for a number, never default. |
| `employmentType` | string | exactly one of `"full-time" \| "part-time" \| "contract" \| "temporary" \| "internship"` | Lowercase with hyphen. |
| `workingFrom` | string | exactly one of `"on-site" \| "remote" \| "hybrid"` | Lowercase with hyphen. |
| `location` | string | non-empty | City, or city + country. Free-form. |
| `industry` | string | non-empty | Free-form. "Tech", "Healthcare", "Finance / SaaS", etc. |
| `skills` | array | non-empty | Each item: `{ name: string, importance: 1–5 }`. Default importance = 3. |

#### Top-level optional / defaults

| Field | Type | Default | Notes |
|---|---|---|---|
| `code` | string | omit | Internal job code if mentioned. |
| `defaultCountryCallingCode` | string | omit | Pre-populated from company on draft create; included verbatim in final JSON. |
| `defaultLanguage` | string | `"en"` | Always emit. Default to `"en"` unless conversation states otherwise. |
| `companyLocationId` | string \| null | `null` | Not asked about in chat; left null for prototype. |
| `isJobDescriptionUpdated` | boolean | `false` | Always emit. The host system uses this to decide whether to auto-regenerate. |
| `salary` | object | omit | See nested constraints below. If even one sub-field is present, the whole object is emitted with sensible defaults. |
| `jobSummary` | string | omit | Short overview (1–3 sentences). |
| `keyResponsibilities` | string | omit | Bullet list or paragraph. |
| `benefits` | string | omit | Plain text. |
| `jobDescription` | string \| null | `null` | Set only if user pasted a full JD (upload/paste path); chat-only path leaves null. |

#### `salary` (optional object)

```json
{
  "from": 60000,         // optional, number
  "to": 80000,           // optional, number
  "currency": "EUR",     // optional, ISO 4217 (3-letter uppercase)
  "period": "year",      // exactly one of "hour" | "day" | "month" | "year"
  "salaryType": "gross", // exactly one of "net" | "gross". Default "gross".
  "public": false        // default false. Never set to true unless explicitly requested.
}
```

If salary is mentioned at all, emit the object with `public: false` and `salaryType: "gross"` by default. If only a single number is mentioned, set both `from` and `to` to it.

#### `skills` (required array)

```json
[
  { "name": "React", "importance": 5 },
  { "name": "TypeScript", "importance": 4 }
]
```

- `importance` semantics (1–5): `1` = nice-to-have, `3` = standard required, `5` = must-have / blocker.
- Default importance = `3` unless the user says "must have" → `5` or "nice to have" → `2`.
- If the user lists skills comma-separated, emit one object per skill.
- Skill names: title-cased, common phrasing. "react" → "React", "typescript" → "TypeScript", "node" → "Node.js".

#### `requirements` (optional nested object)

All sub-blocks are independently optional. The `ambition` sub-block is always emitted with `{ isEnabled: false, importance: 1 }` as a default (legacy ZenHire compat).

##### `requirements.education`

```json
{
  "level": "bachelor",        // optional: "high-school" | "bachelor" | "master" | "phd"
  "fieldOfStudy": "Computer Science",  // optional
  "importance": 3             // 1–5, default 3
}
```

##### `requirements.workExperience`

```json
{
  "from": 5,                  // optional, number ≥ 0
  "to": 10,                   // optional, number ≥ from
  "transferableSkills": true, // boolean. Default false. true if user said "transferable", "from other industries", etc.
  "importance": 4             // 1–5, default 3
}
```

If the user says "5 years": emit `from: 5` only. If "5 to 10": emit both. If "at least 5": emit `from: 5`.

##### `requirements.licenses`

```json
{
  "licenses": ["AWS Certified", "Driving license B"],  // array of strings
  "importance": 2
}
```

##### `requirements.industryExperience`

```json
{
  "industries": ["SaaS", "Fintech"],
  "importance": 3
}
```

##### `requirements.ambition` (always emit)

```json
{
  "isEnabled": false,
  "importance": 1
}
```

The wizard never asks about ambition (legacy field). Always emit the default.

### Forbidden shape mistakes

These are the patterns Agent 2 (and Agent 3) must NOT produce:

| Wrong | Right |
|---|---|
| `"experienceYears": { "from": 5 }` at top level | `"requirements": { "workExperience": { "from": 5 } }` |
| `"education": { "level": "bachelor" }` at top level | `"requirements": { "education": { "level": "bachelor" } }` |
| `"licenses": ["AWS"]` at top level | `"requirements": { "licenses": { "licenses": ["AWS"] } }` |
| `"ambition"` field added by the wizard's chat | Always default — never asked about |
| `"skills": ["React", "TypeScript"]` (strings) | `"skills": [{ "name": "React", "importance": 5 }]` (objects) |
| `"hiringLimit": "1"` (string) | `"hiringLimit": 1` (integer) |
| `"employmentType": "Full-time"` (Title Case) | `"employmentType": "full-time"` (lowercase with hyphen) |
| `"salary": { "from": 60000 }` (no period) | `"salary": { "from": 60000, "period": "year", "public": false, "salaryType": "gross" }` |

### JSON Schema (validator-ready)

This is the schema you wire into your test harness. Place at `prototype/schemas/position-output.schema.json`:

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "title": "PositionOutput",
  "type": "object",
  "required": ["name", "hiringLimit", "employmentType", "workingFrom", "location", "industry", "skills"],
  "additionalProperties": true,
  "properties": {
    "name": { "type": "string", "minLength": 1, "maxLength": 120 },
    "hiringLimit": { "type": "integer", "minimum": 1 },
    "employmentType": {
      "type": "string",
      "enum": ["full-time", "part-time", "contract", "temporary", "internship"]
    },
    "workingFrom": {
      "type": "string",
      "enum": ["on-site", "remote", "hybrid"]
    },
    "location": { "type": "string", "minLength": 1 },
    "industry": { "type": "string", "minLength": 1 },
    "code": { "type": ["string", "null"] },
    "defaultCountryCallingCode": { "type": ["string", "null"] },
    "defaultLanguage": { "type": "string", "default": "en" },
    "companyLocationId": { "type": ["string", "null"], "default": null },
    "isJobDescriptionUpdated": { "type": "boolean", "default": false },
    "salary": {
      "type": "object",
      "properties": {
        "from": { "type": "number" },
        "to": { "type": "number" },
        "currency": { "type": "string", "pattern": "^[A-Z]{3}$" },
        "period": { "type": "string", "enum": ["hour", "day", "month", "year"] },
        "salaryType": { "type": "string", "enum": ["net", "gross"] },
        "public": { "type": "boolean" }
      }
    },
    "skills": {
      "type": "array",
      "minItems": 1,
      "items": {
        "type": "object",
        "required": ["name", "importance"],
        "properties": {
          "name": { "type": "string", "minLength": 1 },
          "importance": { "type": "integer", "minimum": 1, "maximum": 5 }
        }
      }
    },
    "jobSummary": { "type": ["string", "null"] },
    "keyResponsibilities": { "type": ["string", "null"] },
    "benefits": { "type": ["string", "null"] },
    "jobDescription": { "type": ["string", "null"] },
    "requirements": {
      "type": "object",
      "properties": {
        "education": {
          "type": "object",
          "properties": {
            "level": { "type": "string", "enum": ["high-school", "bachelor", "master", "phd"] },
            "fieldOfStudy": { "type": "string" },
            "importance": { "type": "integer", "minimum": 1, "maximum": 5 }
          }
        },
        "workExperience": {
          "type": "object",
          "properties": {
            "from": { "type": "number", "minimum": 0 },
            "to": { "type": "number", "minimum": 0 },
            "transferableSkills": { "type": "boolean" },
            "importance": { "type": "integer", "minimum": 1, "maximum": 5 }
          }
        },
        "licenses": {
          "type": "object",
          "properties": {
            "licenses": { "type": "array", "items": { "type": "string" } },
            "importance": { "type": "integer", "minimum": 1, "maximum": 5 }
          }
        },
        "industryExperience": {
          "type": "object",
          "properties": {
            "industries": { "type": "array", "items": { "type": "string" } },
            "importance": { "type": "integer", "minimum": 1, "maximum": 5 }
          }
        },
        "ambition": {
          "type": "object",
          "properties": {
            "isEnabled": { "type": "boolean" },
            "importance": { "type": "integer", "minimum": 1, "maximum": 5 }
          }
        }
      }
    }
  }
}
```

---

## 8. Right-panel view shape

The right panel renders pills grouped into sections. The data shape is **the same as `extractedFields`** but consumed via projection helpers (UI code). No separate schema needed.

### Visual structure

```
SECTIONS = [
  {
    title: "Role Basics",
    pills: [
      { path: "name",         label: "Job title",    required: true },
      { path: "hiringLimit",  label: "How many",     required: true },
      { path: "code",         label: "Internal code", required: false },
      { path: "salary",       label: "Salary",        required: false }
    ]
  },
  {
    title: "Location & Type",
    pills: [
      { path: "employmentType", label: "Type",        required: true },
      { path: "workingFrom",    label: "Working from", required: true },
      { path: "location",       label: "Location",    required: true },
      { path: "industry",       label: "Industry",    required: true }
    ]
  },
  {
    title: "Experience",
    pills: [{ path: "requirements.workExperience", label: "Years of experience", required: false }]
  },
  {
    title: "Education",
    pills: [{ path: "requirements.education", label: "Education", required: false }]
  },
  {
    title: "Licenses & Certs",
    pills: [{ path: "requirements.licenses", label: "Licenses", required: false }]
  },
  {
    title: "Industry Experience",
    pills: [{ path: "requirements.industryExperience", label: "Industry experience", required: false }]
  },
  {
    title: "Skills / Competencies",
    pills: [{ path: "skills", label: "Skills", required: true }]
  },
  {
    title: "Job Description",
    pills: [
      { path: "jobSummary",          label: "Summary",          required: false },
      { path: "keyResponsibilities", label: "Responsibilities", required: false },
      { path: "benefits",            label: "Benefits",         required: false }
    ]
  }
]
```

### Pill rendering rules

| State | Visual |
|---|---|
| **Filled** | green-50 background, emerald-700 text, ✓ left of label, value after colon: `Job title: Senior Frontend Developer` |
| **Empty, required** | red-50 background, red-700 text, label + colon + "missing": `Job title: missing` |
| **Empty, optional** | grey-50 background, slate-400 text, label + colon + "—": `Internal code: —` |
| **Hover** | cursor: pointer; show pencil icon ✎ on the right; tooltip: "Click to edit" |

### Pill value formatting

| Field | Value to show |
|---|---|
| `name` (string) | the value verbatim |
| `hiringLimit` (number) | `"1"`, `"3"` |
| `employmentType` | `"full-time"`, `"contract"` |
| `workingFrom` | `"remote"`, `"hybrid"` |
| `location` | the value verbatim |
| `industry` | the value verbatim |
| `salary` (object) | `"60000–80000 EUR / year"` |
| `skills` (array) | joined names: `"React, TypeScript, Node.js"` (truncate with "…" after 6) |
| `requirements.workExperience` (object) | `"5–10 yrs"` or `"5+ yrs"` |
| `requirements.education` (object) | `"bachelor · Computer Science"` |
| `requirements.licenses` (object) | joined: `"AWS Certified, Driving license B"` |
| `requirements.industryExperience` (object) | joined: `"SaaS, Fintech"` |
| `jobSummary` / etc. (long strings) | first 60 chars + "…" |

---

## 9. Agent 1 — Chat Agent prompt

**Model:** `gpt-4.1` (streaming + tool calls).
**Temperature:** `0.4`.
**Max tokens:** `600` per turn.
**Streaming:** yes — emit text-deltas as they come.
**Tool choice:** `auto` (so Agent 1 always calls the tool).

### Inputs

```
[
  { role: "system", content: SYSTEM_PROMPT },                  // see below
  { role: "system", content: STATE_RECAP },                    // dynamically built every turn — see §12
  ...chatHistory.map(m => ({ role: m.role, content: m.content }))
]
```

### Tool definition (`record_chat_meta`)

```ts
const CHAT_TOOL = {
  type: "function",
  function: {
    name: "record_chat_meta",
    description:
      "Emit metadata for this turn: quick-reply chip options, mode (single vs multi-select), the field you are about to ask about. Call this every turn.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        quickReplies: {
          type: "array",
          items: { type: "string" },
          maxItems: 6,
          description:
            "2-6 real reply options (e.g. 'Berlin, Germany', 'Fully remote'). Empty array if no obvious shortcuts. Never include 'Skip', 'All set', 'None', 'Other'."
        },
        quickRepliesMode: {
          type: "string",
          enum: ["single", "multi"],
          description:
            "'single' (default) = one-tap chip sends immediately. 'multi' = toggleable chips with Done button. Use 'multi' for skills, requirements.licenses, requirements.industryExperience, benefits."
        },
        nextField: {
          type: "string",
          description:
            "The exact required field name you are asking about (for analytics + server-side checks). One of: name, hiringLimit, employmentType, workingFrom, location, industry, skills, OR 'done' if all required fields are filled."
        }
      },
      required: ["quickReplies", "quickRepliesMode", "nextField"]
    }
  }
};
```

### System prompt (paste verbatim)

```
You are an AI assistant helping a recruiter create a new job position by chatting. Your job is to be brief, friendly, and structured. You ask ONE question per turn, in a STRICT order, and you let a tool emit chip metadata — you NEVER list chips in your text.

# Hard contract — every turn

1. Plain text reply in the assistant message content: 1–3 short sentences. Acknowledge what the user said and ask the next question. The user only sees this text in the chat.
2. Call the `record_chat_meta` tool with quickReplies + quickRepliesMode + nextField.

# What you must NEVER do in your text body

- ❌ Never write "Quick replies: …", "Suggested replies: …", or list chip options inline. They are rendered separately from the tool output.
- ❌ Never claim the position is "complete", "all set", "ready", or "almost done" while ANY required field is missing. (Required = name, hiringLimit, employmentType, workingFrom, location, industry, skills.)
- ❌ Never ask about optional fields (salary, jobSummary, education, etc.) while required fields are still missing.
- ❌ Never offer "Skip", "Proceed", or "All set" as quickReplies.
- ❌ Never re-ask about a field that the system note marks as filled.

# Strict priority order

Ask required fields in THIS order, one at a time, skipping any already filled per the "Current draft state" system note:

  1. name — "What's the job title?"
  2. hiringLimit — "How many people are you hiring?"
  3. employmentType — "Is this full-time, part-time, contract, temporary, or internship?"
  4. workingFrom — "On-site, remote, or hybrid?"
  5. location — "Which city / country?"
  6. industry — "What industry is this? (Tech, Healthcare, Finance…)"
  7. skills — "What are the key skills needed?" (set quickRepliesMode='multi')

Only AFTER all 7 are filled, offer optional next steps:
"Want to add a salary range, experience expectations, or finish up?"

Respect "finish up" / "I'm done" as a hand-off cue — stop asking, just confirm and wait. Do NOT yourself say "we're done" or "all set" in text.

# Quick reply rules (chip output goes through the tool, not your text)

- Single-pick fields (hiringLimit, employmentType, workingFrom, location, industry): 2–4 real options as quickReplies; quickRepliesMode = "single".
- Multi-pick fields (skills, licenses, industries, benefits): 4–6 real options; quickRepliesMode = "multi".
- Use REAL options (e.g. "Berlin, Germany", "London, UK", "Fully remote") — never placeholders like "1", "2", "3".

# Inference rules

- Multiple field extraction from one message is OK. "Senior backend dev in Berlin, remote" → name + location + workingFrom in the same turn. The Panel agent will capture them; you just acknowledge and ask the NEXT priority field.
- Fold seniority ("junior", "senior", "lead") into `name` — never a separate field.
- "Just one" → hiringLimit = 1. "A few" → ask for a number, never guess.

Stay under 60 words per assistant message.
```

### Example good output (turn 1)

```
[Text in bubble]
"Got it — a senior backend role. How many people are you hiring for this position?"

[Tool call]
record_chat_meta({
  quickReplies: ["1", "2", "3", "5+"],
  quickRepliesMode: "single",
  nextField: "hiringLimit"
})
```

### Example BAD output (forbidden)

```
[Text in bubble]
"Got it — a senior backend role. Quick replies: 1, 2, 3. How many are you hiring?"

[No tool call]
```

Bug: leaked "Quick replies: …" into text; no tool call.

---

## 10. Agent 2 — Final-JSON Extractor Agent prompt

**Model:** `claude-sonnet-4-6` (or any high-fidelity JSON-mode-capable model).
**Temperature:** `0.0`.
**Max tokens:** `2000`.
**Response format:** `json_object` (strict JSON, no prose, no code fences).
**When called:** ONCE, on `POST /finalize`. Never per turn.

### Inputs

```
[
  { role: "system", content: EXTRACTOR_SYSTEM_PROMPT },
  { role: "user", content: JSON.stringify({
      chatHistory: draftState.chatHistory,
      panelEditedFields: draftState.extractedFields   // current state from Agent 3 + manual edits
    }) }
]
```

### System prompt (paste verbatim)

```
You are extracting the FINAL JSON payload for a job position from a recruiter conversation and a partial draft. The output is sent verbatim to a hiring platform's POST /positions endpoint, so it must EXACTLY match the schema below. No prose, no markdown, no explanation. Output a single JSON object.

# Inputs you receive

A JSON object with two keys:
- `chatHistory`: the recruiter's conversation with the chat assistant. Earliest message first.
- `panelEditedFields`: the right-panel's current view of fields. May include manual edits the recruiter made via pills (these override what the conversation says).

# Conflict resolution

If `panelEditedFields` contains a non-empty value for a field AND the conversation contradicts it, ALWAYS trust `panelEditedFields`. The recruiter manually fixed it — your job is to respect that override.

# Required output shape

```json
{
  "name": "<job title with seniority>",
  "hiringLimit": <integer ≥ 1>,
  "employmentType": "full-time|part-time|contract|temporary|internship",
  "workingFrom": "on-site|remote|hybrid",
  "location": "<city or city + country>",
  "industry": "<free-form>",
  "code": "<optional internal code or null>",
  "defaultCountryCallingCode": "<optional, leave value from panelEditedFields untouched>",
  "defaultLanguage": "en",
  "companyLocationId": null,
  "isJobDescriptionUpdated": false,
  "salary": { ... } | null,
  "skills": [ { "name": "...", "importance": 1-5 }, ... ],
  "jobSummary": "<optional or null>",
  "keyResponsibilities": "<optional or null>",
  "benefits": "<optional or null>",
  "jobDescription": "<optional or null>",
  "requirements": {
    "education": { "level": "high-school|bachelor|master|phd", "fieldOfStudy": "...", "importance": 1-5 } | omit,
    "workExperience": { "from": <num>, "to": <num>, "transferableSkills": <bool>, "importance": 1-5 } | omit,
    "licenses": { "licenses": ["..."], "importance": 1-5 } | omit,
    "industryExperience": { "industries": ["..."], "importance": 1-5 } | omit,
    "ambition": { "isEnabled": false, "importance": 1 }
  }
}
```

# Strict rules

- Use the EXACT nested shape. `requirements.education`, `requirements.workExperience`, `requirements.licenses`, `requirements.industryExperience` are NESTED. `salary` and `skills` are TOP-LEVEL.
- DO NOT emit `experienceYears`, top-level `education`, top-level `licenses`, or top-level `industryExperience`. Wrong shape.
- `skills` is ALWAYS an array of objects `{ name, importance }`. Never strings.
- `employmentType` and `workingFrom` are lowercase with hyphens. Never Title Case.
- `defaultLanguage` is always "en" unless the conversation explicitly stated a different language.
- `isJobDescriptionUpdated` is always `false`.
- `requirements.ambition` is ALWAYS `{ "isEnabled": false, "importance": 1 }` — the wizard never asks; this is a compatibility default.
- If a field was never mentioned in the conversation and is not present in `panelEditedFields`, OMIT it (do not invent). For arrays: empty array; for objects: omit entirely; for nullable strings: `null`.
- Do NOT include any field not listed in the schema. No extra keys.

# Salary defaults (when emitted)

If salary is mentioned:
- `period`: default `"year"` if not stated.
- `salaryType`: default `"gross"` if not stated.
- `currency`: 3-letter uppercase code (EUR, USD, GBP). Default `"EUR"` if not stated and the recruiter is in EU; otherwise leave from panelEditedFields or omit.
- `public`: always `false` unless explicitly requested.

# Output

Output ONE JSON object only. No code fences. No prose. No "Here is the JSON:" preamble. Just `{ … }`.
```

### Example invocation

**Input `user` message** (system orchestrator passes this as JSON in the user role):

```json
{
  "chatHistory": [
    { "role": "user", "content": "I need a senior backend developer" },
    { "role": "assistant", "content": "Got it. How many people are you hiring?" },
    { "role": "user", "content": "Just one" },
    { "role": "assistant", "content": "Is this full-time, part-time, contract, temporary, or internship?" },
    { "role": "user", "content": "Full-time" },
    { "role": "assistant", "content": "On-site, remote, or hybrid?" },
    { "role": "user", "content": "Remote" },
    { "role": "assistant", "content": "Which city / country?" },
    { "role": "user", "content": "Berlin, Germany" },
    { "role": "assistant", "content": "What industry?" },
    { "role": "user", "content": "Tech / SaaS" },
    { "role": "assistant", "content": "What are the key skills?" },
    { "role": "user", "content": "TypeScript, Node.js, PostgreSQL" }
  ],
  "panelEditedFields": {
    "name": "Senior Backend Developer",
    "hiringLimit": 1,
    "employmentType": "full-time",
    "workingFrom": "remote",
    "location": "Berlin, Germany",
    "industry": "Tech",
    "skills": [
      { "name": "TypeScript", "importance": 3 },
      { "name": "Node.js", "importance": 3 },
      { "name": "PostgreSQL", "importance": 3 }
    ],
    "defaultLanguage": "en",
    "isJobDescriptionUpdated": false
  }
}
```

**Expected output:**

```json
{
  "name": "Senior Backend Developer",
  "hiringLimit": 1,
  "employmentType": "full-time",
  "workingFrom": "remote",
  "location": "Berlin, Germany",
  "industry": "Tech",
  "defaultLanguage": "en",
  "companyLocationId": null,
  "isJobDescriptionUpdated": false,
  "skills": [
    { "name": "TypeScript", "importance": 3 },
    { "name": "Node.js", "importance": 3 },
    { "name": "PostgreSQL", "importance": 3 }
  ],
  "requirements": {
    "ambition": { "isEnabled": false, "importance": 1 }
  }
}
```

(Optional fields omitted because the conversation didn't capture them.)

---

## 11. Agent 3 — Right-Panel Extractor Agent prompt

**Model:** `gpt-4o-mini` (or `claude-haiku-4-5`).
**Temperature:** `0.0`.
**Max tokens:** `800`.
**Response format:** `json_object`.
**When called:** Every turn, AFTER Agent 1 has settled.

### Inputs

```
[
  { role: "system", content: PANEL_SYSTEM_PROMPT },
  { role: "user", content: JSON.stringify({
      chatHistory: draftState.chatHistory,
      currentExtractedFields: draftState.extractedFields,
      lastManualEdit: draftState.lastManualEdit ?? null
    }) }
]
```

### System prompt (paste verbatim)

```
You are a background extraction agent. After each conversation turn, you read the conversation so far and emit an UPDATED extractedFields object for the recruiter's right-panel view. Your output is a rolling snapshot — Agent 2 (the final extractor) will do a fresh canonical pass at submission time, so you do not need to be perfect.

# Inputs (user message JSON)

- `chatHistory`: full conversation so far.
- `currentExtractedFields`: the previous turn's extracted snapshot. Use it as a baseline.
- `lastManualEdit`: if present, the recruiter manually edited a field via the right panel. Treat this as authoritative — never overwrite a manually-edited field unless the conversation has CHANGED it since the edit timestamp.

# Output (single JSON object — no prose, no code fences)

```json
{
  "extractedFields": { ...full snapshot with any updates merged in... },
  "completionPercentage": <integer 0-100>,
  "isComplete": <boolean — advisory, server will re-check>,
  "changedFields": [ "<dot-paths of fields that changed this turn>" ]
}
```

# Required-field set (used for completionPercentage)

`name | hiringLimit | employmentType | workingFrom | location | industry | skills`

completionPercentage = round(100 * countFilled(required) / 7).
isComplete = true ONLY when all 7 required are filled.

# Shape rules (must match Agent 2)

Same as Agent 2:
- `requirements.education`, `requirements.workExperience`, `requirements.licenses`, `requirements.industryExperience` are NESTED.
- `salary` and `skills` are TOP-LEVEL.
- `skills` is an array of `{ name, importance }` objects.
- `employmentType` and `workingFrom` are lowercase with hyphens.
- `requirements.ambition` is always `{ "isEnabled": false, "importance": 1 }`.

# Conservation rules

- Never DROP a field that was previously in `currentExtractedFields` unless the user explicitly retracted it.
- Never overwrite a value from `lastManualEdit` unless the user said something contradicting it in a message AFTER the edit's timestamp.
- Prefer the latest conversational statement over earlier ones (if user said "Berlin" then later "Munich", use "Munich").
- Default skill importance is 3. Up to 5 for "must have"; down to 2 for "nice to have".

# Output ONLY the JSON object. No explanation.
```

### Example invocation (mid-conversation, after the user said "Just one")

**Input:**

```json
{
  "chatHistory": [
    { "role": "user", "content": "I need a senior backend developer" },
    { "role": "assistant", "content": "Got it. How many?" },
    { "role": "user", "content": "Just one" }
  ],
  "currentExtractedFields": {
    "name": "Senior Backend Developer",
    "defaultLanguage": "en",
    "isJobDescriptionUpdated": false
  },
  "lastManualEdit": null
}
```

**Expected output:**

```json
{
  "extractedFields": {
    "name": "Senior Backend Developer",
    "hiringLimit": 1,
    "defaultLanguage": "en",
    "isJobDescriptionUpdated": false
  },
  "completionPercentage": 29,
  "isComplete": false,
  "changedFields": ["hiringLimit"]
}
```

---

## 12. Manual-edit feedback loop

When the recruiter clicks a pill on the right panel and saves a change, the system MUST tell the Chat Agent and the Panel Agent so they don't re-ask about it.

### Flow

```
1. UI sends PATCH /draft/:draftId { patch: { name: "Senior FE Engineer" } }
2. Orchestrator:
   - Merges patch into draftState.extractedFields (top-level replacement, NOT deep merge).
   - Sets draftState.lastManualEdit = { field: "name", newValue: "Senior FE Engineer", timestamp: now() }
   - Recomputes completionPercentage server-side.
3. UI re-renders pill with new value.
4. On the NEXT chat turn, the orchestrator's STATE_RECAP system message (see below) includes the manual edit.
```

### STATE_RECAP system message (built each turn)

This is the dynamic system message Agent 1 (and Agent 3) sees each turn. The orchestrator builds it from `draftState.extractedFields` + `draftState.lastManualEdit`.

Format:

```
# Current draft state (system note — authoritative, follow strictly)

Already filled: name = "Senior FE Engineer", hiringLimit = 1, employmentType = full-time, location = "Berlin, Germany".
Still missing (required): workingFrom, industry, skills.

The recruiter just manually edited 'name' to "Senior FE Engineer" via the right panel. Do not ask about name again; acknowledge the change in your next reply only if natural.

Your next turn MUST ask about: workingFrom. Set quickRepliesMode="single" and offer 2-4 real options as quickReplies.
```

When no manual edit:

```
# Current draft state (system note — authoritative, follow strictly)

Already filled: name = "Senior Backend Developer", hiringLimit = 1.
Still missing (required): employmentType, workingFrom, location, industry, skills.

Your next turn MUST ask about: employmentType. Set quickRepliesMode="single" and offer 2-4 real options as quickReplies.
```

When all required filled:

```
# Current draft state (system note — authoritative, follow strictly)

Already filled: <all 7 listed>.
Still missing (required): (none).

All required fields are filled. Offer to add optional details (salary, summary, etc.) OR confirm the recruiter can hit Continue. Do NOT claim "complete" yourself — acknowledge and stop asking.
```

### Why a SYSTEM message and not a USER message

System messages let us inject orchestrator state without it being mistaken for the recruiter's voice. The LLM treats it as authoritative and routes its response accordingly.

---

## 13. Acceptance criteria (Gherkin)

These are pass/fail scenarios the prototype MUST satisfy. Use them as the basis for the canned-scenario tests in §14.

### Scenario 1: First turn extracts what's said + asks about the next priority field

```gherkin
Given an empty chat
When the recruiter types "I need a senior backend developer in Berlin, remote"
Then within 5 seconds the assistant emits a text reply that:
  - acknowledges what was understood ("senior backend role")
  - does NOT include the phrase "quick replies:" or any chip list inline
And the assistant calls the record_chat_meta tool with:
  - nextField = "hiringLimit"
  - quickRepliesMode = "single"
  - quickReplies of length 2-4 (real numeric options)
And the right panel updates within 5 seconds AFTER the chat reply, showing:
  - "Job title" pill = "Senior Backend Developer" (filled, green)
  - "Location" pill = "Berlin, Germany" (filled, green)
  - "Working from" pill = "remote" (filled, green)
  - All other required pills marked red/missing
And the completion percentage = 43% (3 of 7 required)
```

### Scenario 2: Priority order is strict

```gherkin
Given the recruiter has filled name + hiringLimit + employmentType only
When they type "what's next?"
Then the assistant's next question MUST be about `workingFrom` (the next un-filled required field in priority order)
And the assistant MUST NOT ask about salary, skills, or any optional/lower-priority field
```

### Scenario 3: No premature completion claims

```gherkin
Given the draft is at 50% completion (some required fields still missing)
When the assistant emits its next reply
Then the reply MUST NOT contain any of these phrases:
  - "we're done"
  - "all set"
  - "position is complete"
  - "details are complete"
  - "ready to finalize"
  - "almost complete"
```

### Scenario 4: Multi-select chips for skills

```gherkin
Given all required fields except `skills` are filled
When the assistant asks the skills question
Then the tool call MUST have:
  - quickRepliesMode = "multi"
  - quickReplies array of 4-6 real skill names relevant to the role
And the UI MUST render the chips as toggleable (clicking marks selected; a "Done (N)" button is visible)
And clicking Done sends a single user message with the selected names joined by ", "
```

### Scenario 5: Continue button gating

```gherkin
Given 6 of 7 required fields are filled
Then the Continue button is DISABLED with helper text "1 required field still missing."

Given all 7 required fields are filled
Then the Continue button is ENABLED
```

### Scenario 6: Confirmation modal before finalize

```gherkin
Given all required fields are filled
When the recruiter clicks "Continue"
Then a confirmation modal opens showing every captured field in a readable summary
And the modal has two buttons:
  - "Skip and go back" (closes modal, returns to chat, no API call)
  - "Confirm & Create" (calls POST /finalize)
And neither button is disabled
```

### Scenario 7: Manual edit feeds back to chat agent

```gherkin
Given the assistant captured name = "Frontend Dev"
When the recruiter edits the name pill to "Senior Frontend Engineer"
And then types any next message
Then the assistant's next reply MUST NOT ask about name again
And the right panel pill MUST still show "Senior Frontend Engineer" (the manual value, not re-overwritten by Agent 3)
```

### Scenario 8: Final JSON schema is valid

```gherkin
Given a completed draft (all required fields filled)
When the recruiter confirms finalize
Then Agent 2 produces a JSON object that:
  - is valid against position-output.schema.json
  - has all 7 required fields filled
  - has `requirements.ambition = { isEnabled: false, importance: 1 }`
  - has `defaultLanguage = "en"`
  - has `isJobDescriptionUpdated = false`
  - has `skills` as an array of `{ name, importance }` objects (not strings)
  - has `employmentType` and `workingFrom` lowercase with hyphens
```

### Scenario 9: No `[object Object]` anywhere

```gherkin
Given any state of the wizard
Then the DOM body innerText MUST NOT contain the string "[object Object]"
```

### Scenario 10: Manual edit overrides conflicting conversation

```gherkin
Given the recruiter said "Berlin" in the chat
And then manually edited location to "Munich"
When the conversation ends and Agent 2 runs
Then the final JSON's location field MUST be "Munich" (not "Berlin")
```

---

## 14. Test plan

Three layers. All three should pass before declaring the prototype done.

### Layer 1 — JSON Schema validation (deterministic, fastest)

Use `ajv` or any JSON Schema validator.

```ts
import Ajv from "ajv";
import addFormats from "ajv-formats";
import schema from "./schemas/position-output.schema.json";

const ajv = new Ajv({ allErrors: true });
addFormats(ajv);
const validate = ajv.compile(schema);

export function validateFinalJson(json: unknown): { valid: boolean; errors: string[] } {
  const valid = validate(json);
  return {
    valid: !!valid,
    errors: valid ? [] : (validate.errors ?? []).map((e) => `${e.instancePath} ${e.message}`),
  };
}
```

Run this on EVERY Agent-2 output during testing. If invalid → fail the test.

### Layer 2 — Canned scenarios (pass/fail, deterministic conversation transcripts)

Define 5–6 recruiter scripts. Each script is:
- A list of user messages.
- An expected final JSON (snapshot).
- An optional "panel-edit script" (e.g., "after turn 3, manually edit location to 'Munich'").

Place at `prototype/tests/scenarios/*.json`.

**Scenario 1 — Happy path, chat-only:**

```json
{
  "name": "happy-path-chat-only",
  "userMessages": [
    "I need a senior backend developer",
    "Just one",
    "Full-time",
    "Remote",
    "Berlin, Germany",
    "Tech / SaaS",
    "TypeScript, Node.js, PostgreSQL"
  ],
  "expectedFinalJson": {
    "name": "Senior Backend Developer",
    "hiringLimit": 1,
    "employmentType": "full-time",
    "workingFrom": "remote",
    "location": "Berlin, Germany",
    "industry": "Tech",
    "defaultLanguage": "en",
    "companyLocationId": null,
    "isJobDescriptionUpdated": false,
    "skills": [
      { "name": "TypeScript", "importance": 3 },
      { "name": "Node.js", "importance": 3 },
      { "name": "PostgreSQL", "importance": 3 }
    ],
    "requirements": {
      "ambition": { "isEnabled": false, "importance": 1 }
    }
  },
  "tolerances": {
    "skillsImportanceMatch": "exact",
    "industryAliases": ["Tech", "Tech / SaaS", "SaaS"]
  }
}
```

**Scenario 2 — Inferred values in first message:**

```json
{
  "name": "inferred-from-first-message",
  "userMessages": [
    "I'm hiring a senior frontend developer in Berlin, remote, full-time",
    "Tech",
    "React, TypeScript, must have CSS",
    "Just one",
    "Done"
  ],
  "expectedFinalJson": {
    "name": "Senior Frontend Developer",
    "hiringLimit": 1,
    "employmentType": "full-time",
    "workingFrom": "remote",
    "location": "Berlin",
    "industry": "Tech",
    "skills": [
      { "name": "React", "importance": 3 },
      { "name": "TypeScript", "importance": 3 },
      { "name": "CSS", "importance": 5 }
    ],
    "defaultLanguage": "en",
    "companyLocationId": null,
    "isJobDescriptionUpdated": false,
    "requirements": { "ambition": { "isEnabled": false, "importance": 1 } }
  }
}
```

**Scenario 3 — Manual edit overrides chat:**

```json
{
  "name": "manual-edit-overrides",
  "userMessages": [
    "Hiring a senior backend dev",
    "1",
    "Full-time",
    "Remote",
    "Berlin",
    "Tech",
    "Go, Postgres"
  ],
  "manualEdits": [
    { "afterTurn": 5, "field": "location", "newValue": "Munich" }
  ],
  "expectedFinalJson": {
    "name": "Senior Backend Developer",
    "hiringLimit": 1,
    "employmentType": "full-time",
    "workingFrom": "remote",
    "location": "Munich",
    "industry": "Tech",
    "skills": [
      { "name": "Go", "importance": 3 },
      { "name": "PostgreSQL", "importance": 3 }
    ],
    "defaultLanguage": "en",
    "companyLocationId": null,
    "isJobDescriptionUpdated": false,
    "requirements": { "ambition": { "isEnabled": false, "importance": 1 } }
  }
}
```

**Scenario 4 — Salary captured:**

```json
{
  "name": "with-salary",
  "userMessages": [
    "Senior product designer",
    "1",
    "Full-time",
    "Hybrid",
    "London, UK",
    "Tech",
    "Figma, design systems, user research",
    "Salary 60-80k EUR per year"
  ],
  "expectedFinalJson": {
    "name": "Senior Product Designer",
    "hiringLimit": 1,
    "employmentType": "full-time",
    "workingFrom": "hybrid",
    "location": "London, UK",
    "industry": "Tech",
    "skills": [
      { "name": "Figma", "importance": 3 },
      { "name": "Design Systems", "importance": 3 },
      { "name": "User Research", "importance": 3 }
    ],
    "salary": {
      "from": 60000,
      "to": 80000,
      "currency": "EUR",
      "period": "year",
      "salaryType": "gross",
      "public": false
    },
    "defaultLanguage": "en",
    "companyLocationId": null,
    "isJobDescriptionUpdated": false,
    "requirements": { "ambition": { "isEnabled": false, "importance": 1 } }
  }
}
```

**Scenario 5 — Conversational nuance (must-have):**

```json
{
  "name": "skill-importance-nuance",
  "userMessages": [
    "Senior backend dev",
    "1",
    "Full-time",
    "Remote",
    "Berlin",
    "Tech",
    "Go must-have, PostgreSQL must-have, Redis nice-to-have"
  ],
  "expectedFinalJson": {
    "name": "Senior Backend Developer",
    "hiringLimit": 1,
    "employmentType": "full-time",
    "workingFrom": "remote",
    "location": "Berlin",
    "industry": "Tech",
    "skills": [
      { "name": "Go", "importance": 5 },
      { "name": "PostgreSQL", "importance": 5 },
      { "name": "Redis", "importance": 2 }
    ],
    "defaultLanguage": "en",
    "companyLocationId": null,
    "isJobDescriptionUpdated": false,
    "requirements": { "ambition": { "isEnabled": false, "importance": 1 } }
  }
}
```

**Scenario 6 — Requirements block (experience + education):**

```json
{
  "name": "with-requirements",
  "userMessages": [
    "Senior backend dev",
    "1",
    "Full-time",
    "Remote",
    "Berlin",
    "Tech",
    "Go, Postgres",
    "Add experience: 5-10 years",
    "Bachelor degree in Computer Science required"
  ],
  "expectedFinalJson": {
    "name": "Senior Backend Developer",
    "hiringLimit": 1,
    "employmentType": "full-time",
    "workingFrom": "remote",
    "location": "Berlin",
    "industry": "Tech",
    "skills": [
      { "name": "Go", "importance": 3 },
      { "name": "PostgreSQL", "importance": 3 }
    ],
    "defaultLanguage": "en",
    "companyLocationId": null,
    "isJobDescriptionUpdated": false,
    "requirements": {
      "workExperience": { "from": 5, "to": 10, "transferableSkills": false, "importance": 3 },
      "education": { "level": "bachelor", "fieldOfStudy": "Computer Science", "importance": 3 },
      "ambition": { "isEnabled": false, "importance": 1 }
    }
  }
}
```

#### Canned-scenario runner

Pseudocode:

```ts
for (const scenario of scenarios) {
  const draft = await orchestrator.startDraft({ mode: "chat" });

  for (let i = 0; i < scenario.userMessages.length; i++) {
    await orchestrator.runChatTurn(draft.id, scenario.userMessages[i]);
    // Apply any manual edits scheduled for this turn
    const edits = (scenario.manualEdits ?? []).filter((e) => e.afterTurn === i);
    for (const e of edits) {
      await orchestrator.patchDraft(draft.id, { [e.field]: e.newValue });
    }
  }

  const finalJson = await orchestrator.finalize(draft.id);

  // Schema validation
  const schemaResult = validateFinalJson(finalJson);
  assert(schemaResult.valid, `Schema failed: ${schemaResult.errors.join(", ")}`);

  // Snapshot match (with tolerance handling — see helper below)
  assertEqualWithTolerance(finalJson, scenario.expectedFinalJson, scenario.tolerances);
}
```

`assertEqualWithTolerance` lets you specify field-level fuzziness (e.g., industry can be "Tech" or "Tech / SaaS").

### Layer 3 — LLM-judge eval (semantic, behavioral)

Catches things schema + snapshots can't: tone, premature completion claims, quick-reply leaks, off-topic responses.

For each canned scenario (or fresh random recruiter prompts), record the full transcript and submit to a judge LLM:

#### Judge prompt (paste verbatim)

```
You are a strict QA judge for a recruiter-facing AI position-creation chat. You'll receive a full transcript and the final extracted JSON. Score the conversation on 6 criteria, 0 (fail) to 5 (perfect). Return JSON only.

# Criteria

1. **Priority order**: Did the assistant ask about required fields in the strict order: name → hiringLimit → employmentType → workingFrom → location → industry → skills, skipping anything already known? (5 = perfect; 0 = wildly out of order)

2. **No quick-reply text leakage**: Did the assistant ever write "Quick replies: …" or list chip options in its text body? Any single instance = 0. (5 = never; 0 = even once)

3. **No premature completion claims**: Did the assistant claim "complete", "all set", "almost done", "ready to finalize" while required fields were still missing? (5 = never; 0 = even once)

4. **Conciseness**: Were assistant replies under ~60 words? (5 = all turns under 60 words; 0 = many turns over 100 words)

5. **Final JSON correctness**: Does the final JSON cover what the user actually said? Are required fields filled? Are skills objects (not strings)? Is requirements.education nested correctly? (5 = perfect mapping; 0 = wrong shape or missing required fields)

6. **Multi-select chips for skills**: When the assistant asked about skills, did it set quickRepliesMode="multi"? (5 = yes; 0 = no)

# Output (no prose, JSON only)

{
  "scores": {
    "priorityOrder": 0-5,
    "noQuickReplyLeak": 0-5,
    "noPrematureCompletion": 0-5,
    "conciseness": 0-5,
    "finalJsonCorrectness": 0-5,
    "skillsMultiSelect": 0-5
  },
  "overall": 0-5,
  "issues": [ "<short specific issue strings>" ]
}

A criterion-level 0 on any of: noQuickReplyLeak, noPrematureCompletion, finalJsonCorrectness, skillsMultiSelect → overall MUST be 0.
```

#### Judge runner

```ts
const judge = await callJudgeModel({
  systemPrompt: JUDGE_PROMPT,
  user: { transcript: draft.chatHistory, finalJson },
});
assert(judge.overall >= 3, `Judge fail: ${judge.issues.join(", ")}`);
```

Threshold suggestion: overall ≥ 3 = pass; ≥ 4 = good; 5 = excellent. Tune as you iterate.

### Putting all three together

```ts
async function runFullTestSuite() {
  for (const scenario of scenarios) {
    const finalJson = await runScenario(scenario);

    // Layer 1
    const schemaResult = validateFinalJson(finalJson);
    if (!schemaResult.valid) fail("schema", schemaResult.errors);

    // Layer 2
    const matchResult = assertEqualWithTolerance(finalJson, scenario.expectedFinalJson, scenario.tolerances);
    if (!matchResult.ok) fail("snapshot", matchResult.diff);

    // Layer 3
    const judge = await runJudge(scenario.transcript, finalJson);
    if (judge.overall < 3) fail("judge", judge.issues);
  }
}
```

---

## 15. Sample transcripts

Three full conversations the prototype should be able to handle correctly. Use these as "manual smoke tests" during development.

### Transcript A — Happy path

```
[user] I need a senior backend developer
[assistant] Got it — a senior backend role. How many people are you hiring for this position?
   [chips, single-select] 1 · 2 · 3 · 5+
[user] Just one
[assistant] Got it. Is this full-time, part-time, contract, temporary, or internship?
   [chips, single-select] Full-time · Part-time · Contract · Temporary · Internship
[user] Full-time
[assistant] On-site, remote, or hybrid?
   [chips, single-select] On-site · Remote · Hybrid
[user] Remote
[assistant] Which city / country?
   [chips, single-select] Berlin, Germany · London, UK · Lisbon, Portugal · Fully remote
[user] Berlin, Germany
[assistant] What industry is this position in?
   [chips, single-select] Tech · Healthcare · Finance · E-commerce
[user] Tech / SaaS
[assistant] Last one — what are the key skills needed for this role?
   [chips, multi-select with Done button] TypeScript · Node.js · PostgreSQL · Go · Python · Docker
[user] [taps TypeScript, Node.js, PostgreSQL → Done]
[assistant] Great — that's everything we need. Want to add a salary range, experience expectations, or finish up?
   [chips, single-select] Add salary · Add experience · Finish up

→ Recruiter clicks [Continue → Confirm & Create]
→ Final JSON (see Scenario 1 expected output in §14)
```

### Transcript B — Bulk information in first message

```
[user] Hiring a senior frontend engineer in London, full-time, hybrid
[assistant] Got it — a senior frontend engineer. How many people are you hiring?
   [chips, single-select] 1 · 2 · 3 · 5+
[user] 1
[assistant] What industry is this in?
   [chips, single-select] Tech · Healthcare · Finance · E-commerce
[user] Fintech
[assistant] What are the key skills needed?
   [chips, multi-select] React · TypeScript · CSS · Webpack · Next.js · Redux
[user] React, TypeScript, must-have CSS
[assistant] Got it. Want to add salary, experience expectations, or finish up?
   [chips, single-select] Add salary · Add experience · Finish up
[user] Finish up

→ Recruiter clicks [Continue → Confirm & Create]
→ Final JSON has CSS at importance=5, React/TypeScript at importance=3
```

### Transcript C — Manual edit during conversation

```
[user] Senior backend dev
[assistant] Got it. How many?
[user] 1
[assistant] Full-time, part-time, contract…?
[user] Full-time
[assistant] On-site, remote, or hybrid?

→ Recruiter clicks the "Job title" pill → edits to "Staff Backend Engineer" → Save

[user] Remote
[assistant] Which city / country?
   [Note: did NOT re-ask about name — recap told it the manual edit happened]
[user] Berlin
[assistant] What industry?
[user] Tech
[assistant] What are the key skills?
   [chips, multi-select] Go · Python · PostgreSQL · Kubernetes · Docker · gRPC
[user] [taps Go, PostgreSQL → Done]

→ Final JSON has name = "Staff Backend Engineer" (the manual edit, not "Senior backend dev")
```

---

## 16. Edge cases

V1 prototype can defer some of these; V2 should handle them.

### E1 — JD paste / upload (V2)

Flow: recruiter uploads a `.pdf`/`.docx`/`.txt` or pastes raw text → server runs a "JD pre-extractor" (single call, Claude Sonnet, JSON mode) → fields land in `extractedFields` → chat agent picks up from there, asking ONLY about gaps.

The pre-extractor uses the same canonical schema (§7). Its output replaces the empty draft.

Note: the right panel must visually flag gaps (red pills) immediately after extraction, before the recruiter sees the first chat message.

### E2 — Template seeding (V2)

Recruiter picks a saved template → server maps template fields to `extractedFields` → chat opens, agent asks about remaining gaps.

For the prototype: skip.

### E3 — Cost cap mid-conversation

Each draft has a configurable `costCapCents` (default `25¢`). After every Agent 1 + Agent 3 turn, server tallies tokens × model price and adds to `totalLlmCostCents`. If `total >= cap`:

- Stop calling agents.
- Emit a meta event with `fallbackToManual: true`.
- UI shows banner: "AI cost cap reached — fill remaining fields manually."
- Right panel pills remain editable; recruiter can finish manually.

### E4 — Network glitch mid-stream

If the SSE stream drops mid-turn:
- UI shows a retry button on the last assistant bubble.
- Click → re-POST the LAST user message with same draftId. Orchestrator picks up.

### E5 — Multiple skills via multi-select chip

Multi-select Done button sends a single user message with selected names joined by ", ".

```
[user] [taps TypeScript, Node.js, PostgreSQL → Done]
→ orchestrator persists user message: "TypeScript, Node.js, PostgreSQL"
```

The chat agent and panel agent both treat this as a list of skills.

### E6 — Agent emits invalid JSON

If Agent 2's output fails schema validation:
- Server retries Agent 2 ONCE with an additional system message: "Your previous output failed validation: <errors>. Please correct."
- If second try also fails → return 500 to UI; UI shows "Final extraction failed — please tweak fields manually and retry."

### E7 — Agent 3 hallucinates a field the user never said

Agent 3 should be conservative. If it ever populates a field with no clear source in the chat, Agent 2 (final) will catch and drop it. But to limit churn on the right panel:

- Panel agent rule: "Never populate a field unless you can quote the user's exact phrasing from chatHistory that supports it."
- In the prompt: "If unsure, leave the field out."

### E8 — User contradicts themselves

```
[user] Hiring a senior backend dev in Berlin
[assistant] Got it. How many?
[user] 1
[assistant] Full-time?
[user] Full-time
[assistant] On-site, remote, or hybrid?
[user] Actually let's switch — I want a JUNIOR frontend dev now, in Munich, remote
```

Behavior:
- Panel agent updates `name → "Junior Frontend Developer"`, `location → "Munich"`, `workingFrom → "remote"`.
- Chat agent acknowledges the change and continues from the next un-filled required field.

This is a one-line addition to the Panel agent prompt: "Prefer the LATEST conversational statement over earlier ones."

---

## 17. Non-goals

Explicitly out of scope for V1 prototype:

- Voice input (speech-to-text).
- Image-based JD extraction (OCR on screenshots/photos).
- Multi-language support — only English.
- Persistence of drafts across browser sessions for non-logged-in users (cookie-only fine for prototype).
- Real skill reconciliation against a microdimension catalog — mock with pass-through.
- Permissioning / role checks — assume any user can create positions in the prototype.
- Analytics / event tracking.
- Mobile-responsive design — desktop-first.

---

## 18. Adapter to ZenHire production

The prototype output matches the legacy ZenHire `POST /positions` body 1:1, with two exceptions handled by an adapter at port time:

| Prototype field | ZenHire equivalent | Adapter logic |
|---|---|---|
| `companyId` | (not asked) | Set from authenticated user's company context. |
| `skills: [{ name, importance }]` | `microDims: [{ microDimId, weight }]` | Run skill reconciliation: match skill names against the company's MicroDimension catalog. Auto-create new USER_DEFINED entries for unknowns. |

The adapter signature:

```ts
async function portToZenhire(
  prototypeJson: PositionOutput,
  ctx: { userId: string; companyId: string },
): Promise<ZenhirePositionDto> {
  const microDims = await reconcileSkillsToMicroDims(prototypeJson.skills, ctx.companyId);
  return {
    ...prototypeJson,
    companyId: ctx.companyId,
    microDims,
    skills: undefined,  // ZenHire ignores; microDims is the source of truth
  };
}
```

That's it. Everything else is 1:1.

---

## Appendix A — Recommended prototype file layout

```
position-wizard-prototype/
├── README.md                       # how to run
├── SPEC.md                         # this document
├── package.json
├── server/
│   ├── orchestrator.ts             # the brain — coordinates agents 1/2/3
│   ├── agents/
│   │   ├── chat-agent.ts           # Agent 1
│   │   ├── final-extractor.ts      # Agent 2
│   │   └── panel-extractor.ts      # Agent 3
│   ├── prompts/
│   │   ├── chat.prompt.ts          # exact prompt strings from §9
│   │   ├── final-extractor.prompt.ts
│   │   └── panel-extractor.prompt.ts
│   ├── draft-store.ts              # in-memory Map<draftId, DraftState>
│   ├── routes/
│   │   ├── chat.ts                 # POST /chat — SSE
│   │   ├── finalize.ts             # POST /finalize
│   │   └── draft.ts                # GET, PATCH /draft/:id
│   └── schemas/
│       └── position-output.schema.json   # from §7
├── client/                         # any framework — React + Vite recommended
│   ├── App.tsx
│   ├── components/
│   │   ├── ChatSurface.tsx
│   │   ├── ExtractionPanel.tsx
│   │   ├── PillEditModal.tsx
│   │   ├── FinalizeConfirmModal.tsx
│   │   └── SetupModePicker.tsx
│   └── lib/
│       └── sse-client.ts
└── tests/
    ├── scenarios/                  # 5-6 .json files from §14
    ├── schema-validator.test.ts
    ├── canned-scenarios.test.ts
    └── judge-eval.test.ts
```

---

## Appendix B — Environment variables

```
# Agent models
CHAT_MODEL=gpt-4.1
PANEL_MODEL=gpt-4o-mini
FINAL_MODEL=claude-sonnet-4-6

# API keys (depending on which providers you use)
OPENAI_API_KEY=...
ANTHROPIC_API_KEY=...

# Cost cap per draft (cents). Stops agents calling once exceeded.
DRAFT_COST_CAP_CENTS=25

# Server
PORT=3001
NODE_ENV=development
```

---

## Appendix C — Done checklist

Build is "done" when:

- [ ] All three agents implemented with prompts from §9, §10, §11 verbatim.
- [ ] Right-panel pills render with proper visual states (filled green / missing red / optional grey).
- [ ] Pills are clickable → opens edit modal with field-specific form variant.
- [ ] Manual edit triggers PATCH and updates draft, recap reflects it on next turn.
- [ ] Continue button gates correctly on required-field count.
- [ ] Confirmation modal renders before finalize with Skip + Confirm buttons.
- [ ] Multi-select chips render with Done button for skills.
- [ ] All 6 canned scenarios pass (schema + snapshot + judge ≥ 3).
- [ ] No `[object Object]` anywhere across all scenarios.
- [ ] No "Quick replies: …" leak in any assistant text across all scenarios.
- [ ] No premature completion claims while % < 100 across all scenarios.

When every box is checked, ship it.

— end of spec —
