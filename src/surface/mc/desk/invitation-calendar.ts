import { calendarAvailability, type CalendarAvailability } from "./calendar-availability";
import type { DeskCalendar } from "./calendars";
import { invitationSpan, type Slot } from "./mail-invitation";
import type { DeskSourceConfig, MailInvitation, SourceCache, SourceReading } from "./sources/command";
import { DAY_MS } from "./time";

const firstDeferred = new WeakMap<SourceCache, string>();
const MAX_SPAN = 7 * DAY_MS;
type State = CalendarAvailability["sources"][number];

interface Context {
  routine: CalendarAvailability;
  cache: SourceCache;
  sources: DeskSourceConfig[];
  readings: SourceReading[];
  calendars: DeskCalendar[];
  now: number;
}

function sameCalendars(routine: SourceReading, target: SourceReading): boolean {
  const expected = routine.calendarCoverage?.calendars;
  const reported = target.calendarCoverage?.calendars;
  if (!expected?.length || expected.length !== reported?.length) return false;
  const names = new Map(reported.map(c => [c.id, c.name]));
  return names.size === expected.length && new Set(expected.map(c => c.id)).size === expected.length && expected.every(c => names.get(c.id) === c.name);
}

function reader(state: State, ctx: Context) {
  const source = ctx.sources.find(s => s.id === state.id);
  const previous = ctx.readings.find(r => r.id === state.id);
  if (!source || !previous || previous.readAt > ctx.now) return;
  const last = state.kind === "unknown" && state.reasonPhrase.code === "calendar.stale"
    ? calendarAvailability({ sources: [source], readings: [previous], calendars: ctx.calendars, now: previous.readAt }).sources[0]
    : state;
  if (last?.kind === "calendar" && last.calendars.length) return { source, previous, last };
}

async function collectReadings(targets: { previous: SourceReading; result: Promise<SourceReading | undefined> }[]) {
  const readings = await Promise.all(targets.map(async ({ previous, result }) => {
    const reading = await result;
    return reading && sameCalendars(previous, reading) ? reading : undefined;
  }));
  return readings.filter(reading => reading !== undefined);
}

function mergeEvents(events: CalendarAvailability["events"], span: Slot) {
  const conflicts = new Map<string, CalendarAvailability["events"][number]>();
  for (const event of events) {
    if (event.availability.status === "free" || event.at >= span.end || (event.end !== undefined && event.end > event.at && event.end <= span.at)) continue;
    const key = JSON.stringify([event.key, event.at, event.end]);
    if (!conflicts.has(key) || event.availability.status === "busy") conflicts.set(key, event);
  }
  return [...conflicts.values()];
}

async function forSpan(span: Slot, ctx: Context, defer: () => void): Promise<CalendarAvailability> {
  const { routine, cache, now, calendars } = ctx;
  if (span.end <= now || span.end - span.at > MAX_SPAN) return routine;
  const targets = routine.sources.flatMap(state => {
    const eligible = reader(state, ctx);
    if (!eligible || (eligible.last.from <= span.at && eligible.last.to >= span.end)) return [];
    const result = cache.readCalendarWindow(eligible.source, span.at, span.end, now);
    if (!result) defer();
    return result ? [{ ...eligible, result }] : [];
  });
  if (!targets.length) return routine;
  const completed = await collectReadings(targets);
  const sources = targets.map(t => t.source);
  const latest = cache.cached().filter(r => sources.some(s => s.id === r.id));
  const current = calendarAvailability({ sources, readings: latest, calendars, now });
  const verified = completed.filter(reading => {
    const last = latest.find(r => r.id === reading.id);
    const state = current.sources.find(s => s.id === reading.id);
    return last && sameCalendars(last, reading) && (state?.kind === "calendar" || (state?.kind === "unknown" && state.reasonPhrase.code === "calendar.stale"));
  });
  const targeted = calendarAvailability({ sources, readings: verified, calendars, now });
  const states = routine.sources.map((state): State => {
    const target = targeted.sources.find(s => s.id === state.id);
    if (!target) return state;
    if (target.kind === "unknown") return target;
    if (target.kind !== "calendar" || target.from > span.at || target.to < span.end) return state;
    return target;
  });
  return { sources: states, events: mergeEvents([...routine.events, ...current.events, ...targeted.events], span) };
}

export async function invitationCalendars(invited: { id: string; invitation?: MailInvitation }[], ctx: Context) {
  const bySpan = new Map<string, { span: Slot; ids: string[] }>();
  for (const { id, invitation } of invited) {
    if (!invitation) continue;
    const span = invitationSpan(invitation);
    const key = JSON.stringify(span);
    const group = bySpan.get(key);
    if (group) group.ids.push(id);
    else bySpan.set(key, { span, ids: [id] });
  }
  const windows = [...bySpan];
  const cursor = firstDeferred.get(ctx.cache);
  const start = Math.max(0, windows.findIndex(([key]) => key === cursor));
  firstDeferred.delete(ctx.cache);
  const cards = new Map<string, CalendarAvailability>();
  await Promise.all([...windows.slice(start), ...windows.slice(0, start)].map(async ([key, { span, ids }]) => {
    const availability = await forSpan(span, ctx, () => {
      if (!firstDeferred.has(ctx.cache)) firstDeferred.set(ctx.cache, key);
    });
    for (const id of ids) cards.set(id, availability);
  }));
  return cards;
}
