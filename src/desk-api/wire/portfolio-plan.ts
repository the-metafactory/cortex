import type { AreaReview } from "./balance";

export type PlanHorizon = "mission" | "annual" | "quarterly" | "weekly" | "daily" | "live";
export type PlanDimension = "humanMinutes" | "agentMinutes" | "costMinor" | "attentionMinutes";
export type PlanMeasure = PlanDimension | "outcomes";
interface Limit { soft: number; hard: number }
interface Interval { startAt: number; endAt: number }

export interface PlanAllocation {
  projectId: string;
  areaId: string | null;
  measure: PlanMeasure;
  targetBps: number;
  driftBps: number;
  limits: Record<PlanDimension, Limit>;
}

export interface PlanPeriod extends Interval {
  id: string;
  parent: string | null;
  horizon: PlanHorizon;
  reviewAt: number;
  allocations: PlanAllocation[];
  protected: Interval[];
}

export interface PortfolioPlan {
  version: 1;
  policyId: string;
  currency: string;
  periods: PlanPeriod[];
}

export interface PlanObservation {
  id: string;
  workId: string;
  at: number;
  currency: string;
  humanMinutes?: number;
  agentMinutes?: number;
  costMinor?: number;
  attentionMinutes?: number;
  outcomes?: number;
}

export type PortfolioPlanRequest =
  | { expectedVersion: string; action: { kind: "compare"; plan: PortfolioPlan } }
  | { expectedVersion: string; approved: true; action: { kind: "approve"; plan: PortfolioPlan } | { kind: "observe"; observation: PlanObservation } };

export interface PlanActual {
  periodId: string;
  projectId: string;
  actualBps: number | null;
  targetBps: number;
  driftBps: number | null;
  driftAlert: boolean | null;
  used: Record<PlanMeasure, number | null>;
  pressures: Record<PlanDimension, "unknown" | "within" | "soft" | "hard">;
}

export interface PlanHandoff {
  version: 1;
  policyId: string;
  periodId: string;
  projectId: string;
  measure: PlanMeasure;
  targetBps: number;
  actualBps: number | null;
  protectedTime: boolean;
  budgets: Record<PlanDimension, Limit & { used: number | null }>;
}

export interface PlanExport {
  version: 1;
  observedAt: number;
  expiresAt: number;
  currency: string;
  entries: (Interval & { priority: boolean; workIds: string[]; preview: PlanHandoff; approvalId: string })[];
}

interface PlanAssessment {
  rows: PlanActual[];
  periods: {
    periodId: string;
    active: boolean;
    reviewDue: boolean;
    protectedTime: boolean;
    totals: Record<PlanMeasure, number | null>;
  }[];
}

export interface PortfolioPlanResponse {
  version: string;
  approved: PortfolioPlan | null;
  scenario: PortfolioPlan | null;
  actuals: PlanAssessment | null;
  comparison: PlanAssessment | null;
  balance: AreaReview[] | null;
  approvals: { requestId: string; at: number; kind: "approve" | "observe"; subject: string }[];
  receipt?: { requestId: string; at: number; replayed: boolean };
  handoff: PlanExport | null;
  enforcement: false;
}
