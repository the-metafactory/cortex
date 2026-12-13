import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import type { SourceEvent, SourceReading } from "./command";

const digest = (value: string): string => createHash("sha256").update(value).digest("base64url");
const namespace = "scoped.";
const calendarPrefix = (id: string): string => namespace + digest("id:" + id) + ".";

function compoundCalendar(id: string, at: number): string | undefined {
  const [calendar, item, start, extra] = id.split("|");
  return item && start?.includes("T") && extra === undefined && Date.parse(start) === at ? calendar : undefined;
}

export function scopedEventId(event: SourceEvent): string {
  const { id, calendarId, calendar } = event;
  if (calendarId && compoundCalendar(id, Date.parse(event.start)) === calendarId) return id;
  const prefix = calendarId ? calendarPrefix(calendarId) : namespace + digest("name:" + (calendar ?? "")) + ".";
  return prefix + digest(id);
}

export function eventCalendarCovered(id: string, at: number, calendars: string[]): boolean {
  const compound = compoundCalendar(id, at);
  if (compound) return calendars.includes(compound);
  return calendars.some(calendar => id.startsWith(calendarPrefix(calendar)));
}

export function alternateOccurrenceKey(key: string, at: number): string | undefined {
  if (!/:scoped\.[a-zA-Z0-9_-]{43}\.[a-zA-Z0-9_-]{43}(?:\|-?\d+)?$/.test(key)) return undefined;
  const suffix = `|${at}`;
  return key.endsWith(suffix) ? key.slice(0, -suffix.length) : key.includes("|") ? undefined : key + suffix;
}

export function occurrence(event: SourceEvent): SourceReading["events"][number] {
  return { ...event, id: `${event.id}|${Date.parse(event.start)}`, recurringId: event.id };
}

export function rememberSeries(db: Database, source: string, events: SourceReading["events"]): SourceReading["events"] {
  if (!events.length) return events;
  const known = new Set<string>();
  const candidates = new Map<string, string>();
  for (const event of events) {
    const id = event.recurringId ?? event.id;
    const fingerprint = digest(JSON.stringify([source, id]));
    if (event.recurringId) known.add(fingerprint);
    else candidates.set(event.id, fingerprint);
  }
  if (known.size) db.query("INSERT OR IGNORE INTO desk_calendar_series (digest) SELECT value FROM json_each(?)").run(JSON.stringify([...known]));
  if (!candidates.size) return events;
  const matches = db.query<{ digest: string }, [string]>("SELECT digest FROM desk_calendar_series WHERE digest IN (SELECT value FROM json_each(?))").all(JSON.stringify([...candidates.values()]));
  if (!matches.length) return events;
  const recurring = new Set(matches.map(row => row.digest));
  return events.map(event => recurring.has(candidates.get(event.id) ?? "") ? occurrence(event) : event);
}
