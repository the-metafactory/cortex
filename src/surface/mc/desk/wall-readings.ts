import { z } from "zod";
import { ruleLimit } from "./wall-limit";
import { metricEvents, reviewStatus, type History, type Sample } from "./wall-observations";

export const comparisonPeriod = z.enum(["baseline", "previous-week", "previous-month"]);
type Period = z.infer<typeof comparisonPeriod>;
type Event = ReturnType<typeof metricEvents>[number];
type Metric = Extract<Event, { type: "metric" }>;
type Rule = NonNullable<Extract<Event, { type: "rule" }>["rule"]>;
const hour = 3600000;

function compare(metric: Metric, period: Period, samples: Sample[], latest: Sample) {
  const boundary = new Date(latest.at);
  if (period === "previous-week") boundary.setUTCDate(boundary.getUTCDate() - 7);
  if (period === "previous-month") {
    const day = boundary.getUTCDate();
    boundary.setUTCDate(0);
    boundary.setUTCDate(Math.min(day, boundary.getUTCDate()));
  }
  const earliest = boundary.getTime() - (period === "previous-week" ? 7 : 31) * 24 * hour;
  const prior = samples.findLast(sample => sample !== latest && (period === "baseline"
    ? !!metric.baselineAt && Date.parse(sample.at) === Date.parse(metric.baselineAt)
    : Date.parse(sample.at) > earliest && Date.parse(sample.at) <= boundary.getTime()));
  const delta = prior && latest.value - prior.value;
  if (prior?.unit !== latest.unit || delta === undefined || !Number.isFinite(delta)) {
    return { trend: "insufficient-history" as const };
  }
  const improving = metric.direction === "higher" ? delta > 0 : delta < 0;
  return {
    baseline: { period, ...prior }, delta,
    trend: delta === 0 ? "stable" as const : improving ? "improving" as const : "worsening" as const,
  };
}

function evaluate(metric: Metric, rule: Rule, samples: Sample[], now: number, freshness: number, since: number) {
  const lower = metric.direction === "lower";
  const limit = ruleLimit(rule.threshold, rule.tolerance, lower);
  const condition = (lower ? "Above " : "Below ") + limit.text + " " + rule.unit;
  let start = now;
  for (const sample of samples.toReversed()) {
    const at = Date.parse(sample.at);
    if (at < since || start - at > freshness || sample.unit !== rule.unit ||
      !limit.breached(sample.value)) break;
    start = at;
    if (now - start >= rule.graceHours * hour) return { ...rule, condition, measurement: metric.measurement, approved: true as const };
  }
  return undefined;
}

export function activeMeasurementRule(rows: Event[], direction: Metric["direction"]) {
  const approved = rows.findLast(row => row.type === "rule" || (row.type === "metric" && row.direction !== direction));
  return approved?.type === "rule" ? approved.rule : undefined;
}

function reading(goal: string, rows: Event[], metric: Metric, now: number, period: Period, assessment: string) {
  const { measurement: id, direction, sensor } = metric;
  const samples = rows.filter(row => row.type === "sample").filter(row => Date.parse(row.at) <= now)
    .map(({ value, unit, at }) => ({ value, unit, at })).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const last = samples.at(-1);
  const availability = rows.filter(row => row.type === "availability").filter(row => Date.parse(row.at) <= now);
  const freshness = sensor ? (sensor.overrideHours ?? sensor.freshHours) * hour : Infinity;
  const available = availability.at(-1)?.available;
  const base = { id, goal, direction, source: sensor?.name ?? "manual", available };
  if (!last) return { value: { ...base, state: "never-measured" as const } };
  if (available === false) return { value: { ...base, state: "unavailable" as const, last } };
  if (now - Date.parse(last.at) > freshness) return { value: { ...base, state: "stale" as const, last } };
  const approved = activeMeasurementRule(rows, direction);
  const outage = availability.findLastIndex(row => !row.available);
  const recovery = outage >= 0 ? availability[outage + 1] : undefined;
  const rule = approved
    ? evaluate(metric, approved, samples, now, freshness, recovery ? Date.parse(recovery.at) : 0) : undefined;
  return {
    value: {
      ...base, state: "fresh" as const, ...last, ...compare(metric, period, samples, last),
      ...(rule && { ruleId: rule.id, signal: rule.signal, discrepancy: assessment !== "unknown" && assessment !== rule.signal }),
    },
    rule,
  };
}

export function strategicReadings<T extends { id: string }>(records: T[], history: History, now: number, period: Period) {
  const byRecord = Map.groupBy(history, row => row.id);
  const rows = records.map(record => {
    const id = record.id;
    const inputs = byRecord.get(id)?.map(row => row.input) ?? [];
    const { assessment, assessedAt, schedule } = reviewStatus(id, inputs, now);
    const groups = Map.groupBy(metricEvents(inputs), input => input.measurement);
    const readings = Array.from(groups.values(), events => {
      const metric = events.findLast(event => event.type === "metric");
      if (!metric) throw new Error("Missing Wall metric definition");
      return reading(id, events, metric, now, period, assessment);
    });
    return { record: { ...record, assessment, assessedAt, ...schedule }, readings };
  });
  const all = rows.flatMap(row => row.readings);
  return {
    records: rows.map(row => row.record),
    measurements: all.map(row => row.value),
    rules: all.flatMap(row => row.rule ? [row.rule] : []),
  };
}
