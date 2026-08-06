// Builds the STATE_RECAP system message injected each turn so Agent 1
// (Chat) and Agent 3 (Panel) follow the strict required-field order
// for an interview scorecard.

import { DraftState, PartialScorecard, RequiredField } from "../types.js";
import {
  computeCompletion,
  getRequiredFieldValue,
  nextRequiredField,
} from "./completion.js";
import { SPEECH_PROCESSING_AUTHORABLE } from "./speech-processing.js";

// ZEN-332/ZEN-319 — the addQuestion sub-flow's group chips. No "Personality"
// chip while speech authoring is off (the group is system-supplied by the
// ATS), and no "Demo" chip at all: the demo group holds exactly one fixed,
// system-supplied warm-up question that can never receive authored ones.
const ADD_QUESTION_GROUP_CHIPS = SPEECH_PROCESSING_AUTHORABLE
  ? '["Default (main scenario)", "Personality (open-ended)"]'
  : '["Default (main scenario)"]';

function getByPath(obj: unknown, path: string): unknown {
  if (!obj || typeof obj !== "object") return undefined;
  let cursor: unknown = obj;
  for (const seg of path.split(".")) {
    if (cursor && typeof cursor === "object" && seg in (cursor as object)) {
      cursor = (cursor as Record<string, unknown>)[seg];
    } else {
      return undefined;
    }
  }
  return cursor;
}

function isFilled(v: unknown): boolean {
  if (v === undefined || v === null) return false;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === "string") return v.trim().length > 0;
  if (typeof v === "object") return Object.keys(v as Record<string, unknown>).length > 0;
  return true;
}

export function buildStateRecap(
  draft: DraftState,
  // ZEN-331 AC4/AC7 — the orchestrator's deterministic account of what the
  // panel pass ACTUALLY changed this turn (lib/turn-diff.ts), or null before
  // the scorecard exists. When present it is appended last, so it is the
  // freshest thing in the chat agent's context — the agent reports from it
  // and from nothing else.
  turnDiffBlock: string | null = null,
): string {
  const { filled, missing } = computeCompletion(draft.extractedFields);
  // ZEN-368 — the ask order depends on the entry: a test-library draft gets a
  // competencies ask step; a position draft inherits and is never asked.
  const next = nextRequiredField(draft.extractedFields, draft.entry);
  const guided = draft.flowMode === "guided";

  const filledLine =
    filled.length === 0
      ? "(none yet)"
      : filled
          .map((f) => `${f} = ${renderValue(f, draft.extractedFields)}`)
          .join(", ");
  const missingLine = missing.length === 0 ? "(none)" : missing.join(", ");

  const manualEditBlock = draft.lastManualEdit
    ? `\nThe recruiter just manually edited '${draft.lastManualEdit.field}' to ${JSON.stringify(
        draft.lastManualEdit.newValue,
      )} via the right panel. Do not ask about ${
        draft.lastManualEdit.field
      } again; acknowledge the change in your next reply only if natural.\n`
    : "";

  let nextTurnInstruction: string;
  if (next === "done") {
    // Scorecard is fully generated. Let Agent 1's judgment route the
    // reply — chatting / add-question sub-flow / edit request. The
    // detailed branching logic lives in the chat prompt; the state-recap
    // here just hands control over.
    nextTurnInstruction = renderPostGenerationInstruction(draft);
  } else {
    nextTurnInstruction = renderNextFieldInstruction(next, guided, draft.entry);
  }

  const company = draft.extractedFields.scorecardContext;
  const companyBlock = company
    ? `# Company context (system-supplied — tailor your wording and chip suggestions, do NOT ask the recruiter for company info)

Hiring at: ${company.name}${company.industry ? ` · ${company.industry}` : ""}${company.sizeRange ? ` · ${company.sizeRange} employees` : ""}
${company.description ? `About: ${company.description}\n` : ""}`
    : "";

  return `${companyBlock}${renderCompetencyLibraryBlock(draft)}# Current scorecard state (system note — authoritative, follow strictly)

Already filled: ${filledLine}.
Still missing (required): ${missingLine}.
${manualEditBlock}
${nextTurnInstruction}${turnDiffBlock ? `\n\n${turnDiffBlock}` : ""}`;
}

/**
 * ZEN-368 — the company's competency library, injected for TEST-LIBRARY drafts
 * only. It is what lets the chat agent handle "add persuasion" honestly when
 * no such competency exists: it can see what DOES exist, offer the closest
 * matches explained from their descriptions, and offer creation — instead of
 * pretending, or silently letting the guard strip the name. (Provisional
 * mechanism — approved 2026-08-06 with a note that it may be reworked; the
 * chat prompt's "test-library competency requests" section is the other half.)
 *
 * Position drafts don't get this block: their competency universe is the
 * position's own set, not the library (competencies are managed on the
 * position — ZEN-322).
 */
function renderCompetencyLibraryBlock(draft: DraftState): string {
  if (draft.entry !== "test-library") return "";
  const catalog = draft.competencyCatalog ?? [];
  if (catalog.length === 0) return "";
  const lines = catalog
    .map(
      (c) =>
        `- ${c.name}${c.category ? ` (${c.category})` : ""}${c.description ? ` — ${c.description}` : ""}`,
    )
    .join("\n");
  return `# Competency library (system-supplied — the ONLY competencies this test may measure)

The recruiter picks from this library (or creates a new entry via the panel). Never invent a competency that is not on it, and never add one to the scorecard yourself. When the recruiter names one that is not on this list, follow the "test-library competency requests" rule in your system prompt: offer the closest existing entries from THIS list, then a Create chip.

${lines}

`;
}

function renderNextFieldInstruction(
  next: RequiredField,
  guided: boolean,
  entry?: DraftState["entry"],
): string {
  switch (next) {
    case "name":
      return 'Your next turn MUST ask about: name. Phrase it like "What should we call this scorecard? (e.g. \'Customer Service Rep Audio Interview\')". Set quickRepliesMode="single", nextField="name". Offer 2-3 plausible chips tailored to the company/industry context, plus the recruiter can type their own.';
    case "role":
      return 'Your next turn MUST ask about: role. Phrase it like "What role is this scorecard for?". Set quickRepliesMode="single", nextField="role". Offer 3-4 role chips relevant to the company context (e.g. "Customer Service Rep", "Sales Development Rep", "Account Manager"). User can also type their own.';
    case "interviewType":
      // "2-way live" is deliberately NOT offered (ZEN-323 AC7): the ATS data
      // model has no home for it yet. The value stays valid if typed.
      return 'Your next turn MUST ask about: interviewType. Phrase it like "Is this an async audio or async video interview?". Chips MUST be EXACTLY ["1-way audio", "1-way video"]. Set quickRepliesMode="single", nextField="interviewType".';
    case "totalTimeLimit":
      return 'Your next turn MUST ask about: totalTimeLimit. Phrase it like "How long should the whole interview take? (we\'ll budget per question from this)". Chips MUST be EXACTLY ["5 min", "10 min", "15 min", "30 min"]. Set quickRepliesMode="single", nextField="totalTimeLimit". The Panel agent parses chips into seconds.';
    case "competencies":
      // ZEN-368 AC1/AC2 — the ask step. Reached only on a test-library draft
      // (Flow A), whose ask order includes `competencies`: nobody has chosen
      // the set yet, and the agent must ASK, never propose. The recruiter
      // picks in the panel that appears under the chat — which is why there
      // are NO quickReplies: a chip would be a proposal.
      if (entry === "test-library") {
        return 'Your next turn MUST ask about: competencies. Ask which competencies this preinterview test should measure — e.g. "Which competencies should this test measure? Pick from your library below, or create one if nothing fits." You may remind them the role only shapes how questions are phrased. Set nextField="competencies", quickRepliesMode="single", quickReplies=[] — NEVER suggest, list or pre-pick any competency, in chips or in text. The recruiter picks in the panel under the chat; a picker is shown to them automatically.';
      }
      // Any other entry landing here is defensive-only (their ask orders skip
      // competencies): fall through to the questions trigger so Agent 3
      // generates competencies + questions together, as before ZEN-368.
      return renderQuestionsTriggerInstruction(guided);
    case "questions":
      return renderQuestionsTriggerInstruction(guided);
    default:
      return `Your next turn MUST ask about: ${next}. Set quickRepliesMode="single", nextField="${next}".`;
  }
}

// Combined-generation trigger: announces that Agent 3 is about to draft
// the full scorecard (competencies + questions + mapping) in one shot.
// The chat agent's text just narrates this; the Panel agent on its next
// pass does the actual generation.
function renderQuestionsTriggerInstruction(guided: boolean): string {
  // ZEN-332 — the group list the announcement names follows the capability
  // flag: with authoring off, the speech-processing group is system-supplied
  // and the agent must not promise to draft it.
  const guidedGroups = SPEECH_PROCESSING_AUTHORABLE
    ? "Demo / Default / Speech groups"
    : "Demo / Default groups";
  const quickGroups = SPEECH_PROCESSING_AUTHORABLE
    ? "Demo (warm-up), Default (role-specific scenarios), and Speech Processing (personality / language) groups"
    : "Demo (warm-up) and Default (role-specific scenarios) groups";
  if (guided) {
    return `Your next turn MUST trigger the full-scorecard generation AND open the guided review. The recruiter chose the GUIDED path — they want to review the scorecard with you step by step. Phrase it like: "Drafting your scorecard now — competencies, questions across ${guidedGroups}, and the question→competency mapping. Then we'll go through it together. First up: do the competencies I'm measuring look right for this role?" Set nextField="questions", quickRepliesMode="single", quickReplies=["Competencies look good", "Let me adjust a competency"]. The Panel agent generates everything on this same pass; you do NOT write the competencies/questions in your text — just announce the draft and ask the first review question (about competencies).`;
  }
  return `Your next turn MUST trigger the full-scorecard generation. Phrase it like: "Got it — drafting your full scorecard now. I'll pick competencies tailored to this role, draft questions across ${quickGroups}, and map each question to the competencies it measures. Takes ~5-10s. You'll see it appear in the right panel; click anything to tweak." Set quickRepliesMode="single", nextField="questions", quickReplies=[]. The Panel agent will generate competencies AND questions AND mapping together on its next pass — you do NOT write competencies or questions in your text, just announce that they are being drafted.`;
}

// Recap branch for after the scorecard is fully drafted. Hands routing
// over to Agent 1's judgment (see chat prompt's "Handling post-generation
// edit requests" section). Detects whether we're mid addQuestion sub-flow
// based on the LAST assistant message's nextField so Agent 1 knows to
// continue the flow rather than restarting it.
function renderPostGenerationInstruction(draft: DraftState): string {
  // Walk back to find the last assistant message and its nextField.
  let lastAssistantNextField: string | undefined;
  for (let i = draft.chatHistory.length - 1; i >= 0; i--) {
    const m = draft.chatHistory[i]!;
    if (m.role === "assistant") {
      lastAssistantNextField = m.nextField;
      break;
    }
  }
  const compNames = (draft.extractedFields.competencies ?? [])
    .map((c) => c.name)
    .slice(0, 4);

  // Mid sub-flow continuations — explicit per-state instructions so Agent 1
  // doesn't have to infer the state from scratch each turn.
  if (lastAssistantNextField === "addQuestion.topic") {
    return `The user just answered your previous "What should this question be about?" question. Continue the addQuestion sub-flow: ask which group this question belongs to. Phrase like "Got it — '<topic from user reply>'. Which group should this go in?" Set nextField="addQuestion.group", quickRepliesMode="single", quickReplies EXACTLY=${ADD_QUESTION_GROUP_CHIPS}. The user already gave you the topic — DON'T re-ask for it.`;
  }
  if (lastAssistantNextField === "addQuestion.group") {
    return `The user just answered your previous "Which group?" question. Now trigger the actual append. Phrase like "Drafting one new question on <topic from the topic turn> for the <group from this turn> group…" Set nextField="addQuestion.finalize", quickRepliesMode="single", quickReplies=[]. The Panel agent on its next pass will craft and APPEND the single new question to the existing questions array (no full regeneration). DO NOT write the question text yourself.`;
  }
  if (lastAssistantNextField === "addQuestion.finalize") {
    return `The addQuestion sub-flow completed on the previous turn — the Panel agent has already appended the new question. Confirm briefly to the recruiter ("Done — added Q<N>. Anything else?") and set nextField="done", quickReplies=[].`;
  }

  // Guided path: proactively walk the recruiter through reviewing the drafted
  // scorecard, one aspect per turn. Stops once the agent has concluded the
  // review (its previous nextField was "done") so it doesn't loop forever.
  const guided = draft.flowMode === "guided";
  if (guided && lastAssistantNextField !== "done") {
    const compList = compNames.length > 0 ? compNames.join(", ") : "the chosen competencies";
    return `The recruiter chose the GUIDED path — walk them through the drafted scorecard ONE aspect at a time, using the ACTUAL current state above (real competency and question names, never placeholders).

⚠️ NEVER claim a change happened unless it shows in the state note above. Do not say "added/updated/swapped/removed" for something not yet reflected there. (See the anti-hallucination rule in your system prompt.)

Review order — advance one aspect per turn:
  1. Competencies — are these (${compList}${(draft.extractedFields.competencies ?? []).length > compNames.length ? ", …" : ""}) right for the role? Chips like ["These look right", "Swap one out", "Add a competency"].
  2. Questions — do the drafted questions fit the role and the time budget? Chips like ["Questions look good", "Make one more technical", "Drop one"].
  3. Mapping — does each question measure the right competencies? Chips like ["Mapping looks right", "Remap a question"].

Route the recruiter's latest message:
  - APPROVAL ("looks good", "yes", "these look right") → acknowledge briefly and advance to the next unreviewed aspect with its chips. After mapping is approved (or they say "finalize"/"done"), set nextField="done", quickReplies=["Finalize"], tell them to finalize from the panel.
  - ADD A QUESTION ("add a question about X", "ask about X", "I want a question on X") → DO NOT say it's added; it isn't yet. Enter the addQuestion sub-flow: if they named the topic, ask which group — set nextField="addQuestion.group", quickReplies EXACTLY ${ADD_QUESTION_GROUP_CHIPS}; if they didn't name a topic, set nextField="addQuestion.topic" and ask what it should be about.
  - SPECIFIC edit ("drop Q2", "make Q1 more technical", "rename competency X to Y") → set nextField="questions" and confirm in PAST TENSE describing the NEW state (Agent 3 applies it before the recruiter reads your text).
  - VAGUE change ("let me adjust a competency", "change something", "tweak it") → you do NOT yet know what to change. ASK which competency/question and what change. Set nextField="questions" only AFTER they specify. For now keep the review aspect and quickReplies relevant to the question you're asking. NEVER reply "I've updated …".

Keep "text" under 60 words.`;
  }

  // Fallback: scorecard is generated, no sub-flow active. Agent 1 routes
  // based on the user's most recent message.
  return `The scorecard is fully drafted. Read the user's most recent message and route as follows:

- If they're just chatting / acknowledging / asking an unrelated question ("looks good", "thanks", "what does X mean"), reply naturally. Set nextField="done", quickReplies=[]. The orchestrator will skip Agent 3 entirely for these.

- If they're asking to ADD a question (e.g. "add another question", "I want one more question", "can we have a question about leadership"), enter the addQuestion sub-flow:
  - If they ALREADY specified the topic in their message (e.g. "add a question about leadership"), skip directly to the group ask — set nextField="addQuestion.group", quickReplies EXACTLY=${ADD_QUESTION_GROUP_CHIPS}.
  - Otherwise ask for the topic first — set nextField="addQuestion.topic", quickRepliesMode="single", quickReplies should be 3-4 of these competency names${compNames.length > 0 ? ` (${compNames.join(", ")})` : ""} plus a final "Custom — I'll describe" chip.

- If they're asking for OTHER edits ("drop Q2", "make the questions more technical", "regenerate competencies", "change the time limits"), set nextField="questions" with a brief confirmation in your text. The Panel agent will read the conversation, apply the change, and re-emit the updated arrays.`;
}

function renderValue(field: RequiredField, fields: PartialScorecard): string {
  const v = getRequiredFieldValue(fields, field);
  if (field === "competencies" && Array.isArray(v)) {
    return v
      .map((c: { name?: string; importance?: number }) =>
        c.importance != null ? `${c.name} (${c.importance})` : c.name ?? "?",
      )
      .join(", ");
  }
  if (field === "questions" && Array.isArray(v)) {
    const groups = new Map<string, number>();
    for (const q of v as Array<{ group?: string }>) {
      const g = q.group ?? "?";
      groups.set(g, (groups.get(g) ?? 0) + 1);
    }
    return `${v.length} questions (${Array.from(groups.entries()).map(([g, n]) => `${g}:${n}`).join(", ")})`;
  }
  if (field === "interviewType") {
    return typeof v === "string" ? v : "?";
  }
  if (field === "totalTimeLimit") {
    return typeof v === "number" ? `${Math.round(v / 60)} min` : "?";
  }
  if (typeof v === "string") return JSON.stringify(v);
  return JSON.stringify(v);
}

// silence unused-import warnings if the codebase later trims state-recap
export { isFilled, getByPath };
