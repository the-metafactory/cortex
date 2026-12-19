import { expect, test } from "bun:test";
import { initDatabase } from "../db/init";
import { DEFAULT_CONFIG } from "../config";
import { startServer } from "../server";
import { composeDesk, type DeskOptions } from "../desk/compose";
import { HandledLedger } from "../desk/actions";
import { morningTaskIds, preparedUpdate, prepareTransition, prunePrepared } from "../desk/prepared";
import { startDeskPushes } from "../desk/push";
import { DAY_MS, localDay } from "../desk/time";
import type { DeskView } from "../../../desk-api";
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
    expect(morningTaskIds(db, localDay(at(6)), at(6))).toEqual([]);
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
  const desk = { ...options, interruptions: { ...RULES, everySeconds: 60 } };
  const loop = startDeskPushes(db, { options: desk, now: () => now, ledger: new HandledLedger() }, undefined, () => null);
  const server = startServer({ ...DEFAULT_CONFIG, hostname: "127.0.0.1", port: 0 }, db, { desk, deskNow: () => now });
  const read = async (): Promise<DeskView> => {
    const response = await fetch(`http://127.0.0.1:${server.port}/api/desk`);
    expect(response.status).toBe(200);
    return response.json();
  };
  try {
    expect((await read()).prepared).toBeUndefined();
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
  } finally {
    loop?.stop();
    server.stop();
    db.close();
  }
});
