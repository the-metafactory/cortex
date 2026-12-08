import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { balanceSyncFixture, SYNC_NOW } from "./fixtures/desk-balance-sync-fixture";
import { findNode, findParent, type OutlineNode } from "../../../balance";
import { loadBalanceState, saveBalanceState } from "../desk/balance-store";
import { loadMeta, saveMeta, syncBalance } from "../desk/balance-sync";
import { completeOutlineLeaf } from "../desk/balance-outline";
import { composeDesk, type DeskOptions } from "../desk/compose";
import { readMyDay } from "../desk/my-day";
import { SourceCache, TODO_AREA_UNKNOWN, type CommandRunner, type DeskSourceConfig } from "../desk/sources/command";

const URL_N1 = "https://app.tana.inc?nodeid=n1";
const todo = (over: Record<string, unknown> = {}) => ({ kind: "todo", id: "n1", title: "Call the garage", url: URL_N1, dueDate: "2026-12-10", ...over });
const printed = (items: unknown) => JSON.stringify({ items });
const source = (over: Partial<DeskSourceConfig> & { id: string }): DeskSourceConfig => ({ command: [over.id], everySeconds: 300, timeoutSeconds: 30, ...over });

describe("Desk todo items kept as Balance rows", () => {
  let stack: Awaited<ReturnType<typeof balanceSyncFixture>>;
  let outputs: Record<string, () => string>;
  let desk: DeskOptions;
  let cache: SourceCache;
  let at: number;
  beforeEach(async () => {
    stack = await balanceSyncFixture();
    outputs = { tana: () => printed([todo()]) };
    desk = { ...stack.runtime.options, studio: undefined, areas: [...stack.runtime.options.areas, { id: "personal", label: "Personal", color: "", repos: [], goals: [] }], sources: [source({ id: "tana", area: "personal", group: "From Tana" })] };
    const runner: CommandRunner = (argv) => {
      const out = outputs[argv[0] ?? ""];
      if (!out) return Promise.reject(new Error("exited 127"));
      try { return Promise.resolve(out()); } catch (err) { return Promise.reject(err instanceof Error ? err : new Error(String(err))); }
    };
    cache = new SourceCache(runner);
    at = SYNC_NOW;
  });
  afterEach(async () => { await stack.close(); });

  const refresh = async () => {
    at += 60_000;
    const readings = await cache.read(desk.sources, at, true);
    syncBalance(stack.db, desk, at, undefined, readings);
    return readings;
  };
  const state = () => {
    const saved = loadBalanceState(stack.db);
    if (!saved) throw new Error("Balance was not saved");
    return saved;
  };
  const row = (id = "ext:tana:n1"): OutlineNode | null => findNode(state().outline, id);
  const change = (edit: (node: OutlineNode, all: ReturnType<typeof state>) => void, id = "ext:tana:n1") => {
    const all = state();
    const node = findNode(all.outline, id);
    if (!node) throw new Error(`Missing ${id}`);
    edit(node, all);
    saveBalanceState(stack.db, all);
  };

  test("a todo becomes a row under the source's group in its area, and the Day can propose it", async () => {
    const readings = await refresh();
    expect(readings[0]?.error).toBeNull();
    const area = findNode(state().outline, "area:personal");
    const group = area?.children.find(child => child.title === "From Tana");
    expect(group?.children.map(child => child.id)).toEqual(["ext:tana:n1"]);
    expect(row()).toMatchObject({ title: "Call the garage", dueDate: "2026-12-10", external: { source: "tana", url: URL_N1, syncedAt: new Date(at).toISOString() } });
    expect(row()?.done).toBeUndefined();
    expect(readMyDay(stack.db, desk, at).items.map(item => item.task.id)).toContain("ext:tana:n1");
  });

  test("an area-tagged source that never prints a todo leaves Balance without a group", async () => {
    desk.sources = [source({ id: "mail", area: "personal" })];
    outputs.mail = () => printed([{ kind: "mail", id: "m1", from: { address: "ada@example.org" }, subject: "Budget", receivedAt: "2026-11-01T08:00:00Z", unread: true }]);
    await refresh();
    await refresh();
    expect(JSON.stringify(state().outline)).not.toContain("ext-group:");
    expect(findNode(state().outline, "area:personal")?.children).toEqual([]);
  });

  test("the group title defaults to From and the source id", async () => {
    desk.sources = [source({ id: "tana", area: "personal" })];
    await refresh();
    expect(findParent(state().outline, "ext:tana:n1")?.title).toBe("From tana");
  });

  test("the next run overwrites title, note and due date but keeps weight, effort and placement", async () => {
    await refresh();
    change((node, all) => {
      node.title = "Local title";
      node.note = "Local note";
      node.dueDate = "2026-12-31";
      node.weight = 80;
      node.effort = 4;
      const group = findParent(all.outline, node.id);
      const area = findNode(all.outline, "area:personal");
      if (!group || !area) throw new Error("Missing group");
      group.children = group.children.filter(child => child.id !== node.id);
      area.children.push(node);
    });
    outputs.tana = () => printed([todo({ title: "Call the garage again", note: "Ask about the tyres", dueDate: "2026-12-12" })]);
    await refresh();
    expect(row()).toMatchObject({ title: "Call the garage again", note: "Ask about the tyres", dueDate: "2026-12-12", weight: 80, effort: 4, external: { syncedAt: new Date(at).toISOString() } });
    expect(findParent(state().outline, "ext:tana:n1")?.id).toBe("area:personal");
  });

  test("a todo no longer listed is removed without a completion", async () => {
    await refresh();
    outputs.tana = () => printed([]);
    await refresh();
    expect(row()).toBeNull();
    expect(state().log).toEqual([]);
  });

  test("a removed row and its subtasks leave the confirmed day and the My day draft", async () => {
    await refresh();
    change((node, all) => {
      node.children.push({ id: "sub", title: "Find the number", weight: 50, ordering: "parallel", children: [], effort: 1 });
      all.dayState = { date: "2026-11-01", confirmed: ["ext:tana:n1", "sub", "kept"], closed: false };
    });
    const meta = loadMeta(stack.db);
    meta.draft = { date: "2026-11-01", ids: ["ext:tana:n1", "sub", "kept"], origin: "person" };
    saveMeta(stack.db, meta);
    outputs.tana = () => printed([]);
    await refresh();
    expect(row()).toBeNull();
    expect(row("sub")).toBeNull();
    expect(state().dayState?.confirmed).toEqual(["kept"]);
    expect(loadMeta(stack.db).draft?.ids).toEqual(["kept"]);
  });

  test("a row done in Balance reopens when the next run still lists it, and not before", async () => {
    await refresh();
    const readings = await cache.read(desk.sources, at);
    change((node, all) => completeOutlineLeaf(all, node, "2026-11-01"));
    syncBalance(stack.db, desk, at + 1_000, undefined, readings);
    expect(row()?.done).toBe(true);
    await refresh();
    expect(row()?.done).toBeUndefined();
    expect(row()?.completedAt).toBeUndefined();
  });

  const failures: [string, () => string][] = [
    ["exits non-zero", () => { throw new Error("exited 1: sign in again"); }],
    ["times out", () => { throw new Error("killed by SIGTERM"); }],
    ["prints output that is not the source contract", () => "not json"],
    ["prints items that are not an array", () => JSON.stringify({ items: "n1" })],
    ["prints a todo entry the contract drops", () => printed([{ kind: "todo", id: "n2" }])],
  ];
  for (const [name, output] of failures) test(`a run that ${name} removes and reopens nothing and is reported`, async () => {
    outputs.tana = () => printed([todo(), todo({ id: "n3", title: "Book the tyres" })]);
    await refresh();
    change((node, all) => completeOutlineLeaf(all, node, "2026-11-01"), "ext:tana:n3");
    outputs.tana = output;
    const [reading] = await refresh();
    expect(row()).not.toBeNull();
    expect(row("ext:tana:n3")?.done).toBe(true);
    expect(reading?.error !== null || (reading.problems.length > 0)).toBe(true);
    const view = await composeDesk(stack.db, desk, undefined, { sourceCache: cache, now: at });
    const reported = view.sources.find(s => s.id === "tana");
    if (reading?.error) expect(reported).toMatchObject({ ok: false });
    else expect(view.systems.some(line => line.startsWith("The tana source sent"))).toBe(true);
  });

  test("two sources are matched only against their own lists", async () => {
    desk.sources = [...desk.sources, source({ id: "chores", area: "personal" })];
    outputs.chores = () => printed([todo({ title: "Water the plants" })]);
    await refresh();
    expect(row("ext:tana:n1")?.title).toBe("Call the garage");
    expect(row("ext:chores:n1")).toMatchObject({ title: "Water the plants", external: { source: "chores" } });
    outputs.chores = () => printed([]);
    await refresh();
    expect(row("ext:chores:n1")).toBeNull();
    expect(row("ext:tana:n1")?.title).toBe("Call the garage");
  });

  test("a source whose area is not configured writes no row and is reported as misconfigured", async () => {
    desk.sources = [source({ id: "tana", area: "garden" })];
    await refresh();
    expect(JSON.stringify(state().outline)).not.toContain("ext:tana");
    const view = await composeDesk(stack.db, desk, undefined, { sourceCache: cache, now: at });
    expect(view.sources.find(s => s.id === "tana")).toMatchObject({ ok: false, error: TODO_AREA_UNKNOWN });
    expect(view.systems.some(line => line.includes("tana") && line.includes("misconfigured"))).toBe(true);
    expect(JSON.stringify(state().outline)).not.toContain("ext:tana");
  });

  test("a source that prints todos without an area writes no row and is reported as misconfigured", async () => {
    desk.sources = [source({ id: "tana" })];
    const [reading] = await refresh();
    expect(reading?.error).toContain("area");
    expect(JSON.stringify(state().outline)).not.toContain("ext:tana");
    const view = await composeDesk(stack.db, desk, undefined, { sourceCache: cache, now: at });
    expect(view.sources.find(s => s.id === "tana")).toMatchObject({ ok: false });
    expect(view.systems.some(line => line.includes("tana") && line.includes("misconfigured"))).toBe(true);
  });
});
