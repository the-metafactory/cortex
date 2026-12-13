import { z } from "zod";
import type {
  PlanDimension, PlanExport, PlanHorizon, PlanMeasure, PlanObservation, PlanPeriod,
  PortfolioPlan, PortfolioPlanResponse,
} from "../../../desk-api/wire/portfolio-plan";
import { revision } from "./portfolio-reader";
import { wallProjectId } from "./wall-audience";

const horizons = ["mission", "annual", "quarterly", "weekly", "daily", "live"] as const;
const dimensions = ["humanMinutes", "agentMinutes", "costMinor", "attentionMinutes"] as const;
const measures = [...dimensions, "outcomes"] as const;
const identifier = z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/);
const currency = z.string().regex(/^[A-Z]{3}$/);
const maximum = 4_503_599_627_370_495;
const quantity = z.int().min(0).max(maximum);
const bps = z.int().min(0).max(10_000);
const limit = z.strictObject({ soft: quantity, hard: quantity }).refine(row => row.soft <= row.hard);
const allocation = z.strictObject({
  projectId: wallProjectId, areaId: z.string().min(1).max(256).nullable(),
  measure: z.enum(measures), targetBps: bps, driftBps: bps, limits: z.record(z.enum(dimensions), limit),
});
const interval = { startAt: quantity, endAt: quantity };
const period = z.strictObject({
  ...interval, id: identifier, parent: identifier.nullable(), horizon: z.enum(horizons),
  reviewAt: quantity, protected: z.array(z.strictObject(interval)).max(64), allocations: z.array(allocation).min(1).max(64),
});
const rank = (level: PlanHorizon) => horizons.indexOf(level);

function nested({ periods }: PortfolioPlan) {
  const ids = new Map(periods.map(item => [item.id, item]));
  if (ids.size !== periods.length) return false;
  for (const item of periods) {
    if (item.startAt >= item.endAt || item.reviewAt < item.startAt || item.reviewAt > item.endAt) return false;
    if (item.protected.some(slot => slot.startAt >= slot.endAt || slot.startAt < item.startAt || slot.endAt > item.endAt)) return false;
    if (item.parent !== null) {
      const parent = ids.get(item.parent);
      if (!parent || rank(parent.horizon) >= rank(item.horizon) || item.startAt < parent.startAt || item.endAt > parent.endAt) return false;
    }
    if (periods.some(other => other !== item && other.parent === item.parent &&
      other.startAt < item.endAt && other.endAt > item.startAt)) return false;
    if (new Set(item.allocations.map(row => row.projectId)).size !== item.allocations.length) return false;
    for (const measure of measures) {
      if (item.allocations.filter(row => row.measure === measure).reduce((sum, row) => sum + row.targetBps, 0) > 10_000) return false;
    }
  }
  return true;
}

export const portfolioPlan = z.strictObject({
  version: z.literal(1), policyId: identifier, currency, periods: z.array(period).min(1).max(64),
}).refine(nested);

export const planObservation = z.strictObject({
  id: identifier, workId: revision, at: quantity, currency,
  humanMinutes: quantity.optional(), agentMinutes: quantity.optional(), costMinor: quantity.optional(),
  attentionMinutes: quantity.optional(), outcomes: quantity.optional(),
}).refine(event => measures.some(key => event[key] !== undefined));

export const planRequest = z.union([
  z.strictObject({ expectedVersion: revision, action: z.strictObject({ kind: z.literal("compare"), plan: portfolioPlan }) }),
  z.strictObject({
    expectedVersion: revision, approved: z.literal(true),
    action: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("approve"), plan: portfolioPlan }),
      z.strictObject({ kind: z.literal("observe"), observation: planObservation }),
    ]),
  }),
]);

function dimensionMap<T>(value: (key: PlanDimension) => T): Record<PlanDimension, T> {
  return { humanMinutes: value("humanMinutes"), agentMinutes: value("agentMinutes"),
    costMinor: value("costMinor"), attentionMinutes: value("attentionMinutes") };
}

function usage(events: PlanObservation[], currency: string) {
  const sum = (key: PlanMeasure) => {
    let total: number | null = null;
    for (const event of events) {
      const value = event[key];
      if (value === undefined) continue;
      if (key === "costMinor" && currency !== event.currency) return null;
      total = (total ?? 0) + value;
      if (total > maximum) throw new Error("Reading overflow");
    }
    return total;
  };
  return { ...dimensionMap(sum), outcomes: sum("outcomes") };
}

export function latestAttention(measurements: PlanObservation[], now: number, endAt = Infinity) {
  const debt = new Map<string, PlanObservation>();
  for (const event of measurements) {
    if (event.at > now || event.at >= endAt) continue;
    const { attentionMinutes } = event;
    if (attentionMinutes === undefined) continue;
    const prior = debt.get(event.workId);
    if (prior?.at === event.at && prior.attentionMinutes !== attentionMinutes) throw new Error("Ambiguous attention reading");
    if (!prior || event.at > prior.at) debt.set(event.workId, { id: event.id, workId: event.workId, at: event.at, currency: event.currency, attentionMinutes });
  }
  return debt;
}

function readings(period: PlanPeriod, measurements: PlanObservation[], now: number) {
  const events: PlanObservation[] = [];
  for (const item of measurements) {
    if (item.at < period.startAt || item.at > now || item.at >= period.endAt) continue;
    const { attentionMinutes: _debt, ...event } = item;
    events.push(event);
  }
  if (now >= period.startAt) events.push(...latestAttention(measurements, now, period.endAt).values());
  return events;
}

function status({ hard, soft }: { hard: number; soft: number }, used: number | null) {
  return used === null ? "unknown" : used >= hard ? "hard" : used >= soft ? "soft" : "within";
}

type Assessment = NonNullable<PortfolioPlanResponse["actuals"]>;
type Membership = Map<string, Set<string>>;
const active = (range: { startAt: number; endAt: number }, now: number) => range.startAt <= now && now < range.endAt;

function deduplicate(events: PlanObservation[]) {
  const unique = new Map<string, PlanObservation>();
  for (const row of events) {
    const prior = unique.get(row.id);
    if (prior && JSON.stringify(prior) !== JSON.stringify(row)) throw new Error("Conflicting observation");
    unique.set(row.id, row);
  }
  return [...unique.values()];
}

export function evaluatePlan(plan: PortfolioPlan, work: Membership, events: PlanObservation[], now: number): Assessment {
  const measurements = deduplicate(events);
  const periods: Assessment["periods"] = [];
  const rows: Assessment["rows"] = [];
  const protectedTime = plan.periods.some(item => item.protected.some(slot => active(slot, now)));
  for (const item of plan.periods) {
    const evidence = readings(item, measurements, now);
    const scoped = evidence.filter(event => item.allocations.some(row => work.get(event.workId)?.has(row.projectId)));
    const totals = usage(scoped, plan.currency);
    periods.push({ periodId: item.id, active: active(item, now), reviewDue: now >= item.reviewAt,
      protectedTime: active(item, now) && protectedTime, totals });
    for (const row of item.allocations) {
      const used = usage(scoped.filter(event => work.get(event.workId)?.has(row.projectId)), plan.currency);
      const value = used[row.measure];
      const total = totals[row.measure];
      const actualBps = value !== null && total ? Math.round(value / total * 10_000) : null;
      const driftBps = actualBps === null ? null : actualBps - row.targetBps;
      rows.push({ periodId: item.id, projectId: row.projectId, actualBps, targetBps: row.targetBps, driftBps,
        driftAlert: driftBps === null ? null : Math.abs(driftBps) > row.driftBps, used,
        pressures: dimensionMap(key => status(row.limits[key], used[key])) });
    }
  }
  return { periods, rows };
}

export function planHandoff(plan: PortfolioPlan, facts: Assessment, work: Membership, approvalId: string, now: number): PlanExport | null {
  const windows = plan.periods.flatMap(item => [item, ...item.protected]);
  const boundaries = windows.flatMap(item => [item.startAt, item.endAt]).filter(time => time > now);
  const expiresAt = Math.min(now + 60_000, ...boundaries);
  const entries: PlanExport["entries"] = [];
  const priority = new Set<string>();
  const byProject = new Map<string, string[]>();
  for (const [id, memberships] of work) {
    for (const project of memberships) {
      const ids = byProject.get(project) ?? [];
      ids.push(id);
      byProject.set(project, ids);
    }
  }
  for (const ids of byProject.values()) ids.sort();
  const levels = plan.periods.filter(item => active(item, now)).sort((a, b) => rank(b.horizon) - rank(a.horizon));
  for (const item of levels) {
    const current = facts.periods.find(row => row.periodId === item.id);
    if (!current?.active) return null;
    for (const allocation of item.allocations) {
      const { projectId, targetBps, limits } = allocation;
      const row = facts.rows.find(candidate => candidate.periodId === item.id && candidate.projectId === projectId);
      const workIds = byProject.get(projectId);
      if (!row || !workIds?.length) continue;
      const budgets = dimensionMap(key => ({ ...limits[key], used: row.used[key] }));
      entries.push({
        priority: !priority.has(projectId), startAt: now, endAt: expiresAt, workIds, approvalId,
        preview: { version: 1, policyId: plan.policyId, periodId: item.id, projectId, measure: allocation.measure, targetBps, actualBps: row.actualBps,
          protectedTime: current.protectedTime, budgets },
      });
      priority.add(projectId);
    }
  }
  const result: PlanExport = { version: 1, observedAt: now, expiresAt, currency: plan.currency, entries };
  return entries.length && Buffer.byteLength(JSON.stringify(result)) <= 1_048_576 ? result : null;
}
