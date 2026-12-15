export type OutcomeOpeningScore = "helped" | "missed" | "unknown";
export type OutcomeMaturity = "provisional" | "advanced";

export interface OutcomeOpening {
  id: string;
  at: number;
  score: OutcomeOpeningScore;
  upkeepMinutes: number | null;
  unsupportedClaim: boolean;
}

export interface OutcomeCounterevidence {
  repository: string;
  number: number;
  day: string;
  at: number;
}

export interface OutcomeTrendRequest {
  approved: true;
  expectedVersion: string;
  action:
    | { kind: "open"; openingId: string }
    | ({ kind: "score"; openingId: string } & Pick<OutcomeOpening, "score" | "upkeepMinutes" | "unsupportedClaim">)
    | ({ kind: "counterevidence" } & Omit<OutcomeCounterevidence, "at">)
    | { kind: "confirm"; proposalId: string };
}

export interface OutcomeTrendWorkspace {
  version: string;
  day: string;
  dayStartedAt: number;
  canRecord: boolean;
  trend: {
    outcome: "situational-awareness";
    goal: "G11";
    maturity: OutcomeMaturity;
    openings: OutcomeOpening[];
    counterevidence: OutcomeCounterevidence[];
    helped: number | null;
    missed: number | null;
    unknown: number | null;
    upkeepMinutes: number | null;
    proposal: { id: string; target: OutcomeMaturity } | null;
  };
  receipt?: { requestId: string; replayed: boolean };
}
