# Handoff — Interview Scorecard Creation Agent epic

**Written 2026-08-06. Substantially revised 2026-08-07** (pre-vacation ticketing pass).
For whoever picks up implementation of this epic — human or agent. Read it end to end
before touching code.

> **If you read the 2026-08-06 version of this file, re-read §3.** Three of its "locked
> decisions" had already moved by the time it was written, and two more moved on 2026-08-07.
> The epic's Linear description is newer than this brief was, and **the epic always wins.**

---

## 1. What you are building

An AI agent that builds a ZenHire **preinterview test** (a "scorecard") by talking to a
recruiter, instead of the recruiter hand-authoring questions. It exists as a working
prototype across two repos and is being hardened toward ATS integration.

**Linear project:** `[EPIC-interview-scorecard-agent] Interview Scorecard Creation Agent`
(team **ZEN**). **Read the project description first — it is the decision log, and it is the
authority. This brief summarises it and can drift; the epic cannot.**

**Canonical spec:** `interview-scorecard-creation-agent-prototype/SPEC.md`. Every section is
marked ✅ IMPLEMENTED / 🔨 SPECIFIED-NOT-BUILT / ❓ OPEN. Trust those markers.

---

## 2. Topology — two repos, one HTTP seam

| Repo | Port | Holds |
|---|---|---|
| `position-creation-agent-prototype` | 3001 | **the UI**, incl. `client/src/components/ScorecardPanel.tsx` |
| `interview-scorecard-creation-agent-prototype` | 3002 | **the agent backend** — prompts, extraction, output shape |

Wire contract: `position-creation-agent-prototype/CONTRACT.md`.

**Where to make a change:** backend behaviour → the interview repo. Recruiter-facing UI →
`ScorecardPanel.tsx` in the position repo. Do not fork one into the other.

Three agents inside the backend: **Chat** (streaming), **Panel Extractor** (per-turn JSON),
**Final Extractor** (one-shot on finalize). Turn order is **serialised** — Agent 3 then
Agent 1 — deliberately, to avoid a stale read. Do not parallelise it.

Models go through the **AssemblyAI LLM Gateway** (OpenAI-compatible). Known live issue: the
gateway rejects `response_format` for `gpt-4.1` (2026-08-05) and returns a bodyless 400 /
502. Use `claude-sonnet-4-6` for anything needing strict JSON.

**Branch (all repos):** `interview-scorecard-agent/dp`. Mirror the same branch name in every
repo you touch. Never commit or push to a shared/integration branch.

---

## 3. Locked decisions — do NOT reopen these

Settled with the product owner and her superior. If you are about to re-ask one, the answer
is here. **Items marked 🔄 changed on 2026-08-07 — the old wording is shown so you recognise
it if you meet it elsewhere.**

1. 🔄 **Two entry points, both canon — and Flow A has TWO sub-paths.**
   **Flow A** — from the **test library**. The recruiter either types a **custom role** as
   free-text context, **or selects an existing position**. Selecting a position
   **collapses into Flow B** and inherits everything from it.
   **Flow B** — from inside a position; competencies **inherited**, then offered.
   *(Epic §13. The 2026-08-06 brief said Flow A was free-text only — that was already
   wrong when written.)*
   **How the choice is made (decided 2026-08-07):** the **chat asks**; the **panel reflects**
   the answer and carries a **swap** control to change it later. Swapping away from a position
   **clears the competencies it brought**, behind a confirmation naming how many. See ZEN-368.

2. **The AI never picks the competencies.** Governing principle:
   `job data → the recruiter → (never) AI guesses`. In Flow B they come from the position;
   in Flow A the agent **asks** and the recruiter picks. That is ZEN-368.
   **What this does NOT forbid (clarified 2026-08-07):** *ranking or filtering the tenant's
   real catalog so the recruiter has a usable menu.* The prohibition is on **inventing**
   competencies that don't exist — because invented ones break the automation chain
   (epic §1–§2). Recommending from the real catalog invents nothing; the recruiter still picks.

3. **The role is context for PHRASING only.** It shapes the scenario a question is set in.
   It never **selects** competencies. Same competency + different role = same competency,
   different scenario. Decided three times; not open. *(But see #2 — using the role to
   **order a menu** the recruiter chooses from is not selection, and is now specified.)*

4. **No hard/soft competency filter for interviewability.** Rejected. Sales is a hard skill
   and is perfectly interviewable. `classifyMicroDimension` splits for *job-posting display*,
   not for what a test can measure. **Grouping the picker by hard/soft is fine; filtering by
   it is not.**

5. 🔄 **Speech-processing questions are not authored by the agent and not editable —
   *for now*, behind a TWO-WAY capability flag.** Production discards them anyway; today's
   editable UI is a false affordance. ZEN-332.
   **What changed 2026-08-07:** the coming algorithm does more than let the speech group
   measure other competencies. Language/speech competencies become measurable on **ordinary**
   questions and on the **whole test**, via a per-question **"Language processing" checkbox**,
   and those questions become **editable**. ZEN-332's AC7 flag was widened to cover both
   directions. **Do not build anything that assumes the current state is permanent.**

6. **The demo question is hardcoded, not generated.** ZEN-319.
   **Added 2026-08-07:** *the demo question measures **no** competency, ever* — so it is out
   of scope for the Language-processing checkbox by default. **Coupled bug:**
   `saveScorecardTest` hardcodes `isInDemo: false`, so the demo question reaches production as
   an ordinary question. The rule and that fix must land together. ZEN-319.

7. **Recruiters CAN create a competency from inside the test-creation flow.** Decision from
   the product owner's superior, 2026-08-06. An earlier version said "existing competencies
   only" — **that is reverted, do not restore it.** ZEN-368 AC3/AC5/AC5b.
   Creation goes through the single shared ATS creation service (ZEN-362), never a second one.
   🔄 **AC5b is NO LONGER BLOCKED** — see §5.

8. **Reuse before building.** The superior's explicit direction: reuse the Position Creation
   Agent's FE and BE — sidebar, chat UI, field/pill components, comms logic. Do not write new
   code where position-creation already has it. ZEN-336 is the reuse inventory.

9. **The prototype is a UX spec, not a codebase.** The UX must work as the prototype does;
   the implementation is a reference, not a constraint.

10. 🆕 **Competencies arrive via the anchored seed — never a bespoke path.** Any new source
    (the Test Recommendation Engine, later MCP) is a **producer into that seed**, not a new
    channel. Nothing to build today; the seam already exists (epic §12.9, §12.14). Posted as
    a comment on the epic 2026-08-07, to be folded into §3.

---

## 4. Ticket board (as of 2026-08-07)

**In Review — do not restart:** ZEN-317, ZEN-328, ZEN-329
**In Progress — committed, unpushed:** ZEN-322, ZEN-325, ZEN-327, ZEN-330

**Work these, in this order:**

| # | Ticket | Why this order |
|---|---|---|
| 1 | **ZEN-332** (Urgent) | Stop authoring speech-processing questions, remove the false edit affordance. **Read its 2026-08-07 amendment first — AC7's flag is now two-way.** No design gate; biggest win, zero blockers. |
| 2 | **ZEN-368** (Urgent) | Flow A's ask step. Flow A has no coverage without it. **AC5b is unblocked as of 2026-08-07** — its banner explains. |
| 3 | **ZEN-331** (High) | A removed position competency can't be re-added, and chat reports changes it didn't make. |
| 4 | **ZEN-319, ZEN-321, ZEN-323, ZEN-318** (Medium) | Mechanical: hardcode the demo question (**+ the new no-competency rule and its coupled save-path bug**) · count prep time in the budget · align output to the ATS shape · strip position-specific leftovers. |
| 5 | **ZEN-324** (Medium) | Register both prototype repos + the seam. Not product code. |
| 6 | **ZEN-336** (High, Backlog) | Reuse inventory — research, no code. Also carries the mock-decision rule. |

**Ask before starting — status `Needs Refinement`:** ZEN-320, ZEN-326.

### Related work OUTSIDE this epic that you must not duplicate

`ZEN-362` (parent) → `ZEN-375`, `ZEN-376`, `ZEN-377`, `ZEN-379`. Standalone issues, no
project, all labelled `ATS: Interviews`. They own **competency suggestion, matching and
creation in the ATS**. This epic *consumes* that machinery — it does not rebuild it.

### File collisions — coordinate, don't race

- `server/lib/completion.ts` — **three** tickets touch it: ZEN-322 (competencies half of the
  gate), ZEN-332 (questions half), ZEN-368 (restoring the ask step). Agree the final shape
  before any of them lands.
- `server/prompts/chat.prompt.ts` and `server/prompts/panel-extractor.prompt.ts` are shared
  across several Phase-A tickets.

---

## 5. Open questions — ask, do not invent

1. ✅ **RESOLVED 2026-08-07 — ZEN-368 AC5b.** *How much context the competency-creation call
   receives.* **ZEN-377 decided it:** role title, industry, seniority, sibling competency
   names. The two tickets were written in separate sessions and nobody connected them, so
   ZEN-368's AC body still reads "BLOCKED" — **its top banner supersedes that.** This also
   unblocks the prototype modal's "Fill with AI" affordance.
2. 🔄 **Flow B presentation, and which inherited competencies get offered** — *now the same
   question as Flow A's picker, not two.* Live QA on 2026-08-07 showed the Flow A picker
   listing the **entire** catalog: with the role set to *Frontend Developer* it offered
   Outbound prospecting, B2B SaaS sales, CRM hygiene and Zendesk macro authoring. So "in
   Flow A the recruiter's judgement is the filter" does not survive a real catalog.
   **Mechanism decided:** reuse `POST /position-assistant/suggest-competencies`, backed by the
   tenant-scoped `CompetencyRecommendationService`. A role title alone is sufficient input,
   and the service's own header already names *interview scorecards* as an intended consumer.
   Runs automatically once the role is given; ~15 chips; search stays as the escape hatch.
   **Not yet ticketed — spec is in `Desktop/vacation-handoff-braindump.md` §S5.**
3. **`ChatCompetencyPicker`'s fate** — ZEN-368 AC8 says port it rather than rewrite. It lives
   unpushed on `feature/position-creation-improvements/dp` in `zenhire_app` (BKL-353,
   2026-07-28, 237 lines of tests). If it never gets pushed, that AC needs rethinking.
4. **Deployment model** — not decided. Do not assume.
5. **Speech: per question or whole test?** ✅ **Decided 2026-08-07 — per question**, via the
   "Language processing" checkbox. Reasoning is on ZEN-332; per-question is the primitive and
   whole-test is derivable from it, so this keeps both open.

---

## 6. Hard rules you must follow

- **SDLC Rule #9 — repo-scoped sub-agent, no exceptions.** Any edit to a *product* repo
  (`zenhire_app`, `zenhire-api`, `zenhire-pdf-export`, …) must go through a sub-agent spawned
  with the `Agent` tool, so it inherits that repo's own `CLAUDE.md`. A `PreToolUse` hook
  blocks orchestrator writes. **Do not route around it via `Bash`.** The two *prototype*
  repos are not in `docs/repo-registry.yaml`, so they are not hook-blocked — edit them
  directly.
- **Sync before substantial work** — merge the integration branch into
  `interview-scorecard-agent/dp` first. Never auto-resolve a conflict, never force, never
  auto-stash.
- **Never push without explicit per-push approval**, and never to a shared branch.
- **Machine limits (16 GB / 12 cores, Cursor + Slack running):** cap Jest/vitest at
  `--maxWorkers=5`, scope test runs to the touched folder, run heavy commands in the
  **foreground**, and run **one repo sub-agent at a time** — never two in parallel.
- **Don't write implementation logs into tickets.** Git holds what was built. Tickets hold
  the spec, decisions, findings and rationale.
- **Tickets are auto-managed.** Never hand-edit a ticket file; Linear issues in this epic are
  edited over MCP with `patch`, not rewritten wholesale.
- **New work is born in Linear.** Never create a new `BKL-NNN` file. Pre-existing `BKL`/`EPIC`
  files stay file-owned until they archive.

---

## 7. Where the un-ticketed work lives

The 2026-08-07 pre-vacation pass produced a specified-but-unwritten backlog:
a braindump file that is **not in any repo** — ask Dajana for
`vacation-handoff-braindump.md`.

Nine issues and one Linear project are fully specified there and not yet created — including
the competency-picker fix (§S5), the Language-processing checkbox, time-per-question on the
question card, the Flow A panel copy bug, and the plan-feature gating ticket the epic's §11.1
says "is required… not yet created". **Read it before writing any new ticket in this area**,
or you will re-derive decisions that took a full session to settle.
