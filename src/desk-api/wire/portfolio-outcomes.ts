export interface StrategyOutcome {
  id: string;
  goal: string;
  title: string;
  criterion: string;
  trial: string;
  provisional: true;
}

export interface OutcomeReview {
  outcome: string;
  at: number;
  result: "helped" | "mixed" | "missed";
  note: string;
  savedMinutes: number | null;
  upkeepMinutes: number | null;
}

export interface OutcomeRequest {
  approved: true;
  expectedVersion: string;
  action: { kind: "add"; outcomes: StrategyOutcome[] } | { kind: "review"; review: Omit<OutcomeReview, "at"> };
}

export interface OutcomeWorkspace {
  version: string;
  outcomes: StrategyOutcome[];
  reviews: OutcomeReview[];
  receipt?: { requestId: string; replayed: boolean };
}
