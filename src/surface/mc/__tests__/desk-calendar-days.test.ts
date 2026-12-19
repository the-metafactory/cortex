import { calendarDays } from "../desk/calendar-days";
import { expect, test } from "bun:test";
import { initDatabase } from "../db/init";
import { changeCalendar, discoverCalendars } from "../desk/calendars";
import { startOfDay } from "../desk/time";
import { serveSnapshot } from "./desk-snapshot-fixture";
import { mailDesk } from "./desk-mail-fixtures";

const source = (id: string, body: object) => ({
  id, command: ["printf", "%s", JSON.stringify(body)], everySeconds: 600, timeoutSeconds: 3,
});

test("GET Desk distinguishes disabled calendars, partial windows and an unknown command", async () => {
  const now = Date.parse("2026-10-25T10:00");
  const iso = (offset: number) => new Date(startOfDay(now, offset)).toISOString();
  const provider = (id: string, to: string) => source(id, {
    capabilities: ["calendar"], events: [],
    calendarCoverage: {
      from: iso(0), to, status: "complete", provenance: "fixture",
      calendars: [{ id, name: id }],
    },
  });
  const db = initDatabase(":memory:");
  const off = { source: "off", calendarId: "off", name: "off" };
  discoverCalendars(db, [{ sourceId: off.source, calendarId: off.calendarId, calendar: off.name }]);
  changeCalendar(db, { ...off, enabled: false });
  const sources = [
    provider("primary", iso(7)), provider("secondary", new Date(startOfDay(now, 2) - 1).toISOString()),
    source("unknown", { items: [] }), provider("off", iso(1)), source("tasks", { capabilities: ["attention"], items: [] }),
  ];
  const { server, read } = serveSnapshot(db, { ...mailDesk(undefined), sources }, () => now);
  try {
    const { calendarDays } = await read();
    expect(calendarDays).toHaveLength(7);
    const gap = { source: "unknown", reason: "calendar.capability-unknown" } as const;
    expect(calendarDays?.[0]).toEqual({
      date: "2026-10-25", coverage: "partial", missingSources: [gap], disabled: [{ source: "off", calendarId: "off" }],
    });
    expect(calendarDays?.[1]?.missingSources).toEqual([{ source: "secondary", reason: "calendar.interval-uncovered" }, gap]);
    expect(calendarDays?.[6]?.date).toBe("2026-10-31");
  } finally {
    server.stop(true);
    db.close();
  }
});

function snapshot(now: number) {
  const reader = { id: "first", kind: "calendar" as const, from: startOfDay(now), to: startOfDay(now, 1), readAt: now, calendars: ["main"], provenance: "fixture" };
  return { generatedAt: now, today: [], ahead: [], calendarAvailability: { sources: [reader], events: [] } };
}

test("coverage follows each local midnight across 23 and 25 hour days", () => {
  const zone = process.env.TZ;
  process.env.TZ = "Europe/Zurich";
  try {
    for (const [date, hours] of [["2026-03-29", 23], ["2026-10-25", 25]] as const) {
      const view = snapshot(Date.parse(date + "T08:00"));
      const reader = view.calendarAvailability.sources[0];
      if (!reader) throw new Error("Missing calendar fixture");
      expect(reader.to - reader.from).toBe(hours * 3600000);
      expect(calendarDays(view)[0]).toMatchObject({ date, coverage: "complete", missingSources: [] });
      expect(calendarDays(view)[1]?.coverage).toBe("unknown");
      reader.from++;
      expect(calendarDays(view)[0]?.coverage).toBe("partial");
    }
  } finally {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  }
});

test("an orphan meeting disqualifies only the dates it overlaps", () => {
  const view = snapshot(Date.parse("2026-06-15T11:00"));
  const reader = view.calendarAvailability.sources[0];
  if (!reader) throw new Error("Missing calendar fixture");
  reader.to = startOfDay(view.generatedAt, 7);
  const meeting = { key: "orphan", kind: "meeting" as const, source: "second", at: startOfDay(view.generatedAt, 1) - 1, end: startOfDay(view.generatedAt, 2), title: "Event", area: null };
  const days = calendarDays({ ...view, today: [meeting], ahead: [meeting] });
  for (const row of days.slice(0, 2)) {
    expect(row.coverage).toBe("partial");
    expect(row.missingSources).toEqual([{ source: "second", reason: "calendar.event-unverified" }]);
  }
  expect(days[2]?.coverage).toBe("complete");
});

test("stale and missing inputs cannot establish calendar coverage", () => {
  const view = snapshot(Date.parse("2026-06-15T11:00"));
  const stale = { id: "second", kind: "unknown", reasonPhrase: { code: "calendar.stale", params: { source: "second" } } } as const;
  expect(calendarDays({ ...view, calendarAvailability: { sources: [stale], events: [] } })[0]).toMatchObject({
    coverage: "unknown", missingSources: [{ source: "second", reason: "calendar.stale" }],
  });
  expect(calendarDays({ ...view, calendarAvailability: undefined }).every(row => row.coverage === "unknown")).toBe(true);
  const calendars = [{ source: "second", name: "external", enabled: true, color: "#336699" }];
  expect(calendarDays({ ...view, calendars })[0]).toMatchObject({
    coverage: "partial", missingSources: [{ source: "second", reason: "calendar.source-unavailable" }],
  });
});

test("a disabled calendar does not identify every calendar from an unknown command", () => {
  const view = snapshot(Date.parse("2026-06-15T11:00"));
  const unknown = { id: "other", kind: "unknown", reasonPhrase: { code: "calendar.capability-unknown", params: { source: "other" } } } as const;
  const days = calendarDays({
    ...view, calendars: [{ source: "other", name: "old", enabled: false, color: "#336699" }],
    calendarAvailability: { ...view.calendarAvailability, sources: [...view.calendarAvailability.sources, unknown] },
  });
  expect(days[0]).toMatchObject({
    coverage: "partial", missingSources: [{ source: "other", reason: "calendar.capability-unknown" }],
    disabled: [{ source: "other", calendarId: "old" }],
  });
});
