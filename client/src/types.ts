// Client-side mirror of the server scorecard types. Manually kept in
// sync with server/types.ts — small enough that this beats a build-time
// generator for the prototype.

export type InterviewType = "1-way-audio" | "1-way-video" | "2-way-live";

// ZEN-330 — production's five real category values, mirroring server/types.ts.
export type CompetencyCategory =
  | "Job Related Skills - Soft"
  | "Job Related Skills - Hard"
  | "Personality Traits & Culture Fit"
  | "Cognitive abilities"
  | "Language skills";

export type CompetencyClassification = "hard" | "soft" | "exclude";

export type CompetencySource = "match" | "create";

export type QuestionCategory =
  | "behavioral"
  | "situational"
  | "technical"
  | "hypothetical"
  | "scenario"
  | "general";

export type QuestionGroupKey = "demo" | "default" | "speechProcessing";

export interface ScoringRubricBand {
  range: [number, number];
  description: string;
}

export interface CompetencyItem {
  id?: string;
  name: string;
  description?: string;
  category?: CompetencyCategory;
  classification?: CompetencyClassification;
  source?: CompetencySource;
  importance: number;
  willBeScoredByAi: boolean;
  rubric?: ScoringRubricBand[];
}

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

export interface ChatMessageView {
  id: string;
  role: "user" | "assistant";
  content: string;
  quickReplies?: string[];
  quickRepliesMode?: "single" | "multi";
  nextField?: string;
  timestamp: string;
  streaming?: boolean;
}

export interface ChatMeta {
  quickReplies: string[];
  quickRepliesMode: "single" | "multi";
  nextField: string;
  assistantMessageIndex: number;
}

export interface PanelMeta {
  extractedFields: PartialScorecard;
  completionPercentage: number;
  isComplete: boolean;
}

export interface DraftState {
  draftId: string;
  userId: string;
  companyId: string | null;
  mode: "chat" | "import" | "template";
  chatHistory: ChatMessageView[];
  extractedFields: PartialScorecard;
  completionPercentage: number;
  isComplete: boolean;
  totalLlmCostCents: number;
  createdAt: string;
  updatedAt: string;
}

// Alias for code copied from position-creation that still says PartialPosition.
export type PartialPosition = PartialScorecard;
