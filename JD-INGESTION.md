# JD Ingestion — Spec

**Companion to:** `SPEC.md` (main wizard) and `COMPETENCY-AGENT.md`
**Status:** Ready to build
**Where it sits:** Phase-1 alternate entry path to the wizard (alongside "Chat with AI" and "Use template"). Pre-fills `extractedFields`, then hands off to the chat agent for any gaps.

> **TL;DR:** This is how a recruiter who already has a written JD (PDF, DOCX, TXT, or pasted text) gets that JD parsed and structured before the chat starts. The output is the same `extractedFields` shape the chat path produces, so everything downstream (right panel, chat orchestrator, finalize) is unchanged.

---

## Table of contents

1. [What and why](#1-what-and-why)
2. [Where it fits](#2-where-it-fits)
3. [Two intake paths](#3-two-intake-paths)
4. [Library choices](#4-library-choices)
5. [Files in this folder](#5-files-in-this-folder)
6. [Wiring it into the prototype](#6-wiring-it-into-the-prototype)
7. [Hand-off to the chat agent](#7-hand-off-to-the-chat-agent)
8. [Test scenarios](#8-test-scenarios)
9. [Edge cases](#9-edge-cases)

---

## 1. What and why

Many recruiters already have a job description written (Notion, last year's PDF, a Word doc from their hiring manager). For them, the chat-from-scratch path is friction — they'd rather:

1. Drop the JD file into the wizard.
2. See the extracted fields populate on the right panel.
3. Have the chat agent ask ONLY about what's missing.
4. Finalize.

Skipping this path forces those recruiters to either retype everything into chat, or paste a JD blob into the chat (which works but is awkward and produces uneven results because the chat agent is optimized for back-and-forth, not bulk parsing).

This module covers steps 1–2: file → text → structured fields. The hand-off to chat (step 3) and finalize (step 4) reuse the existing wizard machinery.

---

## 2. Where it fits

```
                    ┌────────────────────────┐
                    │  SETUP MODE PICKER     │
                    │                        │
                    │  [Chat with AI]        │   ← see SPEC.md
                    │  [Use Template]        │   ← V2
                    │  [Upload / Paste JD]   │   ← this module
                    └────────────┬───────────┘
                                 │
                                 ▼
                  ┌──────────────────────────────┐
                  │  UploadDropzone /            │
                  │  PasteTextarea               │
                  │  (FE component, tabbed UI)   │
                  └──────────────┬───────────────┘
                                 │ file or text
                                 ▼
                  ┌──────────────────────────────┐
                  │  POST /extract-jd            │
                  │  multipart (file) OR JSON    │
                  │  body ({ jdText: string })   │
                  └──────────────┬───────────────┘
                                 │
                                 ▼
        ┌────────────────────────────────────────────┐
        │  STEP 1: parseJd(file) or parsePastedText  │
        │  → plain text (jd-parser.ts)                │
        └────────────────┬───────────────────────────┘
                         ▼
        ┌────────────────────────────────────────────┐
        │  STEP 2: extractJd(text)                    │
        │  Single Claude Sonnet 4.6 call, JSON mode   │
        │  → { fieldsExtracted, completionPercentage, │
        │      gapsToFill }                           │
        └────────────────┬───────────────────────────┘
                         ▼
        ┌────────────────────────────────────────────┐
        │  Server: create a new draft (mode='upload') │
        │  with extractedFields = parsed result       │
        └────────────────┬───────────────────────────┘
                         ▼
        ┌────────────────────────────────────────────┐
        │  UI transitions to CHAT SURFACE             │
        │  Right panel shows extracted pills          │
        │  Chat agent's first message asks about      │
        │  the first un-filled required field         │
        │  (driven by the state-recap system msg —    │
        │   see SPEC.md §12)                          │
        └────────────────────────────────────────────┘
```

---

## 3. Two intake paths

Both produce the same downstream shape; the FE chooses which based on UX.

### Path A: file upload

- Multipart form-data, field name `jdFile`.
- Server receives a `Buffer` + metadata via `multer` (Express/NestJS) or `@fastify/multipart` (Fastify).
- `parseJd(file)` routes to `unpdf` (PDF), `mammoth` (DOCX), or `Buffer.toString('utf-8')` (TXT).

### Path B: paste text

- JSON body: `{ jdText: string }`.
- No parsing needed — pass straight to the extractor.
- `parsePastedText(jdText)` is a one-line helper that returns the wrapped `ParsedJd` shape for consistency.

The same HTTP endpoint can serve both: detect file vs body and route accordingly.

---

## 4. Library choices

| Concern | Library | Why |
|---|---|---|
| PDF → text | [`unpdf`](https://www.npmjs.com/package/unpdf) | Maintained by the unjs/Nuxt team; TypeScript-native; small clean dep tree. We deliberately avoid `pdf-parse@2.x` (separate-maintainer fork of an abandoned package, ~50 high/critical npm audit findings via transitive deps). |
| DOCX → text | [`mammoth`](https://www.npmjs.com/package/mammoth) | Mature, tiny, MIT-licensed. Standard for `.docx → plain text`. |
| TXT → text | built-in `Buffer.toString('utf-8')` | No library needed. |
| Multipart upload (Fastify) | [`@fastify/multipart`](https://www.npmjs.com/package/@fastify/multipart) | First-party Fastify plugin. |
| Multipart upload (Express / NestJS) | [`multer`](https://www.npmjs.com/package/multer) (already in NestJS via `@nestjs/platform-express`) | Standard for Express-style frameworks. |
| LLM client | [`openai`](https://www.npmjs.com/package/openai) | Same SDK used by Agents 1–3. Works against OpenAI, Anthropic (via openai-compat), or any gateway. |

### Install

```powershell
npm install unpdf mammoth openai
# plus ONE of:
npm install @fastify/multipart       # if using Fastify
npm install multer @types/multer     # if using Express
```

### What's NOT included (out of scope for V1)

- **OCR** for image-only PDFs (no embedded text layer). The parser returns empty text in that case; caller should fall back to "paste manually" UI.
- **Page-by-page extraction.** We merge pages into one blob. To get per-page output later, pass `{ mergePages: false }` to `extractText` and you'll get an array of strings.
- **HTML / RTF / PPT / Pages** formats. Recruiters never send these for JDs.

---

## 5. Files in this folder

Everything you need is in [`jd-bundle/`](./jd-bundle/):

| File | What it is | Lines | Copy strategy |
|---|---|---|---|
| `jd-extractor.prompt.ts` | The Claude system prompt (one large template string) + the `JD_EXTRACTOR_REQUIRED_FIELDS` tuple | ~50 | Copy verbatim |
| `jd-parser.ts` | `parseJd(file)` and `parsePastedText(text)` helpers. Pure functions, no class wrapping | ~60 | Copy verbatim |
| `jd-extractor.ts` | `extractJd(text)` — one openai-SDK call, JSON mode, with completion-percentage + gaps fallback | ~80 | Copy verbatim |

All three files are framework-agnostic (no NestJS, no Express, no Fastify dependencies). Drop them into your prototype's `server/` folder as-is.

---

## 6. Wiring it into the prototype

### Suggested file layout

```
server/
├── jd-parser.ts                   ← from jd-bundle/
├── jd-extractor.ts                ← from jd-bundle/
├── jd-extractor.prompt.ts         ← from jd-bundle/
├── routes/
│   └── extract-jd.ts              ← write this — HTTP route handler
├── orchestrator.ts                ← already exists (see SPEC.md)
└── draft-store.ts                 ← already exists (see SPEC.md)
```

### Route handler (Fastify example)

```ts
// server/routes/extract-jd.ts
import type { FastifyInstance } from "fastify";
import { parseJd, parsePastedText, type ParsedJd } from "../jd-parser";
import { extractJd } from "../jd-extractor";
import { draftStore } from "../draft-store";

export async function extractJdRoute(app: FastifyInstance) {
  app.post("/extract-jd", async (req, reply) => {
    // Accept either a multipart file OR a JSON body { jdText }
    let parsed: ParsedJd;

    const multipart = await req.file().catch(() => null);
    if (multipart) {
      parsed = await parseJd({
        originalname: multipart.filename,
        mimetype: multipart.mimetype,
        size: (await multipart.toBuffer()).length,
        buffer: await multipart.toBuffer(),
      });
    } else {
      const body = req.body as { jdText?: string };
      if (!body?.jdText) {
        return reply.code(400).send({ error: "Provide jdFile (multipart) or jdText (json body)." });
      }
      parsed = parsePastedText(body.jdText);
    }

    const extracted = await extractJd(parsed.text);

    // Create a new draft with extracted fields seeded in.
    const draft = await draftStore.create({
      mode: "upload",
      extractedFields: extracted.fieldsExtracted,
      uploadedFileName: multipart?.filename ?? null,
      uploadedFileText: parsed.text,
      completionPercentage: extracted.completionPercentage,
    });

    return reply.send({
      draftId: draft.id,
      parser: parsed.parser,
      fieldsExtracted: extracted.fieldsExtracted,
      completionPercentage: extracted.completionPercentage,
      gapsToFill: extracted.gapsToFill,
    });
  });
}
```

### Route handler (Express example)

```ts
// server/routes/extract-jd.ts
import type { Express } from "express";
import multer from "multer";
import { parseJd, parsePastedText } from "../jd-parser";
import { extractJd } from "../jd-extractor";
import { draftStore } from "../draft-store";

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

export function mountExtractJdRoute(app: Express) {
  app.post("/extract-jd", upload.single("jdFile"), async (req, res) => {
    try {
      const parsed = req.file
        ? await parseJd({
            originalname: req.file.originalname,
            mimetype: req.file.mimetype,
            size: req.file.size,
            buffer: req.file.buffer,
          })
        : parsePastedText((req.body as { jdText?: string })?.jdText ?? "");

      const extracted = await extractJd(parsed.text);

      const draft = await draftStore.create({
        mode: "upload",
        extractedFields: extracted.fieldsExtracted,
        uploadedFileName: req.file?.originalname ?? null,
        uploadedFileText: parsed.text,
        completionPercentage: extracted.completionPercentage,
      });

      res.json({
        draftId: draft.id,
        parser: parsed.parser,
        fieldsExtracted: extracted.fieldsExtracted,
        completionPercentage: extracted.completionPercentage,
        gapsToFill: extracted.gapsToFill,
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });
}
```

### Wire-up on server boot

```ts
// server/index.ts (Fastify)
import { extractJdRoute } from "./routes/extract-jd";
await app.register(import("@fastify/multipart"));
await extractJdRoute(app);

// or, Express
import { mountExtractJdRoute } from "./routes/extract-jd";
mountExtractJdRoute(app);
```

---

## 7. Hand-off to the chat agent

After the JD is parsed and the draft is seeded, the FE transitions to the chat surface (already exists per `SPEC.md`). Two important integration points:

### 1. State recap reflects the seeded fields

When the chat agent runs its first turn against this draft, the orchestrator's `STATE_RECAP` system message (see `SPEC.md` §12) automatically lists what's filled vs missing. The chat agent skips already-filled required fields and asks only about gaps.

So if the JD provided `name`, `location`, `industry`, `skills`, the recap looks like:

```
# Current draft state (system note — authoritative, follow strictly)

Already filled: name = "Senior Frontend Developer", location = "Berlin, Germany", industry = "Tech", skills = [React, TypeScript, …].
Still missing (required): hiringLimit, employmentType, workingFrom.

Your next turn MUST ask about: hiringLimit. Set quickRepliesMode="single" and offer 2-4 real options as quickReplies.
```

The agent asks about `hiringLimit` first.

### 2. Right panel shows extracted pills in green, gaps in red

The right panel is already wired to read `extractedFields` (see `SPEC.md` §8). Nothing changes — the pills just start partly populated instead of fully empty.

### 3. (Optional) Pre-flight assistant greeting

If you want the agent's FIRST turn after JD upload to acknowledge what was extracted before asking the next question, you can either:

- **(Easy)** Let it happen naturally — the state recap nudges the agent to acknowledge what's filled, and gpt-4.1 usually does.
- **(Explicit)** Programmatically inject a synthetic assistant message into `chatHistory` before the first user turn: `"Got it — I've extracted X, Y, Z from your JD. Now let me grab what's missing — how many people are you hiring?"`. This guarantees a smooth visual transition.

V1 prototype: do the easy version. Upgrade to explicit if user feedback says the transition feels abrupt.

---

## 8. Test scenarios

Place at `prototype/tests/scenarios/jd-ingestion/*.txt` (raw JD texts) and `prototype/tests/scenarios/jd-ingestion/*.expected.json` (expected `fieldsExtracted` after extraction).

### Scenario 1 — Clean JD with all required fields

Input (`sample-jd-clean.txt`):

```
SENIOR BACKEND ENGINEER
Location: Berlin, Germany
Remote-first.

We're hiring 2 senior backend engineers full-time to scale our SaaS platform.

What you'll do:
- Own the Node.js / PostgreSQL services that power our hiring flow
- Pair with frontend on the chat-first wizard
- Operate Kubernetes deployments in production

Must-have:
- 5+ years backend experience
- Strong TypeScript and Node.js
- PostgreSQL at production scale

Nice-to-have:
- AWS / Kubernetes
- Bachelor's in CS or similar

Compensation: 70-90K EUR / year, gross.
Benefits: equity, learning budget, fully remote.
```

Expected (`sample-jd-clean.expected.json`):

```json
{
  "fieldsExtracted": {
    "name": "Senior Backend Engineer",
    "hiringLimit": 2,
    "employmentType": "full-time",
    "workingFrom": "remote",
    "location": "Berlin, Germany",
    "industry": "Tech",
    "skills": [
      { "name": "TypeScript", "importance": 5 },
      { "name": "Node.js", "importance": 5 },
      { "name": "PostgreSQL", "importance": 5 },
      { "name": "AWS", "importance": 2 },
      { "name": "Kubernetes", "importance": 2 }
    ],
    "salary": { "from": 70000, "to": 90000, "period": "year", "currency": "EUR", "salaryType": "gross" },
    "jobSummary": "We're hiring 2 senior backend engineers full-time to scale our SaaS platform.",
    "keyResponsibilities": "- Own the Node.js / PostgreSQL services that power our hiring flow\n- Pair with frontend on the chat-first wizard\n- Operate Kubernetes deployments in production",
    "benefits": "equity, learning budget, fully remote",
    "requirements": {
      "workExperience": { "from": 5, "importance": 5 },
      "education": { "level": "bachelor", "fieldOfStudy": "Computer Science", "importance": 2 }
    }
  },
  "completionPercentage": 100,
  "gapsToFill": []
}
```

### Scenario 2 — Sparse JD missing required fields

Input (`sample-jd-sparse.txt`):

```
Looking for a designer.
Tasks: UI / UX design, brand identity.
```

Expected: completionPercentage = ~28% (only `name` and `industry` arguably; the rest is gaps). `gapsToFill = ["hiringLimit", "employmentType", "workingFrom", "location", "skills"]`.

### Scenario 3 — Pasted text path (no file)

Input: same content as Scenario 1 but sent via `POST /extract-jd` JSON body `{ jdText: "…" }`. Expected output: identical to Scenario 1, with `parser: "utf8"` in the response.

### Scenario 4 — Scanned PDF (no text layer)

Input: a PDF that contains only images.
Expected: parser returns `text.length < 100`. Caller (the route handler or FE) detects this and shows: "Couldn't read this PDF — try pasting the text directly."

### Test runner

```ts
import { parsePastedText } from "../jd-parser";
import { extractJd } from "../jd-extractor";

for (const scenario of scenarios) {
  const parsed = parsePastedText(scenario.input);
  const result = await extractJd(parsed.text);

  // Schema check (use the position-output.schema.json shape for fieldsExtracted)
  // Snapshot check (with tolerance on free-form fields like jobSummary)
  // LLM-judge check on the structured fields
}
```

Same three-layer test pattern as `SPEC.md` §14 — just replace the canned conversation with a canned JD blob.

---

## 9. Edge cases

| Case | Handling |
|---|---|
| **Scanned image PDF** | `parseJd` returns `text.length < 100`. Caller should detect and prompt the user to paste manually. |
| **PDF over 10 MB** | `parseJd` throws. UI shows: "JD file is too large — please trim to under 10 MB." |
| **Unsupported MIME type** | `parseJd` throws an `Unsupported file type` error. UI shows: "Use PDF, DOCX, or TXT." |
| **Empty extracted text** | `extractJd` returns 0% with all required fields in `gapsToFill`. Agent will ask about everything from scratch. Equivalent to chat-from-scratch. |
| **JD in a different language** | Out of scope V1. The extractor prompt is English-only. Recruiters using non-English JDs should switch to the chat path for now. |
| **Multi-position JD** ("Hiring 5 frontend AND 3 backend engineers") | The extractor will pick whichever it sees first and may report wrong totals. Out of scope V1 — single-position only. |
| **JD asks for a salary range only in disclaimers ("salary commensurate with experience")** | `salary` is omitted. `gapsToFill` does not include `salary` (it's optional). |

---

## 10. Why this is a separate doc (and not folded into SPEC.md)

The chat path is the V1 happy path; JD ingestion is an alternate entry point. Folding both into one doc would clutter the chat section with file-upload concerns that don't affect 80% of recruiters. Keeping them separate also means:

- The coding agent can ignore this doc entirely if you're building chat-first first.
- The library choices (`unpdf`, `mammoth`) are localized to the JD path — nobody else needs them.
- Test scenarios for JD ingestion are self-contained — no cross-contamination with chat scenarios.

— end of doc —
