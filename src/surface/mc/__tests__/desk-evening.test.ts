import { expect, test } from "bun:test";
import { join } from "node:path";
import { applyRecurrence, DEFAULT_SETTINGS, newRecurrence, type AppState } from "../../../balance";
import { scratchDirs } from "../../../conversations/__tests__/fixtures/scratch";
import type { EveningReview } from "../../../desk-api";
import { DEFAULT_CONFIG } from "../config";
import { initDatabase } from "../db/init";
import { applyBalanceCommand, completeOutlineLeaf, reopenOutlineLeaf } from "../desk/balance-outline";
import { loadMeta } from "../desk/balance-sync";
import { loadBalanceState, saveBalanceState } from "../desk/balance-store";
import { strategyScope } from "../desk/portfolio-outcome-trend";
import { DAY_MS, localDay, startOfDay } from "../desk/time";
import { startServer } from "../server";
import { DATE, NOW, desk } from "./desk-day-fixture";

async function fixture() {
  const dirs = scratchDirs("desk-evening-");
  const path = join(await dirs.make(), "mc.db");
  const principal = "local@example.invalid";
  const options = { ...desk, preparation: { preWake: "06:00", phases: [] } };
  let now = NOW;
  function start() {
    const db = initDatabase(path);
    const server = startServer({ ...DEFAULT_CONFIG, port: 0, governance: { principals: [principal], localPrincipal: principal } }, db, { desk: options, deskNow: () => now });
    return { db, url: "http://127.0.0.1:" + String(server.port) + "/api/desk/evening", stop() { server.stop(true); db.close(); } };
  }
  let service = start();
  const task = (id: string) => ({ id, title: "Synthetic " + id, weight: 50, ordering: "parallel" as const, children: [], effort: 1 as const });
  const children = [{ ...task("complete"), done: true }, { ...task("late"), dueDate: localDay(startOfDay(now, -1)) }, task("open")];
  const state: AppState = {
    settings: { ...DEFAULT_SETTINGS }, log: [], history: { deficits: {}, lastSurfaced: {} }, dayState: null,
    outline: { ...task("root"), children: [{ ...task("area:work"), children }] },
  };
  saveBalanceState(service.db, state);
  const read = async () => {
    const response = await fetch(service.url);
    expect(response.status).toBe(200);
    return await response.json() as EveningReview;
  };
  return {
    read, db: () => service.db, scope: strategyScope({ principal, desk: options }),
    seed() {
      const snapshot = JSON.stringify({ tasks: ["complete", "late", "open", "gone"] });
      service.db.run("INSERT INTO desk_prepared VALUES (?, 'started-plan', 'started-plan', ?, ?)", [DATE, now, snapshot]);
    },
    carry: (taskId: string, version: string, id = crypto.randomUUID(), headers: Record<string, string> = {}) => fetch(service.url, {
      method: "POST", headers: { "content-type": "application/json", "X-Request-Id": id, ...headers },
      body: JSON.stringify({ taskId, version, confirmed: true }),
    }),
    async expectNoCarryTomorrow(updated: AppState) {
      saveBalanceState(service.db, updated);
      now = startOfDay(NOW, 1);
      expect((await read()).carryOver).toEqual([]);
    },
    advance(at: number) { now = at; },
    restart() { service.stop(); service = start(); },
    async stop() { service.stop(); await dirs.clean(); },
  };
}

test("one explicit carry survives restart and local midnight, then expires without changing the plan or Strategy", async () => {
  const s = await fixture();
  try {
    expect((await s.read()).intentions).toBeNull();
    s.seed();
    const before = loadBalanceState(s.db());
    const { intentions, version } = await s.read();
    expect(intentions?.map(item => item.status)).toEqual(["handled", "missed", "outstanding", "unknown"]);
    expect(intentions?.[3]?.title).toBeNull();
    expect(intentions?.[3]?.taskId).not.toBe("gone");
    for (const id of ["complete", "gone"]) expect((await s.carry(id, version)).status).toBe(409);
    expect((await s.carry("open", version, undefined, { authorization: "Bearer screen" })).status).toBe(403);
    const requestId = crypto.randomUUID();
    const result = await s.carry("open", version, requestId);
    expect(result.status).toBe(200);
    const receipt = await result.json();
    expect(receipt).toEqual({ day: DATE, forDay: localDay(startOfDay(NOW, 1)), taskId: "open", requestId });
    expect((await s.carry("late", version)).status).toBe(409);
    expect((await s.carry("late", version, requestId)).status).toBe(409);
    expect((await s.read()).intentions?.[2]?.carried).toBe(true);
    expect((await s.read()).carryOver).toEqual([]);
    s.advance(startOfDay(NOW, 1));
    s.restart();
    expect(await (await s.carry("open", version, requestId)).json()).toEqual(receipt);
    for (let i = 0; i < 2; i++) expect((await s.read()).carryOver).toEqual([{ taskId: "open", title: "Synthetic open" }]);
    expect(loadBalanceState(s.db())).toEqual(before);
    expect(s.db().query("SELECT * FROM desk_strategy_maturity").all()).toEqual([]);
    expect(s.db().query("SELECT * FROM desk_grants").all()).toEqual([]);
    const rows = s.db().query("SELECT * FROM desk_evening").all();
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain("Synthetic");
    s.advance(NOW + 7 * DAY_MS);
    expect((await s.read()).carryOver).toEqual([]);
    expect(s.db().query("SELECT * FROM desk_evening").all()).toEqual([]);
  } finally { await s.stop(); }
});

test("seven local dates of Strategy openings preserve unknown scores and missing upkeep", async () => {
  const s = await fixture();
  try {
    expect((await s.read()).weekly).toMatchObject({ daysObserved: 0, helped: null, missed: null, unknown: null, upkeepMinutes: null });
    const add = (offset: number, score: string, minutes: number | null, scope = s.scope) => {
      const at = startOfDay(NOW, offset);
      s.db().run("INSERT INTO desk_strategy_openings(scope,id,day,at,opened,score,upkeep_minutes) VALUES (?,?,?,?,?,?,?)",
        [scope, crypto.randomUUID(), localDay(at), at, at, score, minutes]);
    };
    add(-7, "helped", 2);
    add(0, "helped", 1, "other");
    add(-6, "missed", 3);
    for (let i = 0; i < 101; i++) add(0, "helped", 1);
    expect((await s.read()).weekly).toMatchObject({ daysObserved: 2, helped: 101, missed: 1, unknown: 0, upkeepMinutes: 104 });
    add(0, "unknown", null);
    expect((await s.read()).weekly).toMatchObject({ unknown: 1, upkeepMinutes: null });
  } finally { await s.stop(); }
});

test("the review stops exposing an externally owned or completed commitment", async () => {
  const s = await fixture();
  try {
    s.seed();
    const { version } = await s.read();
    const state = loadBalanceState(s.db());
    const open = state?.outline.children[0]?.children[2];
    if (!state || !open) throw new Error("Missing synthetic commitment");
    open.external = { source: "removed", syncedAt: DATE };
    saveBalanceState(s.db(), state);
    expect((await s.carry("open", version)).status).toBe(409);
    expect((await s.read()).intentions?.[2]).toMatchObject({ title: null, status: "unknown" });
    delete open.external;
    saveBalanceState(s.db(), state);
    expect((await s.carry("open", version)).status).toBe(200);
    open.done = true;
    await s.expectNoCarryTomorrow(state);
  } finally { await s.stop(); }
});

async function openIntention() {
  const s = await fixture();
  s.seed();
  const state = loadBalanceState(s.db())!;
  return { s, state, open: state.outline.children[0]!.children[2]! };
}

test("reopening removes completion credit from the evening and preserves a confirmed carry", async () => {
  const { s, state, open } = await openIntention();
  try {
    completeOutlineLeaf(state, open, DATE);
    saveBalanceState(s.db(), state);
    expect((await s.read()).intentions?.[2]?.status).toBe("handled");
    reopenOutlineLeaf(state, open);
    saveBalanceState(s.db(), state);
    const review = await s.read();
    expect(review.intentions?.[2]?.status).toBe("outstanding");
    expect((await s.carry(open.id, review.version)).status).toBe(200);
    s.advance(startOfDay(NOW, 1));
    expect((await s.read()).carryOver.map(row => row.taskId)).toEqual([open.id]);
  } finally { await s.stop(); }
});

for (const mode of ["completion", "calendar"] as const) {
  test(`${mode} repeat reopens a skipped occurrence and credits same-day completion`, async () => {
    const { s, state, open } = await openIntention();
    try {
      open.repeat = newRecurrence({ unit: "day", interval: 1, mode }, DATE);
      const meta = loadMeta(s.db());
      const yesterday = localDay(startOfDay(NOW, -1));
      const prior = { taskId: open.id, planned: yesterday, status: "skipped" as const, skippedOn: yesterday, recordedOn: yesterday };
      state.outcomes = [prior];
      const perform = async (op: "outline-skip" | "outline-reopen" | "outline-complete") => {
        applyBalanceCommand(state, meta, desk, DATE, { op, id: open.id, revision: meta.revision, confirm: true });
        saveBalanceState(s.db(), state);
        return s.read();
      };
      const skipped = await perform("outline-skip");
      expect(skipped.intentions?.[2]?.status).toBe("skipped");
      expect((await s.carry(open.id, skipped.version)).status).toBe(409);
      expect((await perform("outline-reopen")).intentions?.[2]?.status).toBe("outstanding");
      expect(state.outcomes).toEqual([prior]);
      expect((await perform("outline-complete")).intentions?.[2]?.status).toBe("handled");
    } finally { await s.stop(); }
  });

  for (const op of ["outline-complete", "outline-skip"] as const) {
    test(`${mode} repeat after ${op} never inherits yesterday's carry`, async () => {
      const { s, state, open } = await openIntention();
      try {
        const tomorrow = localDay(startOfDay(NOW, 1));
        open.repeat = newRecurrence({ unit: "day", interval: 1, mode }, DATE);
        open.dueDate = mode === "completion" ? tomorrow : DATE;
        saveBalanceState(s.db(), state);
        const review = await s.read();
        expect((await s.carry(open.id, review.version)).status).toBe(200);
        const meta = loadMeta(s.db());
        applyBalanceCommand(state, meta, desk, DATE, { op, id: open.id, revision: meta.revision, confirm: true });
        expect(applyRecurrence(state.outline, tomorrow).respawned).toEqual([open.id]);
        await s.expectNoCarryTomorrow(state);
      } finally { await s.stop(); }
    });
  }
}
