# Interview Scorecard Creation Agent — Specification

> **What this is.** The specification for the AI agent that builds a ZenHire
> **preinterview test** (a "scorecard") by conversation, instead of a ZenHire staff
> member building it by hand.
>
> **Status of this document.** Written 2026-08-05. It describes **intent**, not the
> current state of the code. Every section carries a status marker:
>
> | Marker | Meaning |
> |---|---|
> | ✅ **IMPLEMENTED** | built and working today |
> | 🔨 **SPECIFIED — NOT YET BUILT** | decided, not yet in code |
> | ❓ **OPEN** | deliberately undecided; do not resolve it by implementing |
>
> **Do not treat an ❓ as an invitation to pick.** Those are recorded as open because
> someone has to decide them, and it is not whoever picks up the next ticket.

---

## 1. What this agent is for

ZenHire staff hand-build every preinterview test today. Customers cannot do it
themselves — not because the UI is missing, but because **deciding which question
measures which competency is expert work**. That was a deliberate product decision,
not an oversight: recruiters are not psychologists.

The bet of this project is that the judgement can be handed to an AI we train and
correct, rather than to individual recruiters.

**Primary user:** a recruiter building a preinterview test for a position they have
just created. **Today:** ZenHire staff, doing it on their behalf.

**Success:** a recruiter creates a usable preinterview test unaided, whose
competencies match the position it was created for.

---

## 2. Where the code lives — two repos, one seam ✅

The agent is split across two repositories joined by **HTTP, not shared code**.

```
Browser
  │  only ever talks to the position server
  ▼
POSITION SERVER  (position-creation-agent-prototype, :3001)
  │  server-to-server HTTP
  ▼
INTERVIEW SERVICE  (this repo, :3002)
```

| Concern | Repo |
|---|---|
| The agent — prompts, turn order, extraction, output shape | **this repo** |
| The recruiter-facing UI (`ScorecardPanel.tsx`) | `position-creation-agent-prototype` |
| The seam | `position-creation-agent-prototype/server/lib/interview-service-client.ts` |
| The wire contract | `position-creation-agent-prototype/CONTRACT.md` |

**Rule for any change:** backend behaviour lands **here** (one copy, every caller
gets it). UI lands in the position repo's `ScorecardPanel.tsx`.

**This repo also contains its own client** (`client/`). It is a **dead end** — a
leftover from before the position repo became the canonical surface. Do not invest
in it. It is retained only because the backend is convenient to exercise standalone.

**Why the split is kept:** this service is designed to be portable. `CONTRACT.md`
promises that porting it means changing one file and filling three stubs. The
near-term direction is that ZenHire's ATS calls a set of MCPs, and this agent
becomes one of them — so **the agent's logic must stay separable from its
transport**. Do not give this service a database, and do not let it import from the
position repo.

---

## 3. The three agents ✅

| # | Agent | Style | Runs | Produces |
|---|---|---|---|---|
| 1 | **Chat** | streaming | every turn | the chat bubble text + quick-reply chips |
| 2 | **Final extractor** | one-shot | at finalize | the canonical output JSON |
| 3 | **Panel extractor** | one-shot | every turn | the scorecard state the right-hand panel renders |

Agent 1 writes **only** conversation. It never writes interview questions — those
come from Agent 3 and appear in the panel.

### 3.1 Turn order is serialised, deliberately ✅

Every turn runs **Agent 3 first, then Agent 1.**

An earlier version ran them in parallel to save ~2 s per turn. That produced a stale
read: the state summary handed to Agent 1 was built from the state at the *end of the
previous turn*, so when the user's message answered the question Agent 1 was about to
ask, it asked it again anyway.

Serialising makes the recap correct by construction. **Do not "optimise" this back
into parallel.** Every production form-filling platform orders it the same way —
extract, update state, then respond — and parallelism is only safe when the branches
write disjoint state, which these do not.

### 3.2 Two fast paths claw back the latency ✅

- **Chip applier.** If the user clicked a chip the bot offered, and the field can be
  applied deterministically, Agent 3 is skipped entirely. No LLM call. This covers
  roughly 80% of turns.
- **Skip-when-not-editing.** Once the scorecard is fully drafted, a message with no
  edit intent ("looks good", "thanks") skips Agent 3. Agent 1 still replies.

---

## 4. The conversation ✅

The agent asks **four** things, then generates everything else in one pass:

1. **Name** — what to call this scorecard
2. **Role** — the target position ❓ *(see §9 — this field is under review)*
3. **Interview type** — 1-way audio / 1-way video / 2-way live
4. **Total time** — the budget the questions must fit inside

Then a **trigger turn**: the bot announces it is drafting, and Agent 3 emits
the questions and the mapping in a single pass.

**Who chooses the competencies depends on where the draft entered** (ZEN-368,
per the epic's §13 decision — `job data → the recruiter → (never) AI guesses`):

- **Position entry (Flow B):** inherited from the position. No ask step — the
  job data already decided.
- **Test-library entry (Flow A):** there is no job data, so after the four
  basics the agent **asks** and the recruiter **picks** from the company's
  competency library (or creates a new entry). The agent never proposes: the
  ask turn carries no chips, and the picker renders only the library.
- **Bare drafts** (this repo's smoke tests): no ask step; generation warns
  (ZEN-322 AC5).

### 4.1 The Flow A ask step and the no-match rule ✅ *(mechanism provisional)*

The test-library create payload carries the company's **competency catalog**
(names + descriptions + categories) across the seam. The draft starts
**anchored to the empty set** — the model may never author the list; the
recruiter's pick (a manual PATCH of `competencies`) is what the anchor learns
(`flowA.competencies.picked`), and generation refuses while it is empty.

When the recruiter asks in chat for a competency the library does not have,
the chat agent — reading the catalog from its state note — offers the **2-3
closest existing entries** as chips, each explained in a short phrase from its
description, plus a final chip of the pinned shape `Create "<term>"`. The
position app intercepts that chip and opens its create modal (name + category
+ **required** description); the created entry joins the library for good.

> ⚠️ **Provisional** (product owner, 2026-08-06): approved with an explicit
> note that it may be reworked. The AI-assisted "fill these fields for me"
> inside the create modal is deliberately NOT built — how much context that
> generation call receives is an open decision (ZEN-368 AC5b); see §9.

### 4.2 Flow modes ✅

`flowMode` is `quick` (default) or `guided`. Guided walks the recruiter through
reviewing competencies → questions → mapping step by step. Quick generates
everything and lets them tweak.

---

## 5. The data model

### 5.1 Competencies — inherited, never invented ✅

A competency reaching this service is **already resolved** by the position side:

```ts
{
  id: string,              // identity — NEVER for lookup, see below
  name: string,
  description?: string,    // omitted entirely when absent; never null, never ""
  category: MicroDimensionCategory,
  classification: 'hard' | 'soft' | 'exclude',
  importance: number       // 1–5, carried from the position's skill weight
}
```

**The id is carried for identity, never for lookup.** This service must never gain
database access to resolve it. Two reasons, and both matter:

1. It is deliberately a black box reached only over HTTP. A lookup breaks both that
   boundary and the porting story.
2. A snapshot is arguably **more correct**. The scorecard was authored against the
   definition that was true at authoring time. A description someone rewrites a year
   later must not silently change what an existing scorecard means.

**Category values are production's, verbatim** — `Job Related Skills - Soft`,
`Job Related Skills - Hard`, `Personality Traits & Culture Fit`,
`Cognitive abilities`, `Language skills`.

### 5.2 Questions — three groups ✅

| Group | Purpose | Editable by the recruiter |
|---|---|---|
| `demo` | warm-up, so the candidate meets the platform | **no** — fixed platform text (decided 2026-08-06) |
| `default` | the role-specific scenarios; the heart of the test | **yes** |
| `speechProcessing` | fixed personality/language block | **no** — system-supplied |

Each question carries text, category, `timeLimit`, `preparationTime`, importance,
group, and `competenciesMeasured`.

### 5.3 Per-(question, competency) scoring guidance 🔨

For every competency a question measures, the agent writes a short note on **what to
look for when scoring that competency on that question**. Example, on a debugging
scenario measuring Problem Solving:

> *"Look for a structured root-cause approach, not just patching the symptom. Bonus
> if they ask clarifying questions before proposing a fix."*

This is the question-specific half of the expertise the project exists to automate.
The durable half is the competency's own `description`, which the scorer also
receives.

**Currently generated, currently invisible.** The panel maintains the array but never
renders it. Making it visible and editable is decided and specified — not yet built.

---

## 6. Time budget ✅

The sum of `timeLimit + preparationTime` across every question must fit inside the
recruiter's total. When the model overshoots, a deterministic clamp applies
**shrink-don't-drop**: reduce the longest question's timings toward floors, and only
drop a question when everything is at floor. Never drop the demo question; drop
speech before default.

**Built (ZEN-321):** preparation time **counts** toward the total — one exported
definition (`totalDurationSeconds`) shared by the clamp, the prompt bands and the
tests. See §8.1 for the divergence this creates with the ATS.

---

## 7. Decisions and their reasons

Each of these was decided deliberately. The reason is recorded so it can be argued
with rather than merely obeyed.

### 7.1 The AI never chooses competencies — who does depends on the entry ✅

**Revised 2026-08-06** (the epic's §13 decision, from the product owner's
superior). The original form of this decision — "the recruiter does not choose
competencies, ever" — is superseded. What endures is the principle:

> **job data → the recruiter → (never) AI guesses.**

- **From a position (Flow B):** the position's own competencies are inherited.
  The recruiter prunes and re-weights; nobody re-picks from scratch.
- **From the test library (Flow A):** there is no job data, so the recruiter
  IS the source — they pick from the library (and can create; ZEN-368). Still
  strictly better than a model guessing from a role string.
- **Never** does the agent fall back to its own intuition for the set. What
  remains expert work — and stays with the AI — is which QUESTION measures
  which competency, and what to look for when scoring it.

Recorded so neither half is "fixed" later: the picker is not a betrayal of the
old decision, and the old decision must not be restored over the picker.

### 7.2 Competencies are inherited from the position ✅

**Why:** ZenHire's automation chain runs position creation → hiring flow → test
recommendation → preinterview, and the recommendation engine selects tests **by
competency**. A preinterview whose competencies were invented from a role string
cannot participate in that chain — it measures something unrelated to what the
position needs.

### 7.3 Competency descriptions travel with the competency ✅

**Why — this is a correctness argument, not a quality one.** Two AI steps handle the
same competency and, before this decision, they saw different things:

| Step | Saw |
|---|---|
| the agent **writing the question** | the name only |
| the ML scorer **grading the answer** | name + description + per-question context |

If a company's "Communication" means *stakeholder* communication, and the
question-writer — seeing one word — writes about *written clarity*, the candidate is
scored on a dimension the question never probed. Both halves look reasonable alone;
the defect exists only between them, and nothing surfaces it.

Feeding the description to the author aligns author and grader.

### 7.4 The demo question is fixed text ✅

**Why:** it is always the same question. Generating it fresh each time adds cost,
latency, and variance for no benefit — and forgetting the demo group is a recurring
manual-authoring mistake that hardcoding removes.

**The text** (reinstated from the ATS, where it currently sits commented out):

> *"This is the demo question, just to make you familiar with the platform. Tell us
> something about yourself."*

**Built (ZEN-319):** the model never authors it; the server inserts and re-pins
exactly one demo question at the same chokepoints that enforce the
speech-processing policy (`server/lib/demo-question.ts`). Two decisions from
the product owner, 2026-08-06:

- **Read-only.** The same warm-up for every company; the panel renders the
  demo row without edit/delete controls. (Closes what §9 used to list as open.)
- **It measures nothing.** A warm-up answer evidences no competency;
  `competenciesMeasured` is pinned empty in prompt and code.

### 7.5 The speech-processing group is system-supplied and read-only 🔨

**Why:** the ATS **hardcodes** four speech-processing questions and creates them
automatically when a preinterview test connects to AI. It also attaches the three
English competencies (Fluency, Vocabulary, Pronunciation) alongside them. Its save
path explicitly filters out anything marked speech-processing, on the grounds that it
adds them itself.

So an agent that authors speech questions is writing content production discards —
and a UI that lets the recruiter *edit* them is lying about what will ship.

**The behaviour:**

- The agent does **not** author these questions, and does **not** invent the English
  trio anywhere — including on demo or default questions, which it currently does
  with no production equivalent.
- The group is **shown in full** so the recruiter can read exactly what candidates
  will be asked. They currently have no way to know.
- Edit and delete are **disabled**. The measured competencies are shown but not
  editable.
- The recruiter is **asked** whether to include the block — not assumed.
- Its cost is **disclosed**: 4 questions × 60 s = **240 s** as the ATS counts it.

> **⚠️ This constraint is expected to change.** An upcoming algorithm will let the
> speech-processing group measure competencies beyond the language trio, and possibly
> allow edited questions. When that lands, this section is rewritten: the block
> becomes editable and measures arbitrary competencies. **Model the restriction as a
> capability flag, not as an assumption baked into prompts and UI copy** — the intent
> is to flip a flag, not to unpick a design.

### 7.6 Competency importance is a recruiter-editable weight ✅

Carried from the position's skill importance, 1–5, adjustable in the panel. Settled;
it was briefly an open question and is not one.

---

## 8. Divergences from the ATS — known, deliberate, unresolved

These are places where this agent and the production ATS disagree. Each is recorded
with numbers so integration is a decision rather than a discovery.

### 8.1 Total time is computed differently ✅ *(agent side; ATS reconciliation is Phase B)*

- **This agent:** `timeLimit + preparationTime`, summed — one exported
  definition, `totalDurationSeconds()` in `server/lib/time-budget.ts`
  (ZEN-321). The deterministic budget clamp, the prompt's allocation bands and
  the tests all use it; the server-supplied demo question (60+10 = 70 s) and
  the speech block, when present, count like any other questions.
- **The ATS:** `timeLimit` only. `calculateQuestionTimeLimit` /
  `calculateTestTimeLimit` in `zenhire-api/src/app/shared/utils/helpers.ts`
  never add preparation time.

**The exact numbers, worked:** the ATS's own four speech questions are 60 s
answer + 10 s preparation each → **280 s here, 240 s there** for the identical
block. Every question diverges by exactly its `preparationTime`.

**Decision (2026-08-04, reconfirmed 2026-08-06): count preparation time**,
because it reflects what the candidate actually spends — accepted knowingly
that fewer questions fit a given budget (a 5-minute test holds the demo plus
one scenario question). The ATS side must be reconciled at integration
(Phase B) or the difference made explicit to the recruiter — that half is
deliberately not done here.

### 8.2 The save contract is narrower than this agent's output 🔨

The ATS endpoint that turns an agent scorecard into a real test accepts a flatter
shape than this agent produces. Known losses:

| Produced here | Fate at the ATS |
|---|---|
| scorecard `name` | overwritten with `Test for <position>` |
| `totalTimeLimit` | no field |
| `interviewType` | no field |
| competency `importance` | no field |
| question `importance` | no field — **hardcoded to `1` on save** |
| `group` (demo vs default) | only an `isSpeechProcessing` flag survives; **`isInDemo` hardcoded `false`** |
| per-(question, competency) guidance | **no field** — though the database has a home for it |

**The guidance loss is the significant one.** The ATS stores it
(`willBeScoredByAiMicroDimIds[].customSkillsContext`, which feeds the custom-skills
scorer) but the save path never writes it. Storage exists; the doorway is too narrow.

**Built (ZEN-323).** Finalize now also emits `atsPayload` — the body Phase B
POSTs, targeting the **fixed-up single door** (product owner's decision,
2026-08-06: this door's format plus its repairs, not the ATS's multi-call
test-building endpoints and not a new save path). Everything without a slot
rides in one marked `zenhire_extensions` area — the rubric guidance above all —
never silently dropped. Mapping: `server/lib/ats-payload.ts`; schema tripwire:
`server/schemas/ats-save-payload.schema.json`; and the field-by-field repair
spec for Phase B's B1/B4 (including `job_description` becoming optional, the
`english_assessment` double meaning, and the door's quote-unsafe Lexical
wrapping) is **[`docs/ats-contract-gaps.md`](docs/ats-contract-gaps.md)** —
the written input to the contract change.

Related decision (AC7): `2-way-live` keeps its code path but is no longer
offered as a chip — it has no home in the ATS data model yet.

### 8.3 The prototype's competency resolution is a stand-in ✅

Production reconciles a position's skills by **semantic vector search** over
`name + description`, tenant-scoped, reusing above a relevance threshold and creating
tenant-scoped competencies below it, with an LLM classifier assigning a category when
the source has none.

The prototype has no database and no embeddings. It uses **name matching plus
create-if-missing** with synthetic ids. This is a deliberate simplification, not the
intended design — at integration, production's real recommender replaces it, and the
synthetic ids are replaced by real ones.

**Two production behaviours worth knowing before integration:**

- A shared/global competency is **never mutated and never duplicated**. When one lacks
  a category, production infers it **in memory for that one use**.
- Consequence: an uncategorised global competency stays uncategorised indefinitely,
  and every position that touches it re-infers independently — an LLM call each time,
  and two positions could land on different categories for the same competency.

---

## 9. Open questions — do not answer these by implementing ❓

- **The `role` field.** Clients reuse one preinterview test across many roles, so a
  required per-test role may be the wrong model. Keep, drop, or repurpose is
  undecided. **Deferred by the product owner.** Do not make `role` load-bearing while
  it is open.
- **How much context the competency-CREATION call receives** (ZEN-368 AC5b) — the
  role, the competencies already on the test, the conversation, or some combination.
  Asked of the product owner's superior 2026-08-06, unanswered. Until it lands, the
  create modal is manual-only (no "fill with AI"), and creation goes through the
  shared ATS creation service at integration (ZEN-362) — never a second generator.
- **Deployment model.** Separate service, or folded into the main API? Undecided.
- **What `job_description` should carry**, given the ATS save contract requires it and
  this agent has no such concept.
- **EU AI Act ownership.** AI systems evaluating candidates in employment are
  high-risk. This agent generates both the questions and the scoring criteria.
  Transparency, human oversight and record-keeping obligations need a named owner.

---

## 10. Integration — what to port and what to rebuild

For whoever integrates this into the ATS, which may not be the person who built it.

**Port:**

- **This service, whole.** It is designed for it — see `CONTRACT.md`: one file, three
  stubs.
- **The seam** (`interview-service-client.ts`), as the reference implementation of how
  a caller talks to this service.

**Rebuild, do not port:**

- **The UI.** `ScorecardPanel.tsx` is a **UX specification**, not source to copy. The
  ATS has its own chat surface, its own panels and its own design system, and the
  standing instruction is to reuse those rather than write new ones. Read the panel
  for behaviour; build with ATS components.
- **Competency resolution.** The prototype's name-matching stand-in is replaced by
  production's existing tenant-scoped recommender, which already exists and already
  names interview scorecards as an intended consumer.
- **The seed.** Production's reconcile output replaces the prototype's fixture lookup.

**Widen, at the ATS:**

- The save contract, per §8.2 — most importantly a field for the per-(question,
  competency) guidance, whose storage already exists.
- The reconcile output, by one field, so it returns the `description` it already reads.

**Gate, at the ATS:**

- Behind the **`Agentic Assistant`** plan feature flag. This is a paid feature; not
  every company gets it.
- Behind the **`Test`** role permissions. A user who cannot create a test must not be
  able to create one via the agent. **The agent must not become a permission bypass** —
  a conversational surface makes it easy to forget the check the equivalent form
  already enforces.

---

## 11. What this supersedes

An earlier attempt exists in the ATS — a `scorecard-agent` resource wired to an
external conversational service, in production since 2025-06-02. **It is not the
target.** It has no working UI, its save endpoint is internal-staff-only, and its
conversation lives on a separate service behind an environment URL.

What is worth taking from it is its **contract and its lessons** — particularly that
its save path already filters speech-processing content, which is what revealed the
constraint in §7.5. Not its code.

Do not rediscover it and assume it is the destination.
