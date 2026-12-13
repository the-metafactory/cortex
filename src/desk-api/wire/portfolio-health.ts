export interface HealthPreference {
  project: string;
  thresholds: {
    minimumProgress: number;
    maxIdleDays: number;
    maxBlockers: number;
    graceDays: number;
    minimumGoalShare: number;
  };
  milestoneDueAt: number | null;
  lastActivityAt: number | null;
  blockers: number | null;
}

type HealthStatus = "on-track" | "at-risk" | "off-track" | "unknown";
interface ProjectHealth {
  id: string;
  status: HealthStatus;
  progress: number | null;
  signals: {
    kind: "progress" | "activity" | "blockers" | "milestone" | "goals";
    status: HealthStatus;
    value: number | null;
    threshold: number;
  }[];
}

export interface PortfolioHealth {
  preferences: HealthPreference[];
  current: ProjectHealth[];
  rollups: { id: string; total: number; completed: number; unknown: number; progress: number | null }[] | null;
  events: {
    at: number;
    requestId: string;
    kind: "refresh" | "rule" | "override" | "review" | "health";
    membershipChanged: string[];
  }[];
  history: { at: number; projects: ProjectHealth[] }[];
  comparison: {
    from: number;
    to: number;
    changes: { id: string; before: HealthStatus; after: HealthStatus; delta: number | null }[];
  } | null;
}
