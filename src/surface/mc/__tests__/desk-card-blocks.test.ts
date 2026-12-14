import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Database } from "bun:sqlite";
import { DEFAULT_SETTINGS, findNode, type AppState } from "../../../balance";
import { writeVigilSubject } from "../../../vigil/db";
import { handleDeskCardBlocks } from "../api/desk-card-blocks";
import { initDatabase } from "../db/init";
import { HandledLedger } from "../desk/actions";
import { loadBalanceState, saveBalanceState } from "../desk/balance-store";
import { briefing, selectItems, spokenBriefing } from "../desk/present";
import { composeDesk, type DeskOptions, type DeskRuntime } from "../desk/compose";

const NOW = Date.parse("2026-11-14T09:00:00.000Z");
const leaf = (id: string, title: string, extra: Record<string, unknown> = {}) => ({ id, title, weight: 50, ordering: "parallel" as const, children: [], effort: 1 as const, ...extra });
const seed = (): AppState => ({
  outline: { id: "root", title: "Outline", weight: 100, ordering: "parallel", children: [{ id: "area:lab", title: "Lab", weight: 50, ordering: "parallel", children: [leaf("dated", "Send the release note", { dueDate: "2026-11-20" }), leaf("undated", "Tidy the shelf"), leaf("finished", "Book the room", { dueDate: "2026-11-18", done: true })] }] },
  settings: { ...DEFAULT_SETTINGS }, log: [], history: { deficits: {}, lastSurfaced: {} }, dayState: null,
});
const vigil = { enabled: true, resolveGoalWording: () => null };

let db: Database;
let options: DeskOptions;
let runtime: DeskRuntime;

const post = async (body: unknown): Promise<{ status: number; json: Record<string, unknown> }> => {
  const res = await handleDeskCardBlocks(new Request("http://localhost/api/desk/card-blocks", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), db, { ...runtime, now: () => NOW }, vigil);
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
};
const view = (vigilRead = true) => composeDesk(db, options, vigilRead ? vigil : undefined, { now: NOW, handled: runtime.ledger });
const escalate = (value: string, healthy: 0 | 1): void => writeVigilSubject(db, { subject_key: "state:escalation:default:other/repo#4", subject_kind: "state", vocab: "escalation", ref: "other/repo#4", value, healthy, goal_id: null, producer: "soma", stack: "default", run_kind: null, last_run_id: "run-1", last_ended_at: NOW, last_seen_at: NOW }, NOW);
const linkRows = (): number => db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM desk_card_blocks").get()?.n ?? -1;
const cards = async () => {
  const items = (await view()).items;
  const escalation = items.find((i) => i.kind === "escalation");
  const sensor = items.find((i) => i.kind === "sensor");
  if (!escalation || !sensor) throw new Error("fixture lacks a development or a personal card");
  return { escalation, sensor };
};
const setTask = (id: string, change: (node: NonNullable<ReturnType<typeof findNode>>) => void): void => {
  const state = loadBalanceState(db);
  const node = state ? findNode(state.outline, id) : null;
  if (!state || !node) throw new Error("task missing");
  change(node);
  saveBalanceState(db, state);
};

beforeEach(() => {
  db = initDatabase(":memory:");
  saveBalanceState(db, seed());
  writeVigilSubject(db, { subject_key: "state:escalation:default:other/repo#4", subject_kind: "state", vocab: "escalation", ref: "other/repo#4", value: "needs-principal", healthy: 0, goal_id: null, producer: "soma", stack: "default", run_kind: null, last_run_id: "run-1", last_ended_at: NOW, last_seen_at: NOW }, NOW);
  writeVigilSubject(db, { subject_key: "state:check:default:G1.sensor", subject_kind: "state", vocab: "check", ref: "G1.sensor", value: "regressed", healthy: 0, goal_id: "G1", producer: "soma", stack: "default", run_kind: null, last_run_id: "run-1", last_ended_at: NOW, last_seen_at: NOW }, NOW);
  options = { enabled: true, displayName: "Ada", topN: 5, rangerUrl: "", sources: [], areas: [{ id: "lab", label: "Lab", color: "", repos: [], goals: ["G1"], policy: "cloud" }] };
  runtime = { options, ledger: new HandledLedger() };
});
afterEach(() => { db.close(); });

describe("a development card that blocks a task", () => {
  it("offers the link action, and no crossing, before the principal links anything", async () => {
    const { escalation } = await cards();
    expect(escalation.lane).toBe("development");
    expect(escalation.more?.map((a) => a.id)).toEqual(["blocks.link"]);
    expect(escalation.crossesDay).toBeUndefined();
  });

  it("crosses into Day with the task's title and date once linked, and keeps lane development", async () => {
    const { escalation } = await cards();
    expect((await post({ action: "blocks.link", key: escalation.key, taskId: "dated" })).status).toBe(200);
    const linked = (await cards()).escalation;
    expect(linked.lane).toBe("development");
    expect(linked.crossesDay).toEqual({ task: { key: "dated", title: "Send the release note", dueDate: "2026-11-20" } });
    expect(linked.more?.map((a) => a.id)).toEqual(["blocks.unlink"]);
  });

  it("takes the date from the task at read time", async () => {
    const { escalation } = await cards();
    await post({ action: "blocks.link", key: escalation.key, taskId: "dated" });
    setTask("dated", (node) => { node.dueDate = "2026-11-25"; });
    expect((await cards()).escalation.crossesDay?.task.dueDate).toBe("2026-11-25");
  });

  it("does not cross while the linked task has no date, and crosses again when it gets one", async () => {
    const { escalation } = await cards();
    expect((await post({ action: "blocks.link", key: escalation.key, taskId: "undated" })).status).toBe(200);
    expect((await cards()).escalation.crossesDay).toBeUndefined();
    setTask("undated", (node) => { node.dueDate = "2026-11-21"; });
    expect((await cards()).escalation.crossesDay?.task.dueDate).toBe("2026-11-21");
  });

  it("does not cross when the linked task is gone or done, and still offers to remove the link", async () => {
    const { escalation } = await cards();
    await post({ action: "blocks.link", key: escalation.key, taskId: "dated" });
    setTask("dated", (node) => { node.done = true; });
    const done = (await cards()).escalation;
    expect(done.crossesDay).toBeUndefined();
    expect(done.more?.map((a) => a.id)).toEqual(["blocks.unlink"]);
    const state = loadBalanceState(db);
    if (!state) throw new Error("state missing");
    state.outline.children[0]!.children = [];
    saveBalanceState(db, state);
    expect((await cards()).escalation.crossesDay).toBeUndefined();
  });

  it("stops crossing when the principal removes the link", async () => {
    const { escalation } = await cards();
    await post({ action: "blocks.link", key: escalation.key, taskId: "dated" });
    expect((await post({ action: "blocks.unlink", key: escalation.key })).status).toBe(200);
    const after = (await cards()).escalation;
    expect(after.crossesDay).toBeUndefined();
    expect(after.more?.map((a) => a.id)).toEqual(["blocks.link"]);
    expect((await post({ action: "blocks.unlink", key: escalation.key })).status).toBe(404);
  });

  it("links one task per card: linking again replaces the task", async () => {
    const { escalation } = await cards();
    await post({ action: "blocks.link", key: escalation.key, taskId: "undated" });
    await post({ action: "blocks.link", key: escalation.key, taskId: "dated" });
    expect((await cards()).escalation.crossesDay?.task.key).toBe("dated");
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM desk_card_blocks").get()?.n).toBe(1);
  });

  it("refuses a personal card, a missing card, a missing task and a done task", async () => {
    const { escalation, sensor } = await cards();
    expect((await post({ action: "blocks.link", key: sensor.key, taskId: "dated" })).status).toBe(400);
    expect((await post({ action: "blocks.link", key: "escalation:nope", taskId: "dated" })).status).toBe(404);
    expect((await post({ action: "blocks.link", key: escalation.key, taskId: "missing" })).status).toBe(404);
    expect((await post({ action: "blocks.link", key: escalation.key, taskId: "finished" })).status).toBe(404);
    expect((await post({ action: "blocks.link", key: escalation.key })).status).toBe(400);
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM desk_card_blocks").get()?.n).toBe(0);
  });

  it("never offers the action or a crossing on a personal card", async () => {
    const { sensor } = await cards();
    expect(sensor.lane).toBe("personal");
    expect(sensor.more?.some((a) => a.id.startsWith("blocks.")) ?? false).toBe(false);
    expect(sensor.crossesDay).toBeUndefined();
  });
});

describe("a link outliving its card", () => {
  it("ends when the card is gone and its source read succeeded, so a later card with the same key does not cross", async () => {
    const { escalation } = await cards();
    await post({ action: "blocks.link", key: escalation.key, taskId: "dated" });
    escalate("resolved", 1);
    expect((await view()).items.some((i) => i.key === escalation.key)).toBe(false);
    expect(linkRows()).toBe(0);
    escalate("needs-principal", 0);
    const again = (await cards()).escalation;
    expect(again.crossesDay).toBeUndefined();
    expect(again.more?.map((a) => a.id)).toEqual(["blocks.link"]);
  });

  it("stays when the source could not be read", async () => {
    const { escalation } = await cards();
    await post({ action: "blocks.link", key: escalation.key, taskId: "dated" });
    expect((await view(false)).items.some((i) => i.key === escalation.key)).toBe(false);
    expect(linkRows()).toBe(1);
    expect((await cards()).escalation.crossesDay?.task.key).toBe("dated");
  });
});

describe("a crossing card in the personal Day", () => {
  const dayOf = async () => {
    const v = await view();
    return { v, day: selectItems(v, "all", new Set()).day };
  };

  it("stays out of the Day and its briefing while it crosses nothing", async () => {
    const { v, day } = await dayOf();
    expect(day.needsYou.some((i) => i.kind === "escalation")).toBe(false);
    expect(briefing(v, selectItems(v, "all", new Set()), null).lines.join(" ")).not.toContain("blocks");
  });

  it("enters the Day, and the written and spoken briefing name the blocked task and its date", async () => {
    const { escalation } = await cards();
    await post({ action: "blocks.link", key: escalation.key, taskId: "dated" });
    const { v, day } = await dayOf();
    expect(day.needsYou.some((i) => i.key === escalation.key)).toBe(true);
    const selection = selectItems(v, "all", new Set());
    expect(briefing(v, selection, null).lines.join(" ")).toContain("blocks “Send the release note”, due Friday 20 November.");
    expect(spokenBriefing(v, selection, null)).toContain("blocks “Send the release note”, due Friday 20 November.");
  });

  it("is named in the briefing even when it is cut into the rest", async () => {
    const { escalation } = await cards();
    await post({ action: "blocks.link", key: escalation.key, taskId: "dated" });
    const v = { ...(await view()), topN: 1 };
    const selection = selectItems(v, "all", new Set());
    expect(selection.day.needsYou.some((i) => i.key === escalation.key)).toBe(false);
    expect(selection.day.rest.some((i) => i.key === escalation.key)).toBe(true);
    expect(briefing(v, selection, null).lines.join(" ")).toContain("blocks “Send the release note”, due Friday 20 November.");
    expect(spokenBriefing(v, selection, null)).toContain("due Friday 20 November.");
  });

  it("leaves the Day again when the task loses its date or the link is removed", async () => {
    const { escalation } = await cards();
    await post({ action: "blocks.link", key: escalation.key, taskId: "dated" });
    setTask("dated", (node) => { delete node.dueDate; });
    expect((await dayOf()).day.needsYou.some((i) => i.key === escalation.key)).toBe(false);
    setTask("dated", (node) => { node.dueDate = "2026-11-20"; });
    await post({ action: "blocks.unlink", key: escalation.key });
    expect((await dayOf()).day.needsYou.some((i) => i.key === escalation.key)).toBe(false);
  });
});
