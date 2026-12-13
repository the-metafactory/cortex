import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Database } from "bun:sqlite";
import { composeDesk, type DeskOptions } from "../desk/compose";
import { NO_INTERRUPTIONS } from "../desk/interrupt";
import { SourceCache } from "../desk/sources/command";
import { initDatabase } from "../db/init";

const NOW = new Date("2026-11-02T08:00:00").getTime();
const at = (minutes: number): string => new Date(NOW + minutes * 60000).toISOString();
const options: DeskOptions = {
  enabled: true, displayName: "Sam", topN: 5, rangerUrl: "", areas: [], interruptions: { ...NO_INTERRUPTIONS, meetingMinutes: 10 },
  sources: ["work", "personal"].map(id => ({ id, command: [id], everySeconds: 30, timeoutSeconds: 1 })),
};
const event = (over: Record<string, unknown>) => ({ id: "a", title: "Meeting", start: at(60), end: at(90), calendar: "Home", calendarId: "cal", availability: { status: "busy", provenance: "test" }, ...over });

describe("Desk calendar occurrences", () => {
  let db: Database;
  beforeEach(() => { db = initDatabase(":memory:"); });
  afterEach(() => { db.close(); });

  const compose = (work: unknown[], personal: unknown[] = [], now = NOW, cache = new SourceCache(async ([id]) => JSON.stringify({ capabilities: ["calendar"], events: id === "work" ? work : personal }))) =>
    composeDesk(db, options, undefined, { now, sourceCache: cache });
  const shown = async (work: unknown[], personal: unknown[] = []) => {
    const desk = await compose(work, personal);
    return { today: desk.today.map(entry => entry.key), intervals: desk.calendarAvailability?.events.map(interval => interval.key) };
  };

  it("shows a repeated delivery of one occurrence once, in the entries and in availability", async () => {
    const result = await shown([event({}), event({})]);
    expect(result.today).toHaveLength(1);
    expect(result.intervals).toEqual(result.today);
    expect(result).toEqual(await shown([event({})]));
  });

  it("treats two spellings of one instant as the same occurrence", async () => {
    const spelled = new Date(NOW + 3600000).toISOString().replace(/\.\d+Z$/, "Z");
    expect((await shown([event({}), event({ start: spelled })])).today).toEqual((await shown([event({})])).today);
  });

  it("stays at one entry through repeated refreshes", async () => {
    const cache = new SourceCache(async ([id]) => JSON.stringify({ capabilities: ["calendar"], events: id === "work" ? [event({}), event({})] : [] }));
    for (const now of [NOW, NOW + 31000, NOW + 62000]) {
      expect((await compose([], [], now, cache)).today).toHaveLength(1);
      await cache.read(options.sources, now);
    }
  });

  it("keeps two distinct coincident events with one title in one calendar", async () => {
    expect(new Set((await shown([event({ id: "a" }), event({ id: "b" })])).today).size).toBe(2);
  });

  it("keeps two occurrences of one recurring id", async () => {
    const desk = await compose([event({}), event({ start: at(120), end: at(150) })]);
    expect(desk.today.map(entry => entry.at)).toEqual([Date.parse(at(60)), Date.parse(at(120))]);
  });

  it("remembers recurrence only for the source and calendar that reported siblings", async () => {
    const first = event({});
    const last = event({ start: at(120), end: at(150) });
    const other = event({ calendarId: "other" });
    const original = await shown([first, other], [first]);
    const both = await shown([first, last]);
    const final = await shown([last, { ...other, start: last.start, end: last.end }], [last]);
    expect(final.today).toEqual([both.today[1]!, ...original.today.slice(1)]);
    expect(final.intervals).toEqual(final.today);
    expect(db.query("SELECT * FROM desk_calendar_series").all()).toEqual([{ digest: expect.stringMatching(/^[a-zA-Z0-9_-]{43}$/) }]);
  });

  it("keeps one provider id in two calendars", async () => {
    const desk = await compose([event({ calendarId: "first" }), event({ calendarId: "second" })]);
    expect(desk.today.map(entry => entry.calendarId)).toEqual(["first", "second"]);
  });

  it("uses opaque keys across calendar renames and rejects borrowed compound ids", async () => {
    const personal = event({ calendarId: "private-id", id: "private-event" });
    const key = (await shown([personal])).today[0]!;
    expect(key).not.toContain("private");
    expect((await shown([{ ...personal, calendar: "Renamed" }])).today).toEqual([key]);
    const scoped = event({ id: `cal|instance|${at(60)}` });
    const retained = (await shown([scoped])).today[0]!;
    expect(retained).toBe(`cal:work:${scoped.id}`);
    expect((await shown([{ ...scoped, calendarId: "other" }])).today).not.toContain(retained);
    expect((await shown([{ ...scoped, start: at(70) }])).today).not.toContain(retained);
  });

  it("retains a look-alike pair across two readers, which needs occurrence identity", async () => {
    expect((await shown([event({})], [event({})])).today).toEqual([expect.stringMatching(/^cal:work:/), expect.stringMatching(/^cal:personal:/)]);
  });
});
