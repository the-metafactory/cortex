import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { DeskEvent, DeskView, PreparedUpdate } from "../../../desk-api";
import { DAY_MS, localDay, startOfDay } from "./time";
import type { DeskOptions } from "./compose";

type Schedule = NonNullable<DeskOptions["preparation"]>;
type Transition = PreparedUpdate["transition"];
interface Stamp { id: string; at: number }
interface Snapshot {
  events: Stamp[];
  held: string[];
  partial: boolean;
  through: number;
}

interface Row {
  transition: Transition;
  at: number;
  snapshot: string;
}

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const heldId = (item: DeskView["items"][number]) => hash([item.source, item.area, item.key, item.sourceRevision]);
const eventId = (event: DeskEvent) => hash([event.source, event.calendarId, event.area, event.key]);
const events = (view: DeskView) => view.today.filter(event => event.kind === "meeting" || event.kind === "reminder");
const retention = 7 * DAY_MS;

function missingSources(view: DeskView, through: number) {
  const failed = view.sources.filter(source => !source.ok).map(source => source.id);
  const unknown = view.calendarAvailability?.sources.filter(source => source.kind === "unknown" ||
    (source.kind === "calendar" && (source.from > view.generatedAt || source.to < through))).map(source => source.id) ?? [];
  return [...new Set([...failed, ...unknown])];
}

export function prunePrepared(db: Database, now: number) {
  db.run("DELETE FROM desk_prepared WHERE at <= ?", [now - retention]);
}

function scheduled(view: DeskView, schedule: Schedule, interval: number) {
  const now = new Date(view.generatedAt);
  const seconds = now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();
  const transitions: { key: string; transition: Transition; elapsed: number; through?: number }[] = [];
  const add = (transition: Transition, time: string) => {
    const elapsed = seconds - Number(time.slice(0, 2)) * 3600 - Number(time.slice(3)) * 60;
    if (elapsed >= 0 && elapsed < interval) transitions.push({ key: transition + time, transition, elapsed });
  };
  if (schedule.overnight) add("overnight", schedule.overnight);
  add("pre-wake", schedule.preWake);
  for (const phase of schedule.phases) add("phase", phase);
  if (schedule.appointmentMinutes !== undefined) {
    for (const event of [...view.today, ...view.ahead]) {
      if (event.kind !== "meeting" || event.at <= view.generatedAt) continue;
      const elapsed = (view.generatedAt - event.at) / 1000 + schedule.appointmentMinutes * 60;
      if (elapsed >= 0 && elapsed < interval) transitions.push({ key: hash([eventId(event), event.at]), transition: "appointment", elapsed, through: event.end ?? event.at + 1 });
    }
  }
  return transitions.sort((a, b) => b.elapsed - a.elapsed);
}

export function prepareTransition(db: Database, view: DeskView, schedule: Schedule, interval: number) {
  const due = scheduled(view, schedule, interval);
  const day = localDay(view.generatedAt);
  const plan = view.myDay;
  if (plan?.date === day && plan.phase === "started" && plan.priority?.coverage === "complete") {
    db.query("INSERT OR IGNORE INTO desk_prepared(day, slot, transition, at, snapshot) VALUES (?, 'started-plan', 'started-plan', ?, ?)")
      .run(day, view.generatedAt, JSON.stringify({ tasks: plan.work.confirmedIds }));
  }
  if (!due.length) return;
  const through = Math.max(startOfDay(view.generatedAt, 1), ...due.map(row => row.through ?? 0));
  const snapshot: Snapshot = {
    through,
    held: view.items.filter(item => item.interrupt?.delivery === "held").map(heldId),
    events: events(view).map(event => ({ id: eventId(event), at: event.at })),
    partial: missingSources(view, through).length > 0,
  };
  const insert = db.prepare("INSERT OR IGNORE INTO desk_prepared(day, slot, transition, at, snapshot) VALUES (?, ?, ?, ?, ?)");
  for (const row of due) insert.run(day, row.transition === "pre-wake" ? row.transition : row.key, row.transition, view.generatedAt, JSON.stringify(snapshot));
}

function morning(db: Database, day: string, now: number, slot: "pre-wake" | "started-plan") {
  return db.query<Row, [string, string, number, number]>("SELECT * FROM desk_prepared WHERE day=? AND slot=? AND at>? AND at<=?").get(day, slot, now - retention, now);
}

export function morningTaskIds(db: Database, day: string, now: number): string[] | undefined {
  const row = morning(db, day, now, "started-plan");
  return row ? (JSON.parse(row.snapshot) as { tasks: string[] }).tasks : undefined;
}

export function preparedUpdate(db: Database, view: DeskView): PreparedUpdate | undefined {
  const day = localDay(view.generatedAt);
  const row = db.query<Row, [string, number, number]>("SELECT * FROM desk_prepared WHERE day=? AND slot!='started-plan' AND at>? AND at<=? ORDER BY at DESC, rowid DESC LIMIT 1").get(day, view.generatedAt - retention, view.generatedAt);
  if (!row) return;
  const snapshot = JSON.parse(row.snapshot) as Snapshot;
  const baseline = morning(db, day, view.generatedAt, "pre-wake");
  const initial = baseline && JSON.parse(baseline.snapshot) as Snapshot;
  const before = new Map(initial?.events.map(event => [event.id, event.at]));
  const visible = new Map(events(view).map(event => [eventId(event), event]));
  const gaps = missingSources(view, snapshot.through);
  const changes: PreparedUpdate["changes"] = [];
  if (baseline && !initial?.partial && !snapshot.partial && !gaps.length) {
    for (const { id, at } of snapshot.events) {
      const current = visible.get(id);
      const previousAt = before.get(id);
      if (current?.at !== at || previousAt === at) continue;
      changes.push({ kind: "fact", key: current.key, title: current.title, at, ...(previousAt === undefined ? {} : { previousAt }) });
    }
  }
  const heldKeys = new Set(snapshot.held);
  const focused = new Set(view.attention?.held.map(item => item.key));
  const held: PreparedUpdate["held"] = [];
  for (const item of view.items) {
    if (item.lane === "development" || item.interrupt?.delivery !== "held" || !heldKeys.has(heldId(item))) continue;
    if (gaps.includes(item.source) || item.freshness && item.freshness !== "fresh") continue;
    const reason = item.interrupt.held ? "meeting" : focused.has(item.key) ? "focus" : undefined;
    if (reason) held.push({ key: item.key, title: item.title, reason });
  }
  return {
    transition: row.transition, preparedAt: row.at, processing: "snapshot", changes, held, gaps,
    ...(baseline && !initial?.partial && !snapshot.partial ? { morningAt: baseline.at } : {}),
  };
}
