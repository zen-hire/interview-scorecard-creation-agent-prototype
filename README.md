# Interview Scorecard Creation Agent — Prototype

Chat-first AI wizard for creating structured interview scorecards. Recruiter talks to the bot to define a role, pick the competencies that matter, and get an AI-drafted set of interview questions grouped into Demo / Default / Speech Processing groups — with per-(question, competency) rubrics ready for AI scoring.

Forked from the position-creation-agent-prototype; reuses the same chat surface, right-panel pill pattern, and AssemblyAI LLM Gateway routing. Domain is interview-scorecard-creation, not position-creation.

## Status

**Work in progress.** Phase 1 (fork + scaffold) is done. Phases 2-7 (schema → chat prompt → panel extractor → right-panel rendering → edit modal → finalize with Lexical wrapping) are in flight.

## Output shape — V1 target

Targets the production "preinterview test" shape. Each scorecard has:
- Test-level metadata (name, role, time limit, audio-only flag, percentile bands, antifraud)
- 3 question groups: Demo (warm-up), Default (the real role-specific scenarios), Speech Processing (generic personality / values Qs)
- Per-question fields: text, time limit, prep time, importance, list of competencies measured
- Per-(question, competency) rubric (`customSkillsContext`) — AI-drafted, user-editable
- Competencies (microDims): name, description, type (competency / value), category (Soft / Hard / Personality / Language), AI scoring rubric (0-25 / 25-50 / 50-75 / 75-100 bands)

## Architecture

```
client/           Vite + React + TS + Tailwind (port 5183) — standalone preview, a DEAD END (canon UI is the position app's ScorecardPanel)
server/           Node + Express + TS (port 3002) — the shared interview service; AssemblyAI LLM Gateway routing
```

Same three agents as position-creation: Chat (Agent 1, streaming), Panel Extractor (Agent 3, per-turn JSON), Final Extractor (Agent 2, one-shot at finalize).

## Run

```pwsh
npm install
npm run dev
#   server:  http://localhost:3002   (the port the position app's seam expects)
#   client:  http://localhost:5183
```

## Models

| Agent | Model | Fallback | Why |
|---|---|---|---|
| Chat | `gpt-5.1` | `claude-sonnet-4-6` | Streaming + strict `json_schema` |
| Panel | `claude-sonnet-4-6` | `claude-haiku-4-5-20251001` | Per-turn JSON, heavy generation |
| Final | `claude-sonnet-4-6` | `gpt-5.1` | One-shot strict JSON |

The chat agent used to default to `gpt-4.1`. On 2026-08-04 the AssemblyAI
gateway began rejecting `response_format` for that model, which broke the whole
wizard — see below.

## Resilience & health (ZEN-317)

Every LLM call goes through one chokepoint, `server/lib/llm-client.ts`. Nothing
calls `gateway.chat.completions.create()` directly. That is where model choice,
fallback, cost accounting and failure logging live.

**Model fallback.** If the primary model rejects the *shape* of our request
(a 4xx — "this model does not support `response_format`"), the call is retried
once on the configured alternative and `llm.model.fallback` is logged. A 5xx, a
timeout or a dropped socket does **not** trigger a fallback: swapping models
during a real outage would hide the outage. A streaming call only falls back if
it failed before the first token reached the browser.

**Health.** `GET /api/health` sends a real, minimal (`max_tokens: 1`) request to
each configured model **using the request shape that agent actually sends** —
including `response_format`. Probing without it would have sailed straight past
the 2026-08-04 incident. Probes are lazy (on request) and cached for 60s, so
`tsx watch` restarts don't burn tokens. Response adds `modelsOk`, `degraded` and
a per-model `models[]` array; `ok` still just means "the server is up".

**Cost cap.** `DRAFT_COST_CAP_CENTS` is now enforced. Spend is tallied per draft
against the price table in `server/lib/llm-cost.ts`; once a draft reaches its
cap, further LLM calls are refused with `code: "cost_cap_reached"` and
`draft.cost.capped` is logged. Prices go stale — update them in that one file.

**Errors reaching the UI.** The SSE `error` event carries
`{ message, code, retryable, agent }`. `message` is always safe to render
verbatim — HTTP statuses, SDK wrapper text, stacks and provider bodies go to the
session log only. A failed turn rolls back the user's message, so retrying the
same text loses nothing and duplicates nothing.

### Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `CHAT_MODEL` / `PANEL_MODEL` / `FINAL_MODEL` | see table above | Primary model per agent |
| `CHAT_MODEL_FALLBACK` / `PANEL_MODEL_FALLBACK` / `FINAL_MODEL_FALLBACK` | see table above | Alternative model. Set to empty string to disable fallback for that agent |

> **A fallback naming the same model as its primary is treated as no fallback.**
> It cannot help — re-sending an identical request to an identical model fails
> identically and bills a second call — so it is disabled and reported as
> `status: "collapsed"` in `/api/health`, with a warning on the startup banner
> naming both variables. Worth knowing because it happens easily: pinning
> `PANEL_MODEL=claude-haiku-4-5-20251001` collides with that agent's default
> fallback.
| `DRAFT_COST_CAP_CENTS` | unset = no cap | Per-draft LLM budget in cents |
| `HEALTH_PROBE_ON_STARTUP` | `false` | Probe all models once at boot instead of only on `/api/health` |

## Tests

```pwsh
npm test              # everything — free layers first, then the LLM scenarios
npm run test:schema      # schema fixtures       (free)
npm run test:resilience  # errors/fallback/cost  (free, stubbed gateway)
npm run test:failures    # SSE + health probe    (free, stubbed gateway)
npm run test:scenarios   # canned scenarios      (COSTS REAL MONEY — live gateway)
```

`tests/run-all.ts` runs the free layers first on purpose: a failure
short-circuits the run before anything is billed.
