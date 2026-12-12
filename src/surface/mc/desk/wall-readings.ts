import { z } from "zod";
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
  const limit = lower ? rule.threshold + rule.tolerance : rule.threshold - rule.tolerance;
  const condition = (lower ? "Above " : "Below ") + String(limit) + " " + rule.unit;
  let start = now;
  for (const sample of samples.toReversed()) {
    const at = Date.parse(sample.at);
    if (at < since || start - at > freshness || sample.unit !== rule.unit ||
      !(lower ? sample.value > limit : sample.value < limit)) break;
    start = at;
    if (now - start >= rule.graceHours * hour) return { ...rule, condition, measurement: metric.measurement, approved: true as const };
  }
  return undefined;
}

function reading(goal: string, events: Event[], metric: Metric, now: number, period: Period, assessment: string) {
  const { measurement: id, direction, sensor } = metric;
  const rows = events.filter(event => event.measurement === id);
  const samples = rows.filter(row => row.type === "sample").filter(row => Date.parse(row.at) <= now)
    .map(({ value, unit, at }) => ({ value, unit, at })).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const last = samples.at(-1);
  const availability = rows.filter(row => row.type === "availability").filter(row => Date.parse(row.at) <= now);
  const freshness = sensor ? (sensor.overrideHours ?? sensor.freshHours) * hour : Infinity;
  const base = { id, goal, direction, source: sensor?.name ?? "manual" };
  if (availability.at(-1)?.available === false) return { value: { ...base, state: "unavailable" as const, last } };
  if (!last) return { value: { ...base, state: "never-measured" as const } };
  if (now - Date.parse(last.at) > freshness) return { value: { ...base, state: "stale" as const, last } };
  const approved = rows.findLast(row => row.type === "rule" || (row.type === "metric" && row.direction !== direction));
  const outage = availability.findLastIndex(row => !row.available);
  const recovery = outage >= 0 ? availability[outage + 1] : undefined;
  const rule = approved?.type === "rule" && approved.rule
    ? evaluate(metric, approved.rule, samples, now, freshness, recovery ? Date.parse(recovery.at) : 0) : undefined;
  return {
    value: {
      ...base, state: "fresh" as const, ...last, ...compare(metric, period, samples, last),
      ...(rule && { ruleId: rule.id, signal: rule.signal, discrepancy: assessment !== "unknown" && assessment !== rule.signal }),
    },
    rule,
  };
}

export function strategicReadings<T extends { id: string }>(records: T[], history: History, now: number, period: Period) {
  const rows = records.map(record => {
    const id = record.id;
    const inputs = history.filter(row => row.id === id).map(row => row.input);
    const status = reviewStatus(id, inputs, now);
    const events = metricEvents(inputs);
    const metrics = new Map(events.filter(row => row.type === "metric").map(row => [row.measurement, row]));
    const readings = Array.from(metrics.values(), metric => reading(id, events, metric, now, period, status.assessment));
    return { record: { ...record, ...status }, readings };
  });
  const all = rows.flatMap(row => row.readings);
  return {
    records: rows.map(row => row.record),
    measurements: all.map(row => row.value),
    rules: all.flatMap(row => row.rule ? [row.rule] : []),
  };
}
