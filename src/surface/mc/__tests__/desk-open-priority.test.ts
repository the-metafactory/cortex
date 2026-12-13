import { expect, test } from "bun:test";
import type { MyDayResponse } from "../../../desk-api";
import type { OutlineNode } from "../../../balance";
import { loadMeta, saveMeta } from "../desk/balance-sync";
import { saveBalanceState } from "../desk/balance-store";
import { changeMyDay } from "../desk/my-day";
import type { MyDayCommand } from "../desk/my-day-schema";
import { balanceSyncFixture, SYNC_DATE, SYNC_NOW, syncFixtureState } from "./fixtures/desk-balance-sync-fixture";

function leaf(id: string, fields: Partial<OutlineNode> = {}): OutlineNode {
  return { id, title: id, children: [], weight: 50, ordering: "parallel", ...fields };
}

test("My Day ranks actionable tasks past both caps without touching the plan or the completion log", async () => {
  const stack = await balanceSyncFixture();
  const { db, runtime } = stack;
  const desk = runtime.options;
  desk.areas = [...desk.areas, { id: "home", label: "Home", color: "", repos: [], goals: [] }];
  const state = syncFixtureState();
  state.outline.children = [
    leaf("area:work", { children: [
      leaf("choice", { title: "Read" }), leaf("d"), leaf("c"), leaf("b"), leaf("a"), leaf("z"),
      leaf("later", { deferredUntil: "2026-12-01" }), leaf("zero", { weight: 0 }), leaf("finished", { done: true }),
      leaf("steps", { ordering: "sequential", children: [leaf("wait", { startDate: "2026-12-01" }), leaf("blocked")] }),
    ] }),
    leaf("area:home", { children: [leaf("urgent", { title: "Read", dueDate: SYNC_DATE })] }),
  ];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, routes: { "/api/desk/my-day": stack.readRoute } });
  const get = async () => {
    const response = await fetch(new URL("/api/desk/my-day", server.url));
    expect(response.status).toBe(200);
    return response.json() as Promise<MyDayResponse>;
  };
  try {
    saveBalanceState(db, state);
    await get();
    const change = (command: MyDayCommand) =>
      changeMyDay({ db, desk, date: SYNC_DATE, now: SYNC_NOW, requestId: crypto.randomUUID(), command }).view;
    change({ op: "cap", cap: 2 });
    const plan = change({ op: "start", ids: ["urgent", "choice"] });
    change({ op: "select", revision: plan.revision, id: "choice" });
    const before = stack.bytes();
    const day = await get();
    expect(day.items.map(item => item.task.id)).toEqual(["urgent", "choice"]);
    expect(day.alternates.map(item => item.task.id)).toEqual(["a", "b", "c"]);
    expect(day.priority).toEqual({
      date: SYNC_DATE, revision: day.revision, coverage: "complete",
      items: [
        { id: "choice", reason: "manual" }, { id: "urgent", reason: "due" },
        ...["a", "b", "c", "d", "z"].map(id => ({ id, reason: "balance" as const })),
      ],
    });
    expect(day.outline.children[0]?.children.map(row => row.id)).toContain("zero");
    expect(stack.bytes()).toBe(before);
    runtime.adapterDay = () => ({
      projection: async () => ({ status: "fresh", observedAt: null, tasks: [{ id: "choice", title: "Read", dueDate: null, done: true }] }),
    });
    const updated = await get();
    expect(updated.work.selection.kind).toBe("unavailable");
    expect(updated.priority?.items[0]).toEqual({ id: "urgent", reason: "due" });
    expect(updated.priority?.items.some(item => item.id === "choice")).toBe(false);
    for (const status of ["stale", "conflicted", "unavailable"] as const) {
      runtime.adapterDay = () => ({ projection: async () => ({ status, observedAt: null, tasks: [] }) });
      expect((await get()).priority?.coverage).toBe("partial");
    }
    expect(stack.bytes()).toBe(before);
  } finally {
    await server.stop(true);
    await stack.close();
  }
});

test("an unknown project hides its own descendants but preserves a separate linked manual choice", async () => {
  const stack = await balanceSyncFixture();
  try {
    delete stack.runtime.options.studio;
    const state = syncFixtureState();
    const id = "studio-response:detached";
    state.outline.children = [leaf("area:work", { children: [
      leaf("project", { children: [leaf("hidden")] }), leaf(id), leaf("due", { dueDate: SYNC_DATE }),
    ] })];
    saveBalanceState(stack.db, state);
    const meta = loadMeta(stack.db);
    meta.selection = { date: SYNC_DATE, id };
    meta.studio = [{ namespace: "old", source: "path:old", slug: "old", projectId: "project", response: 0, pending: { id, at: SYNC_NOW } }];
    saveMeta(stack.db, meta);
    const day = await stack.read();
    expect(day.studioStatus).toBe("disabled");
    expect(day.studioProjects).toMatchObject([{ id: "project", state: null }]);
    expect(day.studioTasks).toEqual([{ id, slug: "old" }]);
    expect(day.work.selection).toEqual({ kind: "manual", id });
    expect(day.priority?.coverage).toBe("partial");
    expect(day.priority?.items).toEqual([{ id, reason: "manual" }, { id: "due", reason: "due" }]);
  } finally { await stack.close(); }
});
