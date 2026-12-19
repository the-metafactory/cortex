import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import { DeskSchema } from "../../../common/types/config";
import type { WeekPreview } from "../../../desk-api";
import { initDatabase } from "../db/init";
import { loadMeta, saveMeta } from "../desk/balance-sync";
import { changeCalendar } from "../desk/calendars";
import { startOfDay } from "../desk/time";
import { mailDesk } from "./desk-mail-fixtures";
import { serveSnapshot } from "./desk-snapshot-fixture";

test("Week accepts only an ordered local window", () => {
  const valid = (start: string, end: string) => DeskSchema.safeParse({ weekPreview: { start, end } }).success;
  expect(valid("08:00", "17:00")).toBe(true);
  expect(valid("17:00", "08:00")).toBe(false);
  expect(valid("08:00", "08:00")).toBe(false);
  expect(valid("08:00", "25:00")).toBe(false);
});

test("the Week read binds the served calendar and outline without writes", async () => {
  let now = new Date(2027, 2, 8, 7).getTime();
  const iso = (offset: number) => new Date(startOfDay(now, offset)).toISOString();
  const command = ["printf", "%s", JSON.stringify({
    capabilities: ["calendar"], events: [],
    calendarCoverage: { from: iso(0), to: iso(7), status: "complete", provenance: "fixture", calendars: [{ id: "one", name: "One" }] },
  })];
  const db = initDatabase(":memory:");
  const desk = DeskSchema.parse({
    myDay: { dayOff: { workingDays: [1, 2, 3, 4, 5] } }, weekPreview: { start: "08:00", end: "17:00" },
    sources: [{ id: "fixture", command, everySeconds: 300 }],
  });
  const { server, read } = serveSnapshot(db, { ...mailDesk(undefined), sources: desk.sources, myDay: desk.myDay, weekPreview: desk.weekPreview }, () => now);
  const base = "http://127.0.0.1:" + String(server.port) + "/api/desk/week/preview";
  const preview = (revision?: string) => fetch(base + "?revision=" + String(revision));
  const changes = () => db.query("SELECT total_changes() AS n").get();
  try {
    const first = await read();
    assert(first.weekRevision && first.myDay);
    const before = changes();
    const response = await preview(first.weekRevision);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const data = await response.json() as WeekPreview;
    expect(data).toMatchObject({ revision: first.weekRevision, outlineRevision: first.myDay.revision, timeZone: first.timeZone, startDate: "2027-03-08", endDate: "2027-03-14" });
    expect(data.days.map(row => row.remainingMinutes)).toEqual([540, 540, 540, 540, 540, 0, 0]);
    expect((await preview("0".repeat(64))).status).toBe(409);
    expect((await fetch(base)).status).toBe(400);
    expect((await fetch(base, { method: "POST" })).ok).toBe(false);
    expect(changes()).toEqual(before);
    now += 120000;
    expect((await read()).weekRevision).toBe(first.weekRevision);
    changeCalendar(db, { source: "fixture", name: "One", calendarId: "one", enabled: false });
    expect((await preview(first.weekRevision)).status).toBe(409);
    const next = await read();
    expect(next.weekRevision).not.toBe(first.weekRevision);
    const meta = loadMeta(db);
    saveMeta(db, { ...meta, revision: meta.revision + 1 });
    expect((await preview(next.weekRevision)).status).toBe(409);
    const latest = await read();
    now += 61000;
    expect((await preview(latest.weekRevision)).status).toBe(409);
  } finally {
    server.stop(true);
    db.close();
  }
});
