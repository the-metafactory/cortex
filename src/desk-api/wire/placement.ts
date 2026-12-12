import type { LiveWorkCoverage } from "./live-work";

export const PLACEMENT_VERSION = 1;
export const PLACEMENT_MODES = ["default", "named", "auto"] as const;
export const PLACEMENT_STATES = ["assigned", "refused", "disconnected", "awaiting-verification", "failed", "cancelled", "verified", "unknown"] as const;
export const PLACEMENT_REASONS = ["excluded", "manual", "stale", "busy", "unavailable", "policy", "expired", "capacity"] as const;
export const PLACEMENT_RECEIPTS = ["unknown", "validated", "invalid"] as const;
export const PLACEMENT_SLOTS = ["held", "released"] as const;
export const PLACEMENT_CLEANUP = ["pending", "confirmed", "failed"] as const;

export type PlacementMode = (typeof PLACEMENT_MODES)[number];
export type PlacementState = (typeof PLACEMENT_STATES)[number];
export type PlacementReason = (typeof PLACEMENT_REASONS)[number];

export type PlacementTarget = {
  alias?: string;
  ageMs?: number;
  validUntil?: number;
} & (
  | { decision: "selected" }
  | { decision: "refused"; reason: PlacementReason }
);

export type PlacementBudget = {
  ageMs: number;
  validUntil: number;
  resetsAt: number;
} & (
  | { freshness: "fresh"; spentUsd: number; limitUsd: number }
  | { freshness: "expired" }
);

export interface PlacementObservation {
  requestId: string;
  runId?: string;
  sessionId?: string;
  state: PlacementState;
  mode: PlacementMode;
  targets: PlacementTarget[];
  receipt: (typeof PLACEMENT_RECEIPTS)[number];
  adopted?: true;
  verified?: true;
  slot?: (typeof PLACEMENT_SLOTS)[number];
  cleanup?: (typeof PLACEMENT_CLEANUP)[number];
  budget?: PlacementBudget;
  attentionKey?: string;
}

export interface PlacementSnapshot {
  version: typeof PLACEMENT_VERSION;
  observedAt: number;
  coverage: LiveWorkCoverage;
  observations: PlacementObservation[];
}
