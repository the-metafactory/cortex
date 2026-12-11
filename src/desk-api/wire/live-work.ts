export const LIVE_WORK_VERSION = 1;
export const LIVE_WORK_SOURCES = ["codex", "claude", "soma", "ranger", "cortex"] as const;
export const LIVE_WORK_COVERAGE = ["ready", "unavailable"] as const;
export const LIVE_WORK_CRITERION_STATES = ["pending", "passed", "failed", "deferred", "dropped"] as const;
export const LIVE_WORK_OUTCOMES = ["succeeded", "failed", "cancelled"] as const;
export const LIVE_WORK_WAIT_TARGETS = ["principal", "other"] as const;

export type LiveWorkSource = (typeof LIVE_WORK_SOURCES)[number];
export type LiveWorkCoverage = (typeof LIVE_WORK_COVERAGE)[number];
export type LiveWorkCriterionState = (typeof LIVE_WORK_CRITERION_STATES)[number];
export type LiveWorkOutcome = (typeof LIVE_WORK_OUTCOMES)[number];
export type LiveWorkWaitTarget = (typeof LIVE_WORK_WAIT_TARGETS)[number];

export interface LiveWorkSourceReading {
  source: LiveWorkSource;
  state: LiveWorkCoverage;
}

export interface LiveWorkEvidence {
  summary: string;
  href?: string;
}

export interface LiveWorkCriterion {
  id: string;
  label: string;
  state: LiveWorkCriterionState;
  evidence?: LiveWorkEvidence;
}

interface LiveWorkRunDetails {
  id: string;
  source: LiveWorkSource;
  sessionId: string;
  parentRunId?: string;
  projectId?: string;
  project?: string;
  worker?: string;
  title?: string;
  phase?: string;
  activity?: string;
  startedAt?: number;
  lastEvidenceAt?: number;
  criteria?: LiveWorkCriterion[];
  toolLabels?: string[];
  fileBasenames?: string[];
  branch?: string;
  pullRequest?: number;
  milestones?: string[];
  openSession?: string;
}

export type LiveWorkRun = LiveWorkRunDetails & (
  | { state: "working"; lastEvidenceAt: number; interacting?: boolean }
  | { state: "waiting"; waitingOn: LiveWorkWaitTarget; attentionKey?: string }
  | { state: "dormant" }
  | { state: "completed"; endedAt: number; outcome: LiveWorkOutcome }
);

export interface LiveWorkSnapshot {
  version: typeof LIVE_WORK_VERSION;
  observedAt: number;
  sources: LiveWorkSourceReading[];
  runs: LiveWorkRun[];
  spotlightRunId: string | null;
}
