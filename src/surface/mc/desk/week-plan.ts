import { availableTasks, type OutlineNode } from "../../../balance";
import type { DeskView, MyDayView, WeekGap, WeekHold, WeekPreview } from "../../../desk-api";
import type { DeskOptions } from "./compose";
import { clock, localDay, startOfDay } from "./time";

type Plan = Pick<WeekPreview, "days" | "suggestions" | "held" | "complete" | "gaps">;
type Day = Plan["days"][number];
interface Candidate { task: OutlineNode; hold?: WeekHold }

export const weekMinute = (at: number) => Math.ceil(at / 60000) * 60000;

function dayOff(desk: DeskOptions, date: string) {
  const policy = desk.myDay?.dayOff;
  const override = policy?.overrides?.[date];
  if (override) return override === "off";
  const working = policy?.workingDays;
  return working ? !working.includes(new Date(date + "T12:00:00Z").getUTCDay()) : null;
}

function boundary(date: string, time: string) {
  const at = Date.parse(date + "T" + time + ":00");
  if (!Number.isFinite(at) || clock(at) !== time || localDay(at) !== date) return null;
  const offset = new Date(startOfDay(at, 1)).getTimezoneOffset() - new Date(at).getTimezoneOffset();
  const later = at + offset * 60_000;
  return offset > 0 && localDay(later) === date && clock(later) === time ? null : at;
}

function freeMinutes(calendar: NonNullable<DeskView["calendarAvailability"]>, start: number, end: number) {
  const busy: [number, number][] = [];
  for (const event of calendar.events) {
    if (event.availability.status === "free" || event.at >= end) continue;
    if (event.end === undefined || event.end <= event.at) return null;
    if (event.end <= start) continue;
    if (event.availability.status !== "busy") return null;
    busy.push([Math.max(start, event.at), Math.min(end, event.end)]);
  }
  let available = end - start;
  let through = start;
  for (const [from, to] of busy.sort(([a], [b]) => a - b)) {
    available -= Math.max(0, to - Math.max(from, through));
    through = Math.max(through, to);
  }
  return Math.floor(available / 60_000);
}

function estimate(task: OutlineNode) {
  const minutes = task.estimateMinutes;
  return minutes && Number.isSafeInteger(minutes) && minutes > 0 ? minutes : null;
}

function inventory(plan: MyDayView) {
  const reserved = new Map<string, number | null>();
  const assigned = new Set(plan.work.confirmedIds);
  const pick = plan.work.selection;
  if (pick.kind === "manual") assigned.add(pick.id);
  const hidden = new Set(plan.studioProjects.filter(project => project.state !== "active").map(project => project.id));
  if (plan.studioStatus === "unavailable") for (const row of plan.studioTasks) hidden.add(row.id);
  const actionable = new Set(availableTasks(plan.outline, plan.date).map(item => item.task.id));
  const candidates = new Map<string, Candidate>();
  const seen = new Set<string>();
  let incomplete = false;
  function visit(task: OutlineNode, deferred: boolean) {
    if (seen.has(task.id)) { incomplete = true; return; }
    seen.add(task.id);
    if (task.done || hidden.has(task.id) || Object.hasOwn(plan.handoffs ?? {}, task.id)) return;
    const postponed = deferred || !!(task.deferredUntil && task.deferredUntil > plan.date);
    if (task.children.length) {
      for (const child of task.children) visit(child, postponed);
      return;
    }
    const date = assigned.has(task.id) ? plan.date : task.dueDate ?? task.startDate;
    if (date) {
      const key = date < plan.date ? plan.date : date;
      const prior = reserved.get(key);
      const minutes = estimate(task);
      reserved.set(key, prior === null || minutes === null ? null : (prior ?? 0) + minutes);
      return;
    }
    if (task.external) return;
    let hold: WeekHold | undefined;
    if (postponed) hold = "deferred";
    else if (task.repeat) hold = "recurring";
    else if (!actionable.has(task.id)) hold = "blocked";
    candidates.set(task.id, { task, hold });
  }
  for (const area of plan.outline.children) if (area.children.length) visit(area, false);
  for (const id of assigned) if (!seen.has(id)) incomplete = true;
  return { candidates, reserved, incomplete };
}

export function weekPlan(view: Pick<DeskView, "generatedAt" | "myDay" | "calendarDays" | "calendarAvailability">, desk: DeskOptions): Plan {
  const plan = view.myDay;
  if (!plan || !view.calendarDays) throw new Error("Missing Week inputs");
  const { candidates, reserved, incomplete } = inventory(plan);
  const priority = plan.priority;
  const usable = priority?.coverage === "complete" && priority.date === plan.date && priority.revision === plan.revision;
  const window = desk.weekPreview;
  const days = view.calendarDays.map((row): Day => {
    const gaps: WeekGap[] = [];
    const off = dayOff(desk, row.date);
    if (off === null) gaps.push("workday");
    if (row.coverage !== "complete" || !view.calendarAvailability) gaps.push("coverage");
    if (incomplete || plan.date !== localDay(view.generatedAt)) gaps.push("plan");
    const start = window && boundary(row.date, window.start);
    const end = window && boundary(row.date, window.end);
    let remaining: number | null = null;
    if (start == null || end == null || end <= start) gaps.push("window");
    else if (view.calendarAvailability && !off) {
      const from = Math.max(weekMinute(view.generatedAt), start);
      remaining = from >= end ? 0 : freeMinutes(view.calendarAvailability, from, end);
      if (remaining === null) gaps.push("commitment");
    }
    const minutes = reserved.get(row.date);
    if (minutes === null) gaps.push("duration");
    const remainingMinutes = gaps.length || remaining === null ? null : Math.max(0, remaining - (minutes ?? 0));
    return { ...row, dayOff: off, remainingMinutes: off ? 0 : remainingMinutes, gaps };
  });
  const gaps = new Set(days.flatMap(day => day.gaps));
  if (!usable) gaps.add("priority");
  const suggestions: Plan["suggestions"] = [];
  const held: Plan["held"] = [];
  const occupied = new Set<string>();
  const ranks = new Map(priority?.items.map(({ id, reason }) => [id, reason]));
  for (const id of new Set([...ranks.keys(), ...candidates.keys()])) {
    const candidate = candidates.get(id);
    if (!candidate) continue;
    const minutes = estimate(candidate.task);
    const rank = ranks.get(id);
    let reason = candidate.hold;
    if (!reason && (!rank || !usable)) {
      gaps.add("priority");
      reason = "unranked";
    }
    if (!reason && !minutes) {
      gaps.add("duration");
      reason = "duration";
    }
    if (!reason && minutes && rank) {
      const fit = days.find(day => day.dayOff === false && day.remainingMinutes !== null && day.remainingMinutes >= minutes && !occupied.has(day.date));
      if (fit) {
        suggestions.push({ id, date: fit.date, minutes, reasons: [rank, "fits"] });
        occupied.add(fit.date);
        continue;
      }
      reason = days.some(day => day.remainingMinutes === null) ? "unknown" : "capacity";
    }
    held.push({ id, reason: reason ?? "unknown" });
  }
  return { days, suggestions, held, complete: gaps.size === 0, gaps: [...gaps] };
}
