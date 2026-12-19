import { expect, setSystemTime, test } from "bun:test";
import assert from "node:assert/strict";
import { DEFAULT_SETTINGS, type OutlineNode } from "../../../../balance";
import { DeskSchema } from "../../../../common/types/config";
import type { DeskView } from "../../../../desk-api";
import { DEFAULT_CONFIG } from "../../config";
import { initDatabase } from "../../db/init";
import { startServer } from "../../server";
import { loadBalanceState, saveBalanceState } from "../balance-store";
import { dayOffOrder } from "../day-off";
import { loadMeta, saveMeta } from "../balance-sync";

const date = "2026-12-13";
const workingDays = [1, 2, 3, 4, 5];
const config = {
  workingDays, overrides: { "2026-12-15": "off", "2026-12-19": "work" },
  tasks: { pin: "routine", zero: "urgent", deadline: "deadline", hidden: "urgent", future: "urgent", done: "urgent", parked: "urgent", behind: "urgent" },
  areas: { home: "personal", office: "routine" },
};
const node = (id: string, fields: Partial<OutlineNode> = {}): OutlineNode => ({
  id, title: id, weight: 50, ordering: "parallel", children: [], ...fields,
});

function fixture(at = new Date(2026, 11, 13, 12)) {
  setSystemTime(at);
  const decisions = Array.from({ length: 20 }, (_, i) => ({
    id: String(i), title: `Question ${i}`, approvalVersion: "a".repeat(64), staleForVersion: "a".repeat(64),
  }));
  const maps = [{ key: "fixture", repo: "example/demo", decisions }];
  const source = { fail: false };
  const ranger = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () =>
    source.fail ? new Response(null, { status: 503 }) : Response.json({ current: [], needsYou: [], maps }),
  });
  const db = initDatabase(":memory:");
  const settings = DeskSchema.parse({ myDay: { dayOff: config } });
  const desk = {
    enabled: true, displayName: "", topN: 5, rangerUrl: ranger.url.origin, sources: [], myDay: settings.myDay,
    areas: ["home", "office"].map(id => ({ id, label: id, color: "blue", goals: [], repos: [] })),
  };
  const server = startServer({ ...DEFAULT_CONFIG, port: 0 }, db, { desk });
  saveBalanceState(db, {
    outline: node("root", { children: [
      node("area:home", { children: [node("pin"), node("personal", { repeat: { unit: "week", interval: 1, weekdays: [0] } })] }),
      node("area:office", { context: "office", children: [
        node("deadline", { dueDate: date }), node("routine", { dueDate: "2026-12-10" }),
        node("zero", { weight: 0 }), node("done", { done: true }), node("future", { startDate: "2027-01-01" }), node("parked", { deferredUntil: "2027-01-01" }),
        node("sequence", { ordering: "sequential", children: [node("first"), node("behind")] }),
      ] }),
      node("area:removed", { children: [node("hidden")] }),
    ] }),
    contexts: [{ name: "office", windows: [{ days: workingDays, from: "08:00", to: "17:00" }] }],
    settings: DEFAULT_SETTINGS, dayState: null, log: [], history: { deficits: {}, lastSurfaced: {} },
  });
  saveMeta(db, { ...loadMeta(db), selection: { date, id: "pin" } });
  async function read() {
    const response = await fetch(`http://127.0.0.1:${server.port}/api/desk`);
    expect(response.status).toBe(200);
    return await response.json() as DeskView;
  }
  function homePlan() {
    const state = loadBalanceState(db);
    const home = state?.outline.children.find(area => area.id === "area:home");
    assert(state && home && desk.myDay?.dayOff);
    return { state, home, policy: desk.myDay.dayOff };
  }
  return { db, decisions, source, desk, read, homePlan, close() { server.stop(true); void ranger.stop(true); db.close(); setSystemTime(); } };
}

test("Sunday keeps a manual pin, a deadline outside office hours and a personal repeat before 21 set-aside rows", async () => {
  const f = fixture(new Date(2026, 11, 13, 23, 59));
  try {
    const view = await f.read();
    const order = view.dayOff;
    expect(order?.date).toBe(date);
    assert(order);
    expect(order.primary).toEqual([
      { kind: "task", reason: "pinned", id: "pin", title: "pin", inPlan: true },
      { kind: "task", reason: "deadline", id: "deadline", title: "deadline", inPlan: false },
      { kind: "task", reason: "personal", id: "personal", title: "personal", inPlan: true },
    ]);
    expect(order.setAside).toHaveLength(21);
    expect(order.setAside).toContainEqual({ kind: "task", reason: "routine", id: "routine", title: "routine", inPlan: false });
    const all = [...order.primary, ...order.setAside].map(row => row.kind === "task" ? row.id : row.key);
    expect(all.sort()).toEqual(["pin", "deadline", "personal", "routine", ...view.items.map(item => item.key)].sort());
    expect(view.myDay?.items.map(row => row.task.id).sort()).toEqual(["personal", "pin"]);
    expect(view.deferred).toEqual([]);
    const before = loadBalanceState(f.db);
    expect((await f.read()).dayOff).toEqual(order);
    expect(loadBalanceState(f.db)).toEqual(before);
    expect(loadMeta(f.db).selection).toEqual({ date, id: "pin" });
    setSystemTime(new Date(2026, 11, 14));
    expect((await f.read()).dayOff).toBeUndefined();
    setSystemTime(new Date(2026, 11, 15));
    expect((await f.read()).dayOff?.date).toBe("2026-12-15");
    setSystemTime(new Date(2026, 11, 19));
    expect((await f.read()).dayOff).toBeUndefined();
  } finally {
    f.close();
  }
});

test("changed and unknown prompts return, failure stays visible and an absent policy retains the normal plan", async () => {
  const f = fixture();
  try {
    const [changed, unknown, invalid] = f.decisions;
    assert(changed && unknown && invalid);
    changed.approvalVersion = "b".repeat(64);
    invalid.approvalVersion = invalid.staleForVersion = "unknown";
    unknown.staleForVersion = "";
    const order = (await f.read()).dayOff;
    expect(order?.primary.filter(row => row.kind === "item").map(row => row.key).sort()).toEqual(["ranger:example/demo#0", "ranger:example/demo#1", "ranger:example/demo#2"]);
    f.source.fail = true;
    const outage = await f.read();
    expect(outage.sources).toContainEqual(expect.objectContaining({ id: "ranger", ok: false }));
    expect(outage.dayOff?.primary).toHaveLength(3);
    f.desk.myDay = undefined;
    expect((await f.read()).dayOff).toBeUndefined();
  } finally {
    f.close();
  }
});

test("explicit urgent beats routine and a date alone does not promote a task or mail", async () => {
  const f = fixture();
  try {
    const { state, home, policy } = f.homePlan();
    home.children.push(node("date", { dueDate: date }), node("urgent"));
    state.dayState = { date, confirmed: ["date", "pin", "urgent"], closed: false };
    saveBalanceState(f.db, state);
    policy.areas = { office: "routine" };
    policy.tasks = { ...policy.tasks, urgent: "urgent" };
    const view = await f.read();
    const item = view.items[0];
    assert(view.myDay && item);
    expect(view.dayOff?.primary.map(row => row.reason)).toEqual(["pinned", "urgent", "deadline", "unclassified"]);
    const mail = { ...item, key: "mail:1", source: "mail", kind: "mail" as const, dueFrom: "source" as const, dueAt: date };
    const order = dayOffOrder(policy, Date.now(), view.myDay, [mail], null, state);
    expect(order?.primary).toContainEqual({ kind: "item", key: mail.key, reason: "unclassified" });
    state.dayState.closed = true;
    saveBalanceState(f.db, state);
    expect((await f.read()).dayOff).toBeUndefined();
  } finally {
    f.close();
  }
});

test("personal commitments beyond the plan cap are inspectable on their date without listing the backlog", async () => {
  const f = fixture();
  try {
    const { state, home } = f.homePlan();
    const weekly = { mode: "calendar" as const, unit: "week" as const, interval: 2, anchor: "2026-11-29" };
    home.children.push(
      node("unscheduled"), node("later", { dueDate: "2026-12-18" }), node("due", { dueDate: date }),
      node("daily", { repeat: { mode: "completion", unit: "day", interval: 1, occurrence: "2026-12-12" } }),
      node("this-week", { repeat: { ...weekly, occurrence: date } }),
      node("another-week", { repeat: { ...weekly, occurrence: "2026-12-27" } }),
    );
    state.dayState = { date, confirmed: ["pin"], closed: false };
    saveBalanceState(f.db, state);
    const view = await f.read();
    expect(view.areas.map(area => area.id)).toEqual(["home", "office"]);
    const rows = view.dayOff?.primary.flatMap(row => row.kind === "task" && !row.inPlan && row.reason === "personal" ? [row.id] : []);
    expect(rows?.sort()).toEqual(["daily", "due", "personal", "this-week"]);
    expect(view.myDay?.work.confirmedIds).toEqual(["pin"]);
  } finally {
    f.close();
  }
});
