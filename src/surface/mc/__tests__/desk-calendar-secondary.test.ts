import { expect, it } from "bun:test";
import { DEFAULT_CONFIG } from "../config";
import { initDatabase } from "../db/init";
import { currentGap } from "../desk/calendar-availability";
import { changeCalendar, discoverCalendars } from "../desk/calendars";
import { parseSourceOutput } from "../desk/sources/command";
import { startOfDay } from "../desk/time";
import type { DeskView } from "../desk/types";
import { startServer } from "../server";
import { mailDesk } from "./desk-mail-fixtures";

const local = (date: string) => new Date(`2026-10-${date}`).toISOString();
const meeting = (calendar: string, start = "25T23:30", end = "25T23:45") => ({
  id: "repeat", calendar, calendarId: calendar, title: calendar, start: local(start), end: local(end),
  availability: { status: "busy", provenance: "fixture" },
});

it("keeps coincident events on separate name-only calendars", () => {
  const named = (name: string) => ({ ...meeting(name), calendarId: undefined });
  const events = [named("one"), named("two"), named("one")];
  const parsed = parseSourceOutput(JSON.stringify({ events }));
  expect(parsed.events.map(row => row.calendar)).toEqual(["one", "two"]);
  const ids = parsed.events.map(row => row.id);
  expect(new Set(ids).size).toBe(2);
  const reversed = parseSourceOutput(JSON.stringify({ events: [named("two"), named("one")] }));
  expect(reversed.events.map(row => row.id)).toEqual(ids.reverse());
});

it("ends the local day at midnight on both clock changes", () => {
  const zone = process.env.TZ;
  process.env.TZ = "Europe/Zurich";
  try {
    for (const day of ["2026-03-29", "2026-10-25"]) {
      const now = Date.parse(day + "T12:00");
      expect(startOfDay(now, 1)).toBe(Date.parse(day + "T24:00"));
    }
  } finally {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  }
});

it("serves each visible calendar occurrence once across local midnight and reports uncertain coverage", async () => {
  const db = initDatabase(":memory:");
  const hidden = { source: "first", name: "hidden", calendarId: "hidden" };
  discoverCalendars(db, [{ sourceId: hidden.source, calendar: hidden.name, calendarId: hidden.calendarId }]);
  expect(changeCalendar(db, { ...hidden, enabled: false })).toBe(true);
  const first = meeting("primary");
  const second = meeting("secondary");
  const moved = { ...meeting("secondary", "26T00:10", "26T00:25"), title: "Moved exception" };
  const deliver = (events: (typeof first)[], status = "complete") => ["printf", "%s", JSON.stringify({
    capabilities: ["calendar"], events,
    calendarCoverage: {
      from: local("25T00:00"), to: local("30T00:00"), status, provenance: "fixture",
      calendars: [...new Set(events.map(e => e.calendarId))].map(id => ({ id, name: id })),
    },
  })];
  const source = (id: string, command: string[]) => ({ id, command, everySeconds: 60, timeoutSeconds: 2 });
  const one = source("first", deliver([first, second, second, moved, meeting("hidden")]));
  const two = source("second", deliver([first]));
  let now = Date.parse(local("25T10:00"));
  const server = startServer({ ...DEFAULT_CONFIG, hostname: "127.0.0.1", port: 0 }, db, {
    desk: { ...mailDesk(undefined), sources: [one, two] }, deskNow: () => now,
  });
  const read = async (): Promise<DeskView> => {
    const response = await fetch(`http://127.0.0.1:${server.port}/api/desk`);
    expect(response.status).toBe(200);
    return response.json();
  };
  try {
    const view = await read();
    expect(view.calendars?.filter(c => c.enabled).map(c => [c.source, c.calendarId])).toEqual([
      ["first", "primary"], ["second", "primary"], ["first", "secondary"],
    ]);
    expect(view.today.map(e => [e.source, e.calendarId])).toEqual([
      ["first", "primary"], ["first", "secondary"], ["second", "primary"],
    ]);
    expect(view.ahead.map(e => e.title)).toEqual(["Moved exception"]);
    const keys = [...view.today, ...view.ahead].map(e => e.key);
    expect(new Set(keys).size).toBe(4);
    expect(view.calendarAvailability?.events.map(e => e.key).sort()).toEqual(keys.sort());
    expect(view.calendarAvailability?.sources[0]).toMatchObject({ kind: "calendar", calendars: ["primary", "secondary"] });
    if (!view.calendarAvailability) throw new Error("missing calendar availability");
    expect(currentGap(view.calendarAvailability, Date.parse(local("29T10:00")))).toMatchObject({ kind: "open", through: Date.parse(local("30T00:00")) });
    expect(currentGap(view.calendarAvailability, Date.parse(local("30T00:00"))).kind).toBe("unknown");
    for (const [command, code] of [[deliver([], "partial"), "calendar.reading-incomplete"], [["false"], "calendar.read-failed"]] as const) {
      two.command = [...command];
      now += 60_000;
      const until = Date.now() + 3000;
      let model = (await read()).calendarAvailability;
      while (Date.now() < until && !model?.sources.some(s => s.kind === "unknown" && s.reasonPhrase.code === code)) {
        await Bun.sleep(20);
        model = (await read()).calendarAvailability;
      }
      if (!model) throw new Error("missing calendar availability");
      expect(model.sources[1]).toMatchObject({ kind: "unknown", reasonPhrase: { code } });
      expect(currentGap(model, now).kind).toBe("unknown");
    }
  } finally {
    server.stop(true);
    db.close();
  }
}, 10000);
