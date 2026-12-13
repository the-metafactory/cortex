import { expect, test } from "bun:test";
import type { PortfolioPlan, PortfolioPlanRequest } from "../../../../desk-api/wire/portfolio-plan";
import { initDatabase } from "../../db/init";
import { seedDiscoveryTask } from "../fixtures/wall-catalog";
import { discoveryView, submitDiscovery } from "../portfolio-discovery-store";
import { portfolioPlanning, releasedPlanAttention } from "../portfolio-plan-store";

const context: Parameters<typeof portfolioPlanning>[1] = {
  principal: "operator", desk: { enabled: true, projectEdits: true, catalogHome: "/test/plans", displayName: "",
    topN: 5, rangerUrl: "", areas: [{ id: "demo", label: "Demo", color: "blue", repos: [], goals: [] }], sources: [] },
  projects: [{ id: "P1", title: "Draft", lifecycle: "active", parent: null, contributesTo: [],
    addGoals: [], excludeGoals: [], effectiveGoals: [] }],
};
const limit = { soft: 20, hard: 40 };
const plan: PortfolioPlan = {
  version: 1, policyId: "pilot", currency: "CHF", periods: [{
    id: "week", horizon: "weekly", parent: null, startAt: 20, endAt: 5000, reviewAt: 200, protected: [],
    allocations: [{ projectId: "P1", areaId: null, measure: "humanMinutes", targetBps: 8000, driftBps: 100,
      limits: { humanMinutes: limit, agentMinutes: limit, costMinor: limit, attentionMinutes: limit } }],
  }],
};
type Db = ReturnType<typeof initDatabase>;
type Input = NonNullable<Parameters<typeof portfolioPlanning>[3]>;
type Action = Extract<PortfolioPlanRequest, { approved: true }>["action"];
const now = 2500;

async function prepare(db: Db) {
  seedDiscoveryTask(db);
  const discovery = () => discoveryView(db, context);
  for (const action of [{ kind: "refresh", desk: true, repositories: [] as string[] },
    { kind: "rule", rule: { project: "P1", source: "desk" }, enabled: true }] as const) {
    await submitDiscovery(db, context, { expectedVersion: discovery().discovery.version, approved: true, action },
      crypto.randomUUID(), now, () => { throw new Error("Unexpected remote read"); });
  }
  const workId = discovery().work?.[0]?.id;
  if (!workId) throw new Error("No work");
  function read(input?: Input) {
    const result = portfolioPlanning(db, context, now, input);
    if ("error" in result) throw new Error(result.error);
    return result;
  }
  const input = (action: Action, expectedVersion = read().version): Input =>
    ({ requestId: crypto.randomUUID(), edit: { expectedVersion, approved: true, action } });
  const observe = (id: string, at: number, attentionMinutes?: number): Action => ({
    kind: "observe", observation: { workId, id, at, currency: "CHF", humanMinutes: 1, attentionMinutes },
  });
  return { read, input, observe, workId };
}

test("planning rolls history while keeping approval, exact replays, observations and scoped attention", async () => {
  using db = initDatabase(":memory:");
  const { read, input, observe, workId } = await prepare(db);
  const approved = input({ kind: "approve", plan });
  const first = read(approved);
  const original = input(observe("initial", 2, 8), first.version);
  let result = read(original);
  for (let i = 0; i < 1025; i++) {
    result = read(input(observe("sample-" + String(i), 100 + i), result.version));
  }
  expect(result.approvals).toHaveLength(1024);
  expect(result.approvals[0]?.subject).toBe("sample-1");
  expect(result.handoff?.entries[0]?.approvalId).toBe(approved.requestId);
  expect(result.actuals?.rows[0]?.used).toMatchObject({ humanMinutes: 1025, attentionMinutes: 8 });
  for (const request of [approved, original]) {
    const replay = read(request);
    expect(replay.version).toBe(result.version);
    expect(replay.receipt).toEqual({ requestId: request.requestId, replayed: true, at: now });
    expect(replay.approvals).toHaveLength(1024);
    expect(replay.approvals[0]?.requestId).toBe(request.requestId);
  }
  expect(read()).toEqual({ ...result, receipt: undefined });
  expect(() => read({ ...original, requestId: approved.requestId })).toThrow("conflict");
  expect(() => read(input(observe("initial", 1200)))).toThrow("conflict");
  expect(() => read(input(observe("other", 2, 9)))).toThrow("conflict");
  const attention = () => releasedPlanAttention(db, context, now)("P1", new Set([workId]));
  expect(attention()).toBe(8);
  read(input(observe("clear", 1150, 0)));
  expect(attention()).toBe(0);
  const update = input({ kind: "approve", plan: { ...plan, policyId: "new" } });
  expect(read(update).handoff?.entries[0]?.approvalId).toBe(update.requestId);
  expect(read(approved).handoff?.entries[0]?.approvalId).toBe(update.requestId);
  for (const other of [{ ...context, principal: "other" }, { ...context, desk: { ...context.desk, catalogHome: "/test/other" } }]) {
    expect(portfolioPlanning(db, other, now)).toMatchObject({ approved: null, approvals: [], handoff: null });
    expect(portfolioPlanning(db, other, now, approved)).toEqual({ error: "conflict" });
    expect(releasedPlanAttention(db, other, now)("P1", new Set([workId]))).toBeNull();
  }
}, 30000);

test("receipt failure rolls back both plan and evidence mutations", async () => {
  using db = initDatabase(":memory:");
  const { input, read, observe } = await prepare(db);
  for (const action of [{ kind: "approve" as const, plan }, observe("sample", 100, 3)]) {
    const before = read();
    const request = input(action);
    db.run("CREATE TRIGGER fail_receipt BEFORE INSERT ON desk_portfolio_plan_receipts BEGIN SELECT RAISE(ABORT, 'failed receipt'); END");
    expect(() => read(request)).toThrow("failed receipt");
    expect(read()).toEqual(before);
    db.run("DROP TRIGGER fail_receipt");
    expect(read(request).receipt?.replayed).toBe(false);
  }
  expect(read().actuals?.rows[0]?.used.humanMinutes).toBe(1);
});
