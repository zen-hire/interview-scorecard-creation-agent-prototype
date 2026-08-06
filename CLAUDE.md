# interview-scorecard-creation-agent-prototype — Claude operating rules

**What this repo is:** the **shared backend service** of the Interview Scorecard
Creation Agent — the AI that builds a ZenHire preinterview test ("scorecard")
by conversation. One copy of the agent; every UI calls it **over HTTP** on
**port 3002**. Its own `client/` is a **dead end** kept only as a standalone
preview — the canon, recruiter-facing UI is `ScorecardPanel.tsx` in
`position-creation-agent-prototype`.

**Which side of the seam you are on:** the BACKEND. Prompts, extraction, turn
order, guards, output shape live HERE and land once for every caller.
Recruiter-facing UI changes belong in the position repo. The wire contract is
frozen in **`position-creation-agent-prototype/CONTRACT.md`** — the canonical
integration doc; change shapes only in step with it.

**Status:** UX-reference **prototype**, not a shipped product. The UX must work
as the prototype demonstrates (the superior's constraint); the SHIPPED
implementation reuses the production `position-assistant` (`zenhire_api`) and
its `zenhire_app` surface. `SPEC.md` here is the canonical product spec — every
section carries ✅ IMPLEMENTED / 🔨 SPECIFIED / ❓ OPEN markers; trust them, and
never resolve an ❓ by implementing.

## Architecture — three agents, serialised on purpose

| Agent | File | Runs |
|---|---|---|
| 1 — Chat (streaming) | `server/agents/chat-agent.ts` | every turn, AFTER Agent 3 |
| 3 — Panel Extractor | `server/agents/panel-extractor.ts` | every turn (unless skipped), BEFORE Agent 1 |
| 2 — Final Extractor | `server/agents/final-extractor.ts` | once, at finalize |

**The turn order (extract → then respond) is deliberate — do NOT parallelise
it.** Running Agents 1 and 3 in parallel produced a stale-read race: the chat
agent's state-recap was built from the PREVIOUS turn's fields, so it re-asked
questions the user had just answered. Serialising makes the recap correct by
construction (`server/orchestrator.ts` documents the incident). Latency is
clawed back by two fast paths instead:

- **the chip applier** (`server/lib/chip-applier.ts`) — an exact chip-click is
  applied deterministically, skipping Agent 3 entirely (~80% of turns);
- **the no-edit-intent skip** — once the scorecard is generated, conversational
  turns skip Agent 3.

**The draft store is the guard chokepoint** (`server/draft-store.ts`
`setExtractedFields`): every AI write passes the speech-processing policy, the
demo-question pin, the inherited-set anchor and the mapping guard there —
however the write got emitted. Do not add a write path that bypasses it.

## Standing product constraints (all enforced in code — do not relitigate)

- **Competencies are never invented by the AI.** The governing principle is
  `job data → the recruiter → (never) AI guesses`. Position entry (Flow B):
  inherited from the position. Test-library entry (Flow A): the agent ASKS and
  the recruiter picks/creates. Each draft carries an **anchor**
  (`inheritedCompetencyKeys`) the model cannot write; names outside it are
  stripped and logged. Removal is undoable (RESTORE ≠ INVENT).
- **The demo question is fixed platform text** (`server/lib/demo-question.ts`),
  read-only for the recruiter, measures NO competencies, exactly one per
  scorecard, inserted server-side.
- **The speech-processing group is system-supplied** by the ATS (its four
  hardcoded questions + the English trio). The agent never authors it and no
  position competency may sit on it. The whole restriction keys off ONE flag —
  `SPEECH_PROCESSING_AUTHORABLE` in `server/lib/speech-processing.ts` — which
  the upcoming ATS algorithm will flip; do not hardcode the restriction
  anywhere else.
- **Competency importance is a recruiter-editable 1–5 weight** (BKL-014),
  shown with steppers in the canon panel. (An earlier note claimed it was
  "stored but not displayed" — that is stale; the steppers shipped.)
- **Total time counts preparation time** (`totalDurationSeconds`,
  `server/lib/time-budget.ts`) — the ATS counts answer time only; divergence
  recorded in `SPEC.md` §8.1.
- **The chat reports only what actually changed** — the orchestrator computes
  a deterministic turn-diff and the chat prompt binds narration to it. A
  claimed change over a no-op is a logged defect
  (`chat.change.reported_mismatch`).
- **Finalize also emits `atsPayload`** — the fixed-up ATS save-door body
  (`server/lib/ats-payload.ts`; field-by-field door repairs in
  `docs/ats-contract-gaps.md`).

## Reuse contract (the superior's standing instruction)

Write new code ONLY where position-creation has none. The chat surface, panel,
field/pill components, SSE/turn communication logic are the shared chassis —
reuse them; the reuse TARGET at integration is the **production**
`position-assistant` implementation, not the position prototype this repo was
forked from. The per-component inventory is ZEN-336.

## MCP direction (design constraint, not a deliverable)

The near-term direction is that the ATS calls a set of MCPs and this agent
becomes one. **Keep the agent's logic separable from its transport** — the
service is deliberately a black box reached over HTTP with no database access
(competency ids are carried for identity, never looked up). Do not build an
MCP server now, and do not bake in anything that would force a rewrite to add
one.

## LLM gateway & models

All model calls go through the **AssemblyAI LLM Gateway** (OpenAI-compatible)
via the chokepoint `server/lib/llm-client.ts` (cost accounting, fallback on
request-shape rejection, failure logging — never call the gateway directly).
Model choice per agent: `server/lib/gateway.ts`. Known live issue (2026-08-05):
the gateway rejects `response_format` for `gpt-4.1` with a bodyless 400 —
use `claude-sonnet-4-6` for anything needing strict JSON. `/api/health` probes
each configured model's request shape.

## Ports, running, tests

- Server: **3002** (the port the position app's seam expects; `.env` PORT).
  The dead-end preview client: 5183, proxying `/api` → 3002.
- Run standalone: `npm run dev`. As the interview module: the position repo's
  `npm run dev:all` launches this server as a child process (`--persist
  drafts.json`).
- Tests: **custom tsx runner, no framework** — `npm test` runs
  `tests/run-all.ts`. Order is load-bearing: free stubbed suites first, the
  LLM-billed canned scenarios LAST. New tests follow the house style (plain
  tsx script, ✓/✗ lines, non-zero exit) and join the free layer unless they
  genuinely need the gateway.
- Session logs: JSONL per draft under `logs/` (`npm run logs`). Event names
  are typed in `server/lib/session-log.ts` — extend the union, don't freelance.

## Known gaps

- **No deployment target** — the prototype runs on dev machines only. The
  deployment model (separate service vs folded into `zenhire_api`) is a
  deliberately open question on the epic; do not assume one.
- **No auth, in-memory/file draft store** — fine standalone; a hard gate
  before anything is exposed beyond localhost.
