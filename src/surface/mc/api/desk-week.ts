import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { DeskView, WeekPreview } from "../../../desk-api";
import { loadMeta } from "../desk/balance-sync";
import { listCalendars } from "../desk/calendars";
import type { DeskRuntime } from "../desk/compose";
import { clock, localDay } from "../desk/time";
import { weekMinute, weekPlan } from "../desk/week-plan";
import { fail, reply } from "./conversations";

type WeekInput = Parameters<typeof weekPlan>[0];
interface Snapshot {
  revision: string;
  timeZone: string;
  input: WeekInput;
  calendars: string;
  expires: number;
  timer: ReturnType<typeof setTimeout>;
}

const snapshots = new WeakMap<DeskRuntime, Snapshot>();

export function rememberWeek(runtime: DeskRuntime, view: DeskView) {
  const { myDay, calendarDays, calendarAvailability, generatedAt, timeZone } = view;
  const prior = snapshots.get(runtime);
  if (prior && prior.input.generatedAt > generatedAt) return;
  if (prior) clearTimeout(prior.timer);
  snapshots.delete(runtime);
  if (!myDay || calendarDays?.length !== 7 || myDay.date !== calendarDays[0]?.date) return;
  const calendars = JSON.stringify(view.calendars ?? []);
  const ttl = new Map(runtime.options?.sources.map(row => [row.id, row.everySeconds * 1000]));
  let expires = generatedAt + 60000;
  for (const source of calendarAvailability?.sources ?? []) {
    if (source.kind === "calendar") expires = Math.min(expires, source.readAt + (ttl.get(source.id) ?? 0));
  }
  const window = runtime.options?.weekPreview;
  const hour = clock(generatedAt);
  const elapsed = window && calendarDays[0].coverage === "complete"
    ? hour < window.start ? "before" : hour >= window.end ? "after" : weekMinute(generatedAt)
    : null;
  const revision = createHash("sha256").update(JSON.stringify([
    timeZone, elapsed, myDay.date, myDay.revision, myDay.work, myDay.priority,
    myDay.observation && myDay.outline, myDay.handoffs, myDay.studioStatus, myDay.studioProjects, myDay.studioTasks, calendars,
    calendarDays, calendarAvailability?.events,
    [...view.today, ...view.ahead].filter(event => ["meeting", "all-day", "reminder"].includes(event.kind)),
    runtime.options?.weekPreview, runtime.options?.myDay?.dayOff,
  ])).digest("hex");
  const timer = setTimeout(() => snapshots.delete(runtime), 60000);
  timer.unref();
  snapshots.set(runtime, { revision, timeZone, input: { myDay, calendarDays, calendarAvailability, generatedAt }, calendars, expires, timer });
  view.weekRevision = revision;
}

export function handleWeekPreview(req: Request, db: Database, runtime?: DeskRuntime) {
  const query = new URL(req.url).searchParams;
  const revision = query.get("revision");
  if (query.size !== 1 || !revision || !/^[0-9a-f]{64}$/.test(revision)) return fail(400, "Provide the Week revision.");
  const desk = runtime?.options;
  if (!runtime || !desk?.enabled) return fail(403, "Desk is unavailable.");
  const snapshot = snapshots.get(runtime);
  const now = runtime.now?.() ?? Date.now();
  const day = snapshot?.input.myDay;
  const last = snapshot?.input.calendarDays?.[6];
  if (!day || !last || revision !== snapshot.revision || now < snapshot.input.generatedAt ||
    now >= snapshot.expires || localDay(now) !== day.date || loadMeta(db).revision !== day.revision ||
    JSON.stringify(listCalendars(db)) !== snapshot.calendars) return fail(409, "Refresh Week to see current suggestions.");
  const preview: WeekPreview = {
    revision, timeZone: snapshot.timeZone, outlineRevision: day.revision,
    startDate: day.date, endDate: last.date,
    ...weekPlan(snapshot.input, desk),
  };
  return reply(200, preview);
}
