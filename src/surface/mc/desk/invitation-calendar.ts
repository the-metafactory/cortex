import { calendarAvailability, type CalendarAvailability } from "./calendar-availability";
import type { DeskCalendar } from "./calendars";
import { invitationSpan, type Slot } from "./mail-invitation";
import type { DeskSourceConfig, MailInvitation, SourceCache, SourceReading } from "./sources/command";
import { DAY_MS } from "./time";

const CARD_WAIT_MS = 250;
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

async function forSpan(span: Slot, ctx: Context): Promise<CalendarAvailability> {
  const { routine, cache, now, calendars } = ctx;
  if (span.end <= now || span.end - span.at > MAX_SPAN) return routine;
  const targets = routine.sources.flatMap(state => {
    const eligible = reader(state, ctx);
    if (!eligible || (eligible.last.from <= span.at && eligible.last.to >= span.end)) return [];
    const result = cache.readCalendarWindow(eligible.source, span.at, span.end, now);
    return result ? [{ ...eligible, result }] : [];
  });
  if (!targets.length) return routine;
  const completed: SourceReading[] = [];
  const pending = targets.map(async ({ previous, result }) => {
    const reading = await result;
    if (reading && sameCalendars(previous, reading)) completed.push(reading);
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([Promise.all(pending), new Promise<void>(resolve => { timer = setTimeout(resolve, CARD_WAIT_MS); })]);
  clearTimeout(timer);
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
    const uncertain = targeted.events.some(e => e.source === state.id && e.at < span.end && e.availability.status !== "free" && (e.end === undefined || e.end <= e.at));
    return uncertain ? { id: state.id, kind: "unknown", reasonPhrase: { code: "calendar.event-unverified" } } : target;
  });
  const conflicts = new Map<string, CalendarAvailability["events"][number]>();
  for (const event of [...routine.events, ...current.events, ...targeted.events]) {
    if (event.availability.status === "free" || event.at >= span.end || (event.end !== undefined && event.end <= span.at)) continue;
    const key = JSON.stringify([event.key, event.at, event.end]);
    if (!conflicts.has(key) || event.availability.status === "busy") conflicts.set(key, event);
  }
  return { sources: states, events: [...conflicts.values()] };
}

export async function invitationCalendars(invited: { id: string; invitation?: MailInvitation }[], ctx: Context) {
  const windows = new Map<string, Promise<CalendarAvailability>>();
  const entries = invited.map(async ({ id, invitation }) => {
    if (!invitation) return [id, ctx.routine] as const;
    const span = invitationSpan(invitation);
    const key = JSON.stringify(span);
    const result = windows.get(key) ?? forSpan(span, ctx);
    windows.set(key, result);
    return [id, await result] as const;
  });
  return new Map(await Promise.all(entries));
}
