import { currentOccurrence, isCalendarRepeat, rankAll, recurrenceFinished, type AppState, type OutlineNode } from "../../../balance";
import type { DayOffOptions } from "../../../common/types/config";
import type { DayOffEntry, DayOffOrder, DeskItem, MyDayView } from "../../../desk-api";
import { rangerItemKey, type RangerState } from "./sources/ranger";

type Task = Extract<DayOffEntry, { kind: "task" }>;
type Card = Extract<DayOffEntry, { kind: "item" }>;

function stalePrompts(ranger: RangerState | null): Set<string> {
  const stale = new Set<string>();
  if (!ranger || ranger.refreshError) return stale;
  const seen = new Set<string>();
  for (const map of ranger.maps) {
    for (const nodes of [map.decisions, map.grillings]) {
      for (const node of nodes ?? []) {
        const key = rangerItemKey(`${map.repo}#${node.id}`);
        const version = node.approvalVersion;
        if (seen.has(key)) stale.delete(key);
        else if (typeof version === "string" && /^[a-f0-9]{64}$/.test(version) && node.staleForVersion === version) stale.add(key);
        seen.add(key);
      }
    }
  }
  return stale;
}

function cardReason(item: DeskItem, stale: Set<string>): Card["reason"] {
  if (item.urgency === "now") return "urgent";
  if (item.interrupt?.reason) return "unclassified";
  if ((item.kind === "decision" || item.kind === "grilling") && item.rangerMap && stale.has(item.key)) return "stale";
  return "unclassified";
}

function personalToday(task: OutlineNode, date: string): boolean {
  if (task.dueDate === date) return true;
  const repeat = task.repeat;
  if (!repeat || recurrenceFinished(repeat, date)) return false;
  const scheduled = currentOccurrence(repeat);
  if (isCalendarRepeat(repeat) && scheduled) return scheduled === date;
  if (repeat.interval !== 1) return false;
  return repeat.unit === "day" || (repeat.unit === "week" && repeat.weekdays?.includes(new Date(date + "T00:00Z").getUTCDay()) === true);
}

function tasksForDay(options: DayOffOptions, day: MyDayView, balance: AppState | null): Task[] {
  const tasks = new Map<string, Task>();
  const byId = new Map(Object.entries(options.tasks ?? {}));
  const byArea = new Map(Object.entries(options.areas ?? {}).map(([id, value]) => ["area:" + id, value] as const));
  const pin = day.work.selection;
  function add(task: OutlineNode, areaId: string, inPlan: boolean) {
    const { id, title, dueDate } = task;
    const label = byId.get(id) ?? byArea.get(areaId);
    const due = dueDate !== undefined && dueDate <= day.date;
    let reason: Task["reason"] = label ?? "unclassified";
    if (pin.kind === "manual" && pin.id === id) reason = "pinned";
    else if (label === "deadline" && !due) reason = "unclassified";
    if (!inPlan && reason === "unclassified") return;
    if (!inPlan && reason === "routine" && !due) return;
    if (!inPlan && reason === "personal" && !personalToday(task, day.date)) return;
    tasks.set(id, { kind: "task", id, title, inPlan, reason });
  }
  for (const { task, areaId } of day.items) add(task, areaId, true);
  const candidates = balance ? rankAll({ ...balance, outline: day.outline, contexts: [] }, day.date) : [];
  for (const { task, areaId } of candidates) {
    if (!tasks.has(task.id)) add(task, areaId, false);
  }
  return [...tasks.values()];
}

export function dayOffOrder(options: DayOffOptions | undefined, now: number, day: MyDayView, items: DeskItem[], ranger: RangerState | null, balance: AppState | null): DayOffOrder | undefined {
  if (!options || day.phase === "closed") return;
  const override = options.overrides?.[day.date];
  if (override === "work" || (!override && options.workingDays.includes(new Date(now).getDay()))) return;
  const stale = stalePrompts(ranger);
  const groups: Record<DayOffEntry["reason"], DayOffEntry[]> = {
    pinned: [], urgent: [], deadline: [], personal: [], unclassified: [], routine: [], stale: [],
  };
  for (const item of items) {
    const reason = cardReason(item, stale);
    groups[reason].push({ kind: "item", key: item.key, reason });
  }
  for (const task of tasksForDay(options, day, balance)) groups[task.reason].push(task);
  return {
    date: day.date,
    primary: [...groups.pinned, ...groups.urgent, ...groups.deadline, ...groups.personal, ...groups.unclassified],
    setAside: [...groups.routine, ...groups.stale],
  };
}
