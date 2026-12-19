import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, spyOn, test } from "bun:test";
import { initDatabase } from "../db/init";
import { serveSnapshot } from "./desk-snapshot-fixture";
import { composeDesk, type DeskOptions } from "../desk/compose";
import { HandledLedger } from "../desk/actions";
import { morningTaskIds, preparedUpdate, prepareTransition, prunePrepared } from "../desk/prepared";
import { SourceCache } from "../desk/sources/command";
import { startDeskPushes } from "../desk/push";
import { DAY_MS, localDay } from "../desk/time";
import { MIN, RULES } from "./desk-interrupt-fixture";

const schedule = { overnight: "02:00", preWake: "06:00", phases: ["12:00"], appointmentMinutes: 15 };
const at = (hour: number, minute = 0) => new Date(2026, 5, 17, hour, minute).getTime();
const options: DeskOptions = {
  enabled: true, displayName: "Fixture", topN: 5, rangerUrl: "", areas: [], sources: [],
  interruptions: RULES, preparation: schedule,
};

test("the scheduled snapshot rechecks visibility and keeps only identifiers and timing for seven days", async () => {
  const db = initDatabase(":memory:");
  try {
    const view = await composeDesk(db, options, undefined, { now: at(2) });
    const meeting = { kind: "meeting" as const, key: "fixture:key", title: "Private planning", at: at(14), area: null };
    view.today.push(meeting);
    const tick = (now: number) => {
      view.generatedAt = now;
      prepareTransition(db, view, schedule, 60);
      return preparedUpdate(db, view);
    };
    expect(tick(at(2))?.transition).toBe("overnight");
    expect(tick(at(2))?.morningAt).toBeUndefined();
    expect(tick(at(6))?.morningAt).toBe(at(6));
    expect(morningTaskIds(db, localDay(at(6)), at(6))).toBeUndefined();
    meeting.at = at(14, 30);
    expect(tick(at(6) + 15000)?.changes).toEqual([]);
    expect(tick(at(12))?.changes).toMatchObject([{ kind: "fact", at: at(14, 30), previousAt: at(14) }]);
    view.items.push({
      key: "routine", kind: "mail", area: null, source: "fixture", title: "Private draft", score: 1,
      why: "Routine", urgency: "today", interrupt: { delivery: "held", held: { title: "Roundtable", eventKey: meeting.key, until: at(15) } },
      detail: { summary: "", history: [], refs: [], links: [] }, actions: [],
    });
    expect(tick(at(14, 15))).toMatchObject({ transition: "appointment", held: [{ title: "Private draft", reason: "meeting" }] });
    view.sources.push({ id: "fixture", ok: false });
    expect(preparedUpdate(db, view)?.held).toEqual([]);
    view.sources.pop();
    view.items = [];
    expect(preparedUpdate(db, view)?.held).toEqual([]);
    view.sources.push({ id: "fixture", ok: false });
    expect(preparedUpdate(db, view)).toMatchObject({ changes: [], gaps: ["fixture"] });
    view.sources.pop();
    view.calendarAvailability = { events: [], sources: [{ kind: "unknown", id: "calendar", reasonPhrase: { code: "calendar.stale", params: { source: "calendar" } } }] };
    expect(preparedUpdate(db, view)).toMatchObject({ changes: [], gaps: ["calendar"] });
    view.calendarAvailability = { events: [], sources: [] };
    view.today = [];
    expect(preparedUpdate(db, view)?.changes).toEqual([]);
    const rows = db.query("SELECT * FROM desk_prepared").all();
    expect(rows.length).toBe(4);
    expect(JSON.stringify(rows)).not.toContain("Private");
    expect(JSON.stringify(rows)).not.toContain("fixture:key");
    expect(morningTaskIds(db, localDay(at(6)), at(6) + 7 * DAY_MS)).toBeUndefined();
    expect(db.query("SELECT * FROM desk_prepared").all()).toHaveLength(4);
    prunePrepared(db, at(14, 15) + 7 * DAY_MS);
    expect(db.query("SELECT * FROM desk_prepared").all()).toEqual([]);
  } finally { db.close(); }
});

test("the served Desk crosses a phase offline, with no preparation on browser reads or new network requests", async () => {
  const db = initDatabase(":memory:");
  let now = at(6);
  const sources = [{ id: "fixture", command: ["/bin/echo", '{"capabilities":["attention"],"items":[]}'], everySeconds: 300, timeoutSeconds: 2 }];
  const desk = { ...options, sources, interruptions: { ...RULES, everySeconds: 60 } };
  const loop = startDeskPushes(db, { options: desk, now: () => now, ledger: new HandledLedger() }, undefined, () => null);
  const { server, read } = serveSnapshot(db, desk, () => now);
  const sourceReads = spyOn(SourceCache.prototype, "read");
  const original = globalThis.fetch;
  const outbound: string[] = [];
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === `http://127.0.0.1:${server.port}/api/desk`) return original(input, init);
    outbound.push(url);
    return Promise.reject(new Error("Unexpected outbound request"));
  }) as typeof fetch;
  try {
    const first = await read();
    expect(first.sources).toContainEqual(expect.objectContaining({ id: "fixture", ok: true }));
    expect(first.prepared).toBeUndefined();
    await loop?.tick();
    expect((await read()).prepared?.transition).toBe("pre-wake");
    db.run("INSERT INTO desk_notes(kind,text,due_at,created_at) VALUES('reminder',?,?,?)", ["Deliver sample", at(17), at(9)]);
    now = at(12);
    expect((await read()).prepared?.transition).toBe("pre-wake");
    await loop?.tick();
    const prepared = (await read()).prepared;
    expect(prepared).toMatchObject({ processing: "snapshot", transition: "phase", morningAt: at(6), changes: [{ title: "Deliver sample", at: at(17) }] });
    now += MIN;
    expect((await read()).prepared).toEqual(prepared);
    expect(db.query("SELECT * FROM desk_prepared").all()).toHaveLength(2);
    const browserRequests = 5, backgroundTicks = 2;
    expect(sourceReads).toHaveBeenCalledTimes(browserRequests + backgroundTicks);
    expect(outbound).toEqual([]);
  } finally {
    globalThis.fetch = original;
    sourceReads.mockRestore();
    loop?.stop();
    server.stop();
    db.close();
  }
});

test("the first complete started plan supplies intentions independently of calendar coverage", async () => {
  const db = initDatabase(":memory:");
  try {
    const view = await composeDesk(db, options, undefined, { now: at(6) });
    const plan = view.myDay;
    if (!plan?.priority) throw new Error("Expected a plan");
    const day = plan.date;
    prepareTransition(db, view, schedule, 60);
    expect(morningTaskIds(db, day, at(6))).toBeUndefined();
    view.generatedAt = at(8);
    plan.phase = "started";
    plan.priority.coverage = "partial";
    plan.work.confirmedIds = ["chosen"];
    prepareTransition(db, view, schedule, 60);
    expect(morningTaskIds(db, day, at(8))).toBeUndefined();
    plan.priority.coverage = "complete";
    view.sources.push({ id: "calendar", ok: false });
    prepareTransition(db, view, schedule, 60);
    plan.work.confirmedIds = ["changed"];
    view.generatedAt += MIN;
    prepareTransition(db, view, schedule, 60);
    expect(morningTaskIds(db, day, at(9))).toEqual(["chosen"]);
    expect(preparedUpdate(db, view)?.transition).toBe("pre-wake");
    expect(morningTaskIds(db, day, at(8) + 7 * DAY_MS)).toBeUndefined();
  } finally { db.close(); }
});

test("a meeting after midnight prepares once and an uncovered interval cannot prove a change", async () => {
  const db = initDatabase(":memory:");
  try {
    const view = await composeDesk(db, options, undefined, { now: at(6) });
    const calendar = { kind: "calendar" as const, id: "cal", readAt: at(6), from: at(6), to: at(12), calendars: ["team"], provenance: "fixture" };
    view.calendarAvailability = { sources: [calendar], events: [] };
    prepareTransition(db, view, schedule, 60);
    expect(preparedUpdate(db, view)?.gaps).toEqual(["cal"]);
    view.generatedAt = at(12);
    calendar.to = at(24);
    view.today.push({ kind: "meeting", key: "later", title: "Later", at: at(16), area: null });
    prepareTransition(db, view, schedule, 60);
    expect(preparedUpdate(db, view)?.changes).toEqual([]);
    view.generatedAt = at(23, 55);
    view.ahead.push({ kind: "meeting", key: "next", title: "Next", at: at(24, 10), area: null });
    prepareTransition(db, view, schedule, 60);
    view.generatedAt += 1000;
    prepareTransition(db, view, schedule, 60);
    expect(preparedUpdate(db, view)).toMatchObject({ transition: "appointment", gaps: ["cal"] });
    expect(db.query("SELECT * FROM desk_prepared WHERE transition='appointment'").all()).toHaveLength(1);
  } finally { db.close(); }
});

test("a restart across midnight prepares each appointment once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-restart-"));
  const path = join(dir, "desk.sqlite");
  let db = initDatabase(path);
  try {
    const view = await composeDesk(db, options, undefined, { now: at(23, 59) });
    const meeting = { kind: "meeting" as const, key: "handover", title: "Meeting", at: at(24, 14), area: null };
    view.ahead.push(meeting);
    prepareTransition(db, view, schedule, 120);
    db.close();
    db = initDatabase(path);
    view.generatedAt = at(24);
    view.ahead = [];
    view.today = [meeting];
    prepareTransition(db, view, schedule, 120);
    const appointments = db.query("SELECT at FROM desk_prepared WHERE transition='appointment' ORDER BY at");
    expect(appointments.all()).toEqual([{ at: at(23, 59) }]);
    meeting.at += DAY_MS;
    view.generatedAt += DAY_MS;
    prepareTransition(db, view, schedule, 120);
    expect(appointments.all()).toEqual([{ at: at(23, 59) }, { at: at(48) }]);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
