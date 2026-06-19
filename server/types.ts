// Interview Scorecard data model. Targets the production preinterview-test
// shape but simplified for V1: plain-text question content (wrapped to
// Lexical at finalize), 4-band scoring rubrics, three question groups
// (Demo / Default / Speech Processing).

// ---------- enums ----------

export type InterviewType = "1-way-audio" | "1-way-video" | "2-way-live";

export type CompetencyCategory =
  | "Soft"
  | "Hard"
  | "Personality"
  | "Language"
  | "Value";

export type QuestionCategory =
  | "behavioral"
  | "situational"
  | "technical"
  | "hypothetical"
  | "scenario"
  | "general";

export type QuestionGroupKey = "demo" | "default" | "speechProcessing";

// ---------- competency ----------

export interface ScoringRubricBand {
  range: [number, number];
  description: string;
}

export interface CompetencyItem {
  name: string;
  description?: string;
  category: CompetencyCategory;
  importance: number; // 1-5
  willBeScoredByAi: boolean;
  rubric?: ScoringRubricBand[];
}

// ---------- question ----------

export interface QuestionRubric {
  competencyName: string;
  context: string | null;
}

export interface QuestionItem {
  text: string;
  category: QuestionCategory;
  timeLimit: number;
  preparationTime: number;
  importance: number;
  group: QuestionGroupKey;
  isSpeechProcessing: boolean;
  competenciesMeasured: string[];
  rubrics?: QuestionRubric[];
}

// ---------- scorecard-level ----------

export interface ScorecardContext {
  id?: string;
  name: string;
  description?: string;
  industry?: string;
  sizeRange?: string;
}

export interface AntifraudSettings {
  detectAiAnswers: { enabled: boolean };
}

export interface PercentileBands {
  low: number;
  medium: number;
  top: number;
}

export interface PartialScorecard {
  name?: string;
  role?: string;
  shortDescription?: string;
  hrDescription?: string | null;
  candidateInstructions?: string | null;
  interviewType?: InterviewType;
  audioOnly?: boolean;
  totalTimeLimit?: number;
  scorecardContext?: ScorecardContext;
  competencies?: CompetencyItem[];
  questions?: QuestionItem[];
  antifraudSettings?: AntifraudSettings;
  percentiles?: PercentileBands;
  connectToAi?: boolean;
}

export type ScorecardOutput = PartialScorecard & {
  name: string;
  role: string;
  interviewType: InterviewType;
  totalTimeLimit: number;
  competencies: CompetencyItem[];
  questions: QuestionItem[];
};

// ---------- chat / draft store ----------

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
  quickReplies?: string[];
  quickRepliesMode?: "single" | "multi";
  nextField?: string;
  timestamp: string;
}

export interface ManualEdit {
  field: string;
  newValue: unknown;
  timestamp: string;
}

export interface DraftState {
  draftId: string;
  userId: string;
  companyId: string | null;
  mode: "chat" | "import" | "template";
  chatHistory: ChatMessage[];
  extractedFields: PartialScorecard;
  completionPercentage: number;
  isComplete: boolean;
  totalLlmCostCents: number;
  lastManualEdit?: ManualEdit;
  // How the recruiter wants to build the scorecard. "quick" = generate the
  // full draft and let them tweak; "guided" = the agent walks them through
  // reviewing competencies → questions → mapping step by step. Drives the
  // state-recap's narration/review behavior. Defaults to "quick".
  flowMode?: "quick" | "guided";
  createdAt: string;
  updatedAt: string;
}

// ---------- required-field set ----------

export const REQUIRED_FIELDS = [
  "name",
  "role",
  "interviewType",
  "totalTimeLimit",
  "competencies",
  "questions",
] as const;

export type RequiredField = (typeof REQUIRED_FIELDS)[number];

export const REQUIRED_FIELD_PATHS: Record<RequiredField, string> = {
  name: "name",
  role: "role",
  interviewType: "interviewType",
  totalTimeLimit: "totalTimeLimit",
  competencies: "competencies",
  questions: "questions",
};

// ---------- aliases for backward-compat with code copied from position-creation ----------

// Some imports in the cloned codebase reference `PartialPosition`. Alias
// to PartialScorecard so they keep compiling without a rename pass.
// Strip these aliases out once the codebase is fully scorecard-native.
export type PartialPosition = PartialScorecard;
// CompanyContext (used by company-context.ts) is the same shape as
// ScorecardContext — alias for compat.
export type CompanyContext = ScorecardContext;
