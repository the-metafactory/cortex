import { z } from "zod";
import type { WallCatalog, WallReviewSchedule } from "../../../desk-api";
import { wallId } from "./wall-audience";

const cadence = z.enum(["weekly", "monthly", "quarterly"]);
const assessment = z.enum(["on-track", "at-risk", "off-track"]);
const stamp = z.iso.datetime().refine(value => Date.parse(value) >= 0);
const unit = z.string().trim().min(1).max(64);
const hours = z.int().positive().max(87600);
const metric = { measurement: wallId };
const observation = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("schedule"), cadence: cadence.optional(), once: z.iso.date().optional() }),
  z.strictObject({ type: z.literal("review"), at: stamp }),
  z.strictObject({ type: z.literal("assessment"), status: assessment.nullable(), at: stamp }),
  z.strictObject({
    type: z.literal("metric"), ...metric, direction: z.enum(["higher", "lower"]), baselineAt: stamp.optional(),
    sensor: z.strictObject({ name: wallId.refine(name => name !== "manual"), freshHours: hours, overrideHours: hours.optional() }).optional(),
  }),
  z.strictObject({ type: z.literal("availability"), ...metric, available: z.boolean(), at: stamp }),
  z.strictObject({ type: z.literal("sample"), ...metric, at: stamp, value: z.number(), unit }),
  z.strictObject({
    type: z.literal("rule"), ...metric, confirmed: z.literal(true),
    rule: z.strictObject({
      id: wallId, unit, threshold: z.number(), tolerance: z.number().nonnegative(), graceHours: hours.or(z.literal(0)),
      signal: assessment.exclude(["on-track"]),
    }).nullable(),
  }),
]);
export const wallHistory = z.array(z.strictObject({ id: wallId, input: observation }));
export type History = z.infer<typeof wallHistory>;
type Input = History[number]["input"];
type EventOf<K extends Input["type"]> = Extract<Input, { type: K }>;
export const observe = z.strictObject({ op: z.literal("observe"), id: wallId, input: observation });

export function appendObservation(history: History, { id, input }: History[number], now: number) {
  if ("at" in input && Date.parse(input.at) > now) return false;
  const prior = history.filter(row => row.id === id).map(row => row.input);
  if ("measurement" in input) {
    if (!id.startsWith("G")) return false;
    const previous = history.findLast(row => row.input.type === "metric" && row.input.measurement === input.measurement);
    if (previous && previous.id !== id) return false;
    const metric = previous?.input;
    if (metric?.type !== "metric") {
      if (input.type !== "metric") return false;
    } else {
      if (input.type === "metric" && metric.sensor?.name !== input.sensor?.name) return false;
      if (input.type === "availability" && !metric.sensor) return false;
    }
    if (input.type === "rule" && input.rule && history.some(row =>
      row.input.type === "rule" && row.input.rule?.id === input.rule?.id)) return false;
  }
  if ("at" in input && prior.some(event => event.type === input.type && "at" in event &&
    (!("measurement" in input) || ("measurement" in event && event.measurement === input.measurement)) &&
    (input.type === "sample" ? Date.parse(event.at) === Date.parse(input.at) : Date.parse(event.at) >= Date.parse(input.at)))) return false;
  history.push({ id, input });
  return true;
}

function nextDate(at: string, interval: z.infer<typeof cadence>) {
  const due = new Date(at);
  if (interval === "weekly") due.setUTCDate(due.getUTCDate() + 7);
  else {
    const day = due.getUTCDate();
    due.setUTCMonth(due.getUTCMonth() + (interval === "monthly" ? 2 : 4), 0);
    due.setUTCDate(Math.min(day, due.getUTCDate()));
  }
  return due.toISOString().slice(0, 10);
}

export function reviewStatus(id: string, inputs: Input[], now: number) {
  const schedule = inputs.findLast(event => event.type === "schedule");
  const last = inputs.findLast(event => event.type === "review" && Date.parse(event.at) <= now);
  const rating = inputs.findLast(event => event.type === "assessment" && Date.parse(event.at) <= now);
  const interval = schedule?.cadence ?? (id.startsWith("M") ? "quarterly" : id.startsWith("G") ? "monthly" : "weekly");
  const once = schedule && (!last || inputs.indexOf(schedule) > inputs.indexOf(last)) ? schedule.once : undefined;
  const lastReview = last?.type === "review" ? last.at : undefined;
  const nextReview = once ?? (lastReview && nextDate(lastReview, interval));
  return {
    assessment: rating?.type === "assessment" && rating.status ? rating.status : "unknown" as const,
    assessedAt: rating?.type === "assessment" ? rating.at : undefined,
    schedule: { cadence: interval, lastReview, nextReview, overdue: !!nextReview && nextReview < new Date(now).toISOString().slice(0, 10) },
    once,
  };
}

export function reviewSchedules({ records, history }: Pick<WallCatalog, "records" | "history">, now: number): WallReviewSchedule[] {
  const byRecord = Map.groupBy(history, row => row.id);
  return records.map(({ id }) => {
    const inputs = byRecord.get(id)?.map(row => row.input) ?? [];
    const { schedule, once } = reviewStatus(id, inputs, now);
    return { id, ...schedule, once };
  });
}

export const metricEvents = (inputs: Input[]) => inputs.filter(input => "measurement" in input);
export type Sample = Pick<EventOf<"sample">, "value" | "unit" | "at">;
