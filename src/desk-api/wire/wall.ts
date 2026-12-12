import type { WallPortfolio } from "./portfolio-display";
import type { PortfolioHealth } from "./portfolio-health";
import type { PortfolioDiscovery, PortfolioWork } from "./portfolio-discovery";
import type { WallRectangle } from "./wall-layout";
import type { WallOperational } from "./wall-operational";

export type WallAudience = "public" | "office" | "personal";
interface WallDisplay {
  displayId: string;
  name: string;
  audience: WallAudience;
  ceiling: WallAudience;
}
export interface WallDisplays {
  origin: string;
  displays: (WallDisplay & {
    current: WallAudience;
    configured: number;
    expires: number | null;
    status: "active" | "pending" | "inactive";
  })[];
}
export type WallCommand = ({ op: "register" } & WallDisplay)
  | { op: "rotate" | "revoke"; displayId: string }
  | { op: "setAudience"; displayId: string; audience: WallAudience };
export type WallApproval = { challenge: string; deadline: number } | { ok: true };
export interface WallSelection {
  view?: "portfolio" | "current" | "exceptions";
  horizon?: "now" | "today" | "this-week" | "next-30-days";
  comparison?: "baseline" | "previous-week" | "previous-month";
  severity?: "critical" | "warning" | "attention" | "informational";
}
type WallShare = Exclude<WallAudience, "personal">[];
type WallCadence = "weekly" | "monthly" | "quarterly";
type WallWarning = "at-risk" | "off-track";
type WallAssessment = "on-track" | WallWarning;
type WallDirection = "higher" | "lower";
interface WallSample { value: number; unit: string; at: string }
interface WallRule { id: string; unit: string; threshold: number; tolerance: number; graceHours: number; signal: WallWarning }
export type WallObservation =
  | { type: "schedule"; cadence?: WallCadence; once?: string }
  | { type: "review"; at: string }
  | { type: "assessment"; at: string; status: WallAssessment | null }
  | { type: "metric"; measurement: string; direction: WallDirection; baselineAt?: string;
    sensor?: { name: string; freshHours: number; overrideHours?: number } }
  | { type: "availability"; measurement: string; available: boolean; at: string }
  | ({ type: "sample"; measurement: string } & WallSample)
  | { type: "rule"; measurement: string; confirmed: true; rule: WallRule | null };
interface WallProject { id: string; title: string; lifecycle: "draft" | "active" | "paused" | "completed" | "archived" }
interface WallObjective { id: string; title: string; source: "soma"; kind: "mission" | "goal";
  lifecycle: "unknown" | "draft" | "active" | "paused" | "achieved" | "dropped" }
type WallEntry = WallObjective | (WallProject & { source: "threva"; kind: "project" });
interface WallEdge { from: string; to: string }
type WallLink = WallEdge & { primary: boolean; weight?: number };
type WallAssignment = WallLink & { share: WallShare };
interface WallPublication { id: string; share: WallShare }
type WallReady = "ready" | "unavailable";
interface WallCoverage { missions: WallReady; goals: WallReady; projects: WallReady }
export interface WallReviewSchedule {
  id: string;
  cadence: WallCadence;
  lastReview?: string;
  nextReview?: string;
  once?: string;
  overdue: boolean;
}
interface StrategicProject extends WallProject {
  parent: string | null;
  contributesTo: string[];
  addGoals: string[];
  excludeGoals: string[];
  effectiveGoals: string[];
  mode?: "activity" | "equal" | "weighted";
  directWeight?: number;
  weights?: Record<string, number>;
}
export interface StrategicEdit {
  expectedRevision: string;
  confirmed: true;
  upgradeFrom?: 1;
  project: Omit<StrategicProject, "effectiveGoals">;
}
export interface StrategicResult {
  status: "applied" | "replayed";
  receipt: { requestId: string; projectId: string; previousRevision: string; revision: string; appliedAt: string };
}
export interface WallCatalog {
  portfolio?: { status: WallReady; projects: StrategicProject[]; editor?: { revision: string; requiresUpgrade?: 1 }; work?: PortfolioWork[] | null; discovery?: PortfolioDiscovery; health?: PortfolioHealth };
  reviewSchedules?: WallReviewSchedule[];
  version: string;
  revision: number;
  records: (WallEntry & { share: WallShare })[];
  links: (WallAssignment & { origin: "native" | "confirmed" })[];
  assignments: WallAssignment[];
  publications: (WallPublication & { active: boolean })[];
  memberships: (WallPublication & { goal: string; active: boolean })[];
  history: { id: string; input: WallObservation }[];
  coverage: WallCoverage;
}
export interface WallCatalogEdit {
  expectedVersion: string;
  change:
    | { op: "observe"; id: string; input: WallObservation }
    | ({ op: "publish-metric"; goal: string } & WallPublication)
    | { op: "project"; project: WallProject & { share: WallShare } }
    | { op: "delete"; id: string }
    | ({ op: "publish" } & WallPublication)
    | ({ op: "assign"; confirmed: true } & WallAssignment)
    | ({ op: "remove" } & WallEdge);
}
type WallMeasurement = { id: string; goal: string } & ({ masked: true } | ({
  direction: WallDirection; source: string; available?: boolean;
} & (
  | { state: "never-measured" }
  | { state: "stale" | "unavailable"; last: WallSample }
  | (WallSample & { state: "fresh"; ruleId?: string; signal?: WallWarning; discrepancy?: boolean } & (
    | { trend: "insufficient-history" }
    | { trend: "improving" | "stable" | "worsening"; delta: number;
      baseline: WallSample & { period: Required<WallSelection>["comparison"] } }
  ))
)));
interface WallWorkRef { id: string; kind: "task" | "meeting" | "run" }
type WallDecision = WallWorkRef & { title: string; attentionKey: string };
export interface WallStrategy extends Required<Omit<WallSelection, "severity">>, Pick<WallSelection, "severity"> {
  timeZone: string;
  coverage: WallCoverage & { measurements: WallReady | "partial" };
  records: ({ [K in keyof WallEntry]: WallEntry[K] } & { assessment: WallAssessment | "unknown"; assessedAt?: string; cadence: WallCadence;
    lastReview?: string; nextReview?: string; overdue: boolean })[];
  links: (WallLink & { origin: "native" | "confirmed" })[];
  measurements: WallMeasurement[];
  rules: (WallRule & { approved: true; condition: string; measurement: string })[];
  work: (WallWorkRef & { title: string; projects: string[]; start?: string; end?: string; due?: string;
    attentionKey?: string; active?: boolean; blocked?: boolean; neglected?: boolean })[];
  needsYou: WallDecision[];
  exceptions: {
    severity: Required<WallSelection>["severity"];
    reason: WallWarning | "missed-deadline" | "blocked" | "overdue-review" | "worsening-trend" | "neglected"
      | "stale" | "unavailable" | "never-measured" | "assessment-disagreement" | "unlinked-project";
    record?: string; measurement?: string; ruleId?: string; work?: WallWorkRef; source?: keyof WallStrategy["coverage"];
  }[];
  totals: { mission: number; goal: number; project: number; work: number };
  rollups: { id: string; goals: number; projects: number; work: number; weightedLinks?: number; directWeight?: number | null }[];
}
export type WallSignal = "changed";
export interface WallSnapshot {
  portfolio?: WallPortfolio;
  version: 1;
  observedAt: number;
  expiresAt: number;
  audience: WallAudience;
  panels: WallRectangle[];
  operational: WallOperational;
  strategy: WallStrategy | null;
}
