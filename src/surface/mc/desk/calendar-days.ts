import type { CalendarDayCoverage, CalendarGapReason, DeskView } from "../../../desk-api";
import { AHEAD_DAYS } from "./mail-triage";
import { localDay, startOfDay } from "./time";

type Input = Pick<DeskView, "generatedAt" | "today" | "ahead" | "calendarAvailability" | "calendars">;

export function calendarDays(view: Input): CalendarDayCoverage[] {
  const sources = view.calendarAvailability?.sources ?? [];
  const intervals = view.calendarAvailability?.events ?? [];
  const readers = new Map(sources.map(row => [row.id, row]));
  const enabled = new Set<string>();
  const excluded = new Set<string>();
  const disabled: CalendarDayCoverage["disabled"] = [];
  const gaps = new Map<string, CalendarGapReason["code"]>();
  for (const row of view.calendars ?? []) {
    const calendarId = row.calendarId ?? row.name;
    if (!row.enabled) {
      disabled.push({ source: row.source, calendarId });
      excluded.add(row.source);
      continue;
    }
    enabled.add(row.source);
    const reader = readers.get(row.source);
    if (!reader || reader.kind === "attention") gaps.set(row.source, "calendar.source-unavailable");
    else if (reader.kind === "calendar" && !reader.calendars.includes(calendarId)) gaps.set(row.source, "calendar.coverage-missing");
  }
  const active = sources.filter(row => !excluded.has(row.id) || enabled.has(row.id) || (row.kind === "calendar" && row.calendars.length > 0));
  const reported = new Map(intervals.map(event => [event.key, event]));
  const unverified = [...view.today, ...view.ahead].filter(event => {
    if (event.kind !== "meeting" && event.kind !== "all-day") return false;
    const match = reported.get(event.key);
    return !match || match.source !== event.source || match.at !== event.at || match.end !== event.end || match.calendarId !== event.calendarId;
  });
  const unqualified = intervals.filter(event => {
    const reader = readers.get(event.source);
    return reader?.kind !== "calendar" || !reader.calendars.includes(event.calendarId);
  });
  const uncertain = [...unverified, ...unqualified];
  return Array.from({ length: AHEAD_DAYS }, (_, index): CalendarDayCoverage => {
    const start = startOfDay(view.generatedAt, index);
    const end = startOfDay(view.generatedAt, index + 1);
    const missing = new Map(gaps);
    let covered = false;
    for (const reader of active) {
      if (reader.kind === "attention") continue;
      if (reader.kind === "unknown") {
        missing.set(reader.id, reader.reasonPhrase.code);
        continue;
      }
      if (!reader.calendars.length) {
        missing.set(reader.id, "calendar.no-coverage");
        continue;
      }
      if (reader.from < end && reader.to > start) covered = true;
      if (reader.from > start || reader.to < end) missing.set(reader.id, "calendar.interval-uncovered");
    }
    for (const event of uncertain) {
      if (event.at >= end || (event.end ?? event.at + 1) <= start) continue;
      const id = event.source ?? "";
      if (!missing.has(id)) missing.set(id, "calendar.event-unverified");
    }
    return {
      date: localDay(start), coverage: !covered ? "unknown" : missing.size ? "partial" : "complete",
      missingSources: Array.from(missing, ([source, reason]) => ({ source, reason })), disabled,
    };
  });
}
