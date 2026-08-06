# ATS save-contract gaps — the specification for Phase B's B1/B4

> **What this is.** The field-by-field list of what the ATS's one-call save door
> (`POST /scorecard-agent/save`, `SaveScorecardTestDto` +
> `saveScorecardTest()` in
> `zenhire-api/src/app/resources/scorecard-agent/`) must gain or repair to
> carry what this agent produces. ZEN-323 AC3's deliverable; the written input
> to Phase B's **B1** (widen the contract) and **B4** (stop flattening).
>
> **The decision it implements** (product owner, 2026-08-06): the agent's
> output targets the **fixed-up single door** — this door's format plus the
> repairs below — not the ATS's multi-call test-building endpoints, and not a
> new parallel save path. The door already wraps the ATS's normal test
> machinery (`testService.create` + `addQuestion`, real question groups), so
> fixing it is repairing plumbing, not building a bypass.
>
> The payload itself: `server/lib/ats-payload.ts`, schema-locked by
> `server/schemas/ats-save-payload.schema.json` (drift trips the free test
> layer, not integration day).

## 1. Repairs — the door discards or blocks what it already receives (B4)

One call site inside `saveScorecardTest` causes all three; they are one fix.

| # | Today | Repair |
| --- | --- | --- |
| 1.1 | `job_description` is **required** (`@IsString()`, not optional) — a leftover from SID, which generated questions FROM a job ad. This agent has none (a test serves many roles; Flow A has no position at all), so every save would 400. | Make it **optional**. The payload does not send it. |
| 1.2 | `importance: 1` hardcoded on every question — the agent's per-question importance is discarded. | Honour `question.importance` (now always present in the payload, 1–5). |
| 1.3 | `isInDemo: false` hardcoded — the demo/default distinction is lost; the fixed demo question would land in the Default Group. The group machinery itself works (`addQuestion` auto-creates Demo/Default groups from the flag). | Set `isInDemo` from the payload's new per-question `isInDemo` field. |
| 1.4 | `order` is required (`@Min(1)`) but the prototype formerly emitted none — a hard 400, not a silent drop. | Fixed on our side: the payload numbers questions 1..n. No door change needed; listed because it was found as a hard failure. |

## 2. Widenings — produced by the agent, no slot anywhere on the door (B1)

| # | What the agent produces | Where it should land |
| --- | --- | --- |
| 2.1 | **Per-(question, competency) scoring guidance** — `zenhire_extensions.questionRubrics` (question order → competency name → guidance text). The single most valuable output of this agent. | The ATS **database already has the home**: `willBeScoredByAiMicroDimIds[].customSkillsContext` on the question, which feeds the custom-skills ML lambda. Only the DTO lacks the field. |
| 2.2 | Scorecard `name` — the door overwrites with `Test for <position>`. | Accept an optional `name`. |
| 2.3 | `totalTimeLimitSeconds` (prep-INCLUSIVE — see divergence note below) and `interviewType` / `audioOnly`. | New optional fields, or derive on the ATS side — but decide, don't drop. |
| 2.4 | Competency `importance` (1–5 recruiter weight) — `zenhire_extensions.competencyImportance`. | No microdimension slot today; needed if scoring is ever weighted. |
| 2.5 | Question `category` (scenario/behavioral/…) — `zenhire_extensions.questionCategories`. | Optional metadata; decide whether the ATS wants it. |

## 3. Semantics to clarify before wiring (Phase B, before B5 opens the door)

| # | Finding |
| --- | --- |
| 3.1 | **`english_assessment` has a double meaning**: it looks like "the test includes the English/speech assessment", but in `saveScorecardTest` it ALSO toggles whether question text gets the Lexical wrap (true = stored as plain text). The payload sends `false` so our text is wrapped for rendering; confirm the intended semantics. |
| 3.2 | **The door's Lexical envelope is built by raw string interpolation** — a double-quote (or backslash, or newline) in question text produces broken JSON in the stored question. Needs proper JSON building. Verified against the prototype's own wrapper (AC4): the two do NOT match (the ATS makes one paragraph of everything; the prototype splits `\n\n`), which is fine — the door wants PLAIN text and wraps it itself, so the payload sends plain text and carries the prototype's envelope only in `zenhire_extensions.textLexical`. |
| 3.3 | **`timerType` on the DTO is dead** — the service overwrites it with `PER_QUESTION` unconditionally. Drop the field or honour it. |
| 3.4 | **Competency `id` resolution**: a non-Mongo id falls back to name-lookup-or-create against the company's microdimensions. Prototype ids are synthetic (`md_<hash>`), so that fallback is exactly what happens until real `microDimId`s cross the seam (epic §12.8). Phase B should reuse the pick-time id re-verification posture (BKL-353) rather than trusting ids off the wire. |
| 3.5 | **Speech filtering is correct and stays**: the door filters `isSpeechProcessing` content and the ATS attaches its own four questions + English trio. The agent no longer authors any (ZEN-332), so the filter is a no-op on our payload — but it is the belt to our braces; keep it. |
| 3.6 | **`2-way-live` has no ATS data-model representation.** The interview-type code path is kept in the agent; the option is hidden from the chat chips (ZEN-323 AC7). Re-enable the chip when the model gains a home for it. |

## 4. Divergence carried knowingly

**Total time**: the agent counts `timeLimit + preparationTime` (ZEN-321;
`zenhire_extensions.actualDurationSeconds` and `totalTimeLimitSeconds` use
this definition). The ATS counts answer time only. 280 s here is 240 s there
for the identical question set. Reconcile ATS-side at integration or surface
the difference to the recruiter — SPEC.md §8.1 has the numbers.
