import type { WallRectangle } from "./wall-layout";
import type { WallOperational } from "./wall-operational";

export type WallAudience = "public" | "office" | "personal";
interface Display {
  displayId: string;
  name: string;
  audience: WallAudience;
  ceiling: WallAudience;
}
export interface WallDisplays {
  origin: string;
  displays: (Display & {
    current: WallAudience;
    configured: number;
    expires: number | null;
    status: "active" | "pending" | "inactive";
  })[];
}
export type WallCommand = ({ op: "register" } & Display)
  | { op: "rotate" | "revoke"; displayId: string }
  | { op: "setAudience"; displayId: string; audience: WallAudience };
export type WallApproval = { challenge: string; deadline: number } | { ok: true };
export interface WallSelection {
  view?: "portfolio" | "current" | "exceptions";
  horizon?: "now" | "today" | "this-week" | "next-30-days";
  comparison?: "baseline" | "previous-week" | "previous-month";
  severity?: "critical" | "warning" | "attention" | "informational";
}
type Share = Exclude<WallAudience, "personal">[];
type Cadence = "weekly" | "monthly" | "quarterly";
type Warning = "at-risk" | "off-track";
type Assessment = "on-track" | Warning;
type Direction = "higher" | "lower";
interface Sample { value: number; unit: string; at: string }
interface Rule { id: string; unit: string; threshold: number; tolerance: number; graceHours: number; signal: Warning }
export type WallObservation =
  | { type: "schedule"; cadence?: Cadence; once?: string }
  | { type: "review"; at: string }
  | { type: "assessment"; at: string; status: Assessment | null }
  | { type: "metric"; measurement: string; direction: Direction; baselineAt?: string;
    sensor?: { name: string; freshHours: number; overrideHours?: number } }
  | { type: "availability"; measurement: string; available: boolean; at: string }
  | ({ type: "sample"; measurement: string } & Sample)
  | { type: "rule"; measurement: string; confirmed: true; rule: Rule | null };
interface Project { id: string; title: string; lifecycle: "draft" | "active" | "paused" | "completed" | "archived" }
interface Objective { id: string; title: string; source: "soma"; kind: "mission" | "goal";
  lifecycle: "unknown" | "draft" | "active" | "paused" | "achieved" | "dropped" }
type Entry = Objective | (Project & { source: "threva"; kind: "project" });
interface Edge { from: string; to: string }
type Link = Edge & { primary: boolean; weight?: number };
type Assignment = Link & { share: Share };
interface Publication { id: string; share: Share }
type Ready = "ready" | "unavailable";
interface Coverage { missions: Ready; goals: Ready; projects: Ready }
export interface WallCatalog {
  version: string;
  revision: number;
  records: (Entry & { share: Share })[];
  links: (Assignment & { origin: "native" | "confirmed" })[];
  assignments: Assignment[];
  publications: (Publication & { active: boolean })[];
  memberships: (Publication & { goal: string; active: boolean })[];
  history: { id: string; input: WallObservation }[];
  coverage: Coverage;
}
export interface WallCatalogEdit {
  expectedVersion: string;
  change:
    | { op: "observe"; id: string; input: WallObservation }
    | ({ op: "publish-metric"; goal: string } & Publication)
    | { op: "project"; project: Project & { share: Share } }
    | { op: "delete"; id: string }
    | ({ op: "publish" } & Publication)
    | ({ op: "assign"; confirmed: true } & Assignment)
    | ({ op: "remove" } & Edge);
}
type Measurement = { id: string; goal: string } & ({ masked: true } | ({
  direction: Direction; source: string; available?: boolean;
} & (
  | { state: "never-measured" }
  | { state: "stale" | "unavailable"; last: Sample }
  | (Sample & { state: "fresh"; ruleId?: string; signal?: Warning; discrepancy?: boolean } & (
    | { trend: "insufficient-history" }
    | { trend: "improving" | "stable" | "worsening"; delta: number;
      baseline: Sample & { period: Required<WallSelection>["comparison"] } }
  ))
)));
interface WorkRef { id: string; kind: "task" | "meeting" | "run" }
type Decision = WorkRef & { title: string; attentionKey: string };
export interface WallStrategy extends Required<Omit<WallSelection, "severity">>, Pick<WallSelection, "severity"> {
  timeZone: string;
  coverage: Coverage & { measurements: Ready | "partial" };
  records: ({ [K in keyof Entry]: Entry[K] } & { assessment: Assessment | "unknown"; assessedAt?: string; cadence: Cadence;
    lastReview?: string; nextReview?: string; overdue: boolean })[];
  links: (Link & { origin: "native" | "confirmed" })[];
  measurements: Measurement[];
  rules: (Rule & { approved: true; condition: string; measurement: string })[];
  work: (WorkRef & { title: string; projects: string[]; start?: string; end?: string; due?: string;
    attentionKey?: string; active?: boolean; blocked?: boolean; neglected?: boolean })[];
  needsYou: Decision[];
  exceptions: {
    severity: Required<WallSelection>["severity"];
    reason: Warning | "missed-deadline" | "blocked" | "overdue-review" | "worsening-trend" | "neglected"
      | "stale" | "unavailable" | "never-measured" | "assessment-disagreement" | "unlinked-project";
    record?: string; measurement?: string; ruleId?: string; work?: WorkRef; source?: keyof WallStrategy["coverage"];
  }[];
  totals: { mission: number; goal: number; project: number; work: number };
  rollups: { id: string; goals: number; projects: number; work: number; weightedLinks?: number; directWeight?: number | null }[];
}
export type WallSignal = "changed";
export interface WallSnapshot {
  version: 1;
  observedAt: number;
  expiresAt: number;
  audience: WallAudience;
  panels: WallRectangle[];
  operational: WallOperational;
  strategy: WallStrategy | null;
}
