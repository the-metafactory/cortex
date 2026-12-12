import { z } from "zod";
import type { PortfolioHealth } from "../../../desk-api/wire/portfolio-health";
import { wallProjectId } from "./wall-audience";

const day = 86_400_000;
const instant = z.int().nonnegative().max(8_640_000_000_000_000);
const fraction = z.number().min(0).max(1);
const count = z.int().nonnegative();
const digest = z.string().regex(/^[0-9a-f]{64}$/);
export const healthPreference = z.strictObject({
  project: wallProjectId,
  thresholds: z.strictObject({
    minimumProgress: fraction, maxIdleDays: count, maxBlockers: count, graceDays: count, minimumGoalShare: fraction,
  }),
  milestoneDueAt: instant.nullable(), lastActivityAt: instant.nullable(), blockers: count.nullable(),
});
const evidence = z.strictObject({
  id: wallProjectId, lifecycle: z.string().min(1).max(32), goalShare: fraction.nullable(), membership: digest,
  progress: fraction.nullable(), preference: healthPreference.nullable(),
});
const snapshot = z.strictObject({ scope: digest, at: instant, rows: z.array(evidence).max(1024) });
const action = z.strictObject({
  requestId: z.uuid(), kind: z.enum(["health", "refresh", "rule", "override", "review"]),
});
const frame = snapshot.extend({ action });
const capacity = 90;
export const healthLog = z.strictObject({
  preferences: z.array(healthPreference).max(1024), frames: z.array(frame).max(capacity),
});
type Log = z.infer<typeof healthLog>;
type Snapshot = z.infer<typeof snapshot>;
type Evaluation = PortfolioHealth["current"][number];
type Signal = Evaluation["signals"][number];

export function healthSnapshot(scope: string, at: number, rows: z.infer<typeof evidence>[]) {
  return snapshot.parse({ scope, at, rows });
}

export function recordHealth(log: Log, current: Snapshot, event: z.infer<typeof action>) {
  if (log.frames.some(entry => entry.action.requestId === event.requestId)) return;
  log.frames = [...log.frames, { ...current, action: event }].slice(-capacity);
}

export function evaluateHealth({ id, preference, lifecycle, progress, goalShare }: Omit<Snapshot["rows"][number], "membership">, at: number, includeGoals = true): Evaluation {
  if (!preference) return { id, status: "unknown", progress, signals: [] };
  const { thresholds, milestoneDueAt, blockers, lastActivityAt } = preference;
  const signals: Signal[] = [];
  function check(kind: Signal["kind"], value: number | null, threshold: number, minimum = false) {
    const status = value === null ? "unknown"
      : (minimum ? value >= threshold : value <= threshold) ? "on-track"
      : kind === "milestone" ? "off-track" : "at-risk";
    signals.push({ kind, status, value, threshold });
  }
  const idle = lastActivityAt === null || lastActivityAt > at ? null : (at - lastActivityAt) / day;
  const overdue = milestoneDueAt === null ? null : lifecycle === "completed" ? 0 : Math.max(0, (at - milestoneDueAt) / day);
  check("progress", progress, thresholds.minimumProgress, true);
  check("activity", idle, thresholds.maxIdleDays);
  check("blockers", blockers, thresholds.maxBlockers);
  check("milestone", overdue, thresholds.graceDays);
  if (includeGoals) check("goals", goalShare, thresholds.minimumGoalShare, true);
  const states = new Set(signals.map(row => row.status));
  const status = states.has("off-track") ? "off-track" : states.has("at-risk") ? "at-risk"
    : states.has("unknown") ? "unknown" : "on-track";
  return { id, signals, status, progress };
}

function compare(history: PortfolioHealth["history"], days: number): PortfolioHealth["comparison"] {
  const last = history.at(-1);
  if (!last) return null;
  const target = Math.floor(last.at / day) - days;
  const prior = history.findLast(entry => Math.floor(entry.at / day) === target);
  if (!prior) return null;
  const before = new Map(prior.projects.map(row => [row.id, row]));
  const changes = last.projects.flatMap(({ id, status, progress }) => {
    const previous = before.get(id);
    if (!previous) return [];
    const delta = progress === null || previous.progress === null ? null : progress - previous.progress;
    return [{ id, before: previous.status, after: status, delta }];
  });
  return { from: prior.at, to: last.at, changes };
}

export function healthView(log: Log, current: Snapshot, days: number): Omit<PortfolioHealth, "rollups"> {
  const ids = new Set(current.rows.map(row => row.id));
  const preferences = log.preferences.filter(row => ids.has(row.project));
  const events: PortfolioHealth["events"] = [];
  const history: PortfolioHealth["history"] = [];
  const membership = new Map<string, string>();
  const frames = log.frames.filter(row => row.scope === current.scope && row.at <= current.at)
    .sort((a, b) => a.at - b.at);
  for (const { at, rows, action } of frames) {
    const visible = rows.filter(row => ids.has(row.id));
    const membershipChanged: string[] = [];
    for (const { id, membership: digest } of visible) {
      if (membership.has(id) && membership.get(id) !== digest) membershipChanged.push(id);
      membership.set(id, digest);
    }
    events.push({ at, ...action, membershipChanged });
    history.push({ at, projects: visible.map(row => evaluateHealth(row, at)) });
  }
  return {
    preferences, events, history, comparison: compare(history, days),
    current: current.rows.map(row => evaluateHealth(row, current.at)),
  };
}
