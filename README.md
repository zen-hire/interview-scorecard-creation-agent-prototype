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
client/           Vite + React + TS + Tailwind (port 5173)
server/           Node + Express + TS (port 3001) — AssemblyAI LLM Gateway routing
```

Same three agents as position-creation: Chat (Agent 1, streaming), Panel Extractor (Agent 3, per-turn JSON), Final Extractor (Agent 2, one-shot at finalize).

## Run

```pwsh
npm install
npm run dev
#   server:  http://localhost:3001
#   client:  http://localhost:5173
```

## Models (same as position-creation)

| Agent | Model | Why |
|---|---|---|
| Chat | `gpt-4.1` | Streaming + tool calls |
| Panel | `claude-haiku-4-5-20251001` | Per-turn JSON |
| Final | `claude-sonnet-4-6` | One-shot strict JSON |
