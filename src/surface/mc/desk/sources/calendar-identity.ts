import { createHash } from "node:crypto";
import type { SourceEvent } from "./command";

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
