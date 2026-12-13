import { exercisePortfolioPlan } from "../fixtures/portfolio-plan";
import { expect, test } from "bun:test";
import { portfolioPlan, planRequest, evaluatePlan, planHandoff } from "../portfolio-plan";
import type { PlanObservation, PlanPeriod, PortfolioPlan } from "../../../../desk-api/wire/portfolio-plan";

const limits = { soft: 30, hard: 60 };
const allocation = {
  projectId: "P1", areaId: null, measure: "humanMinutes" as const, targetBps: 5000, driftBps: 100,
  limits: { humanMinutes: limits, agentMinutes: limits, costMinor: limits, attentionMinutes: limits },
};
const annual: PlanPeriod = {
  id: "year", parent: null, horizon: "annual", startAt: 1, endAt: 1000, reviewAt: 900,
  allocations: [allocation, { ...allocation, projectId: "P2" }], protected: [{ startAt: 100, endAt: 300 }],
};
const daily: PlanPeriod = {
  ...annual, id: "day", parent: "year", horizon: "daily", startAt: 80, endAt: 400, reviewAt: 120, protected: [],
};
const plan: PortfolioPlan = { version: 1, currency: "CHF", policyId: "trial", periods: [daily, annual] };
const work = new Map([["a", new Set(["P1", "P2"])], ["b", new Set(["P2"])]]);
const entry: PlanObservation = { id: "one", at: 99, workId: "a", currency: "CHF", humanMinutes: 60, attentionMinutes: 12 };

test("plan validates nesting, units, unique IDs and approval without activating enforcement", () => {
  expect(portfolioPlan.safeParse(plan).success).toBe(true);
  for (const change of [
    { parent: "unknown" }, { startAt: 0 }, { horizon: "mission" }, { reviewAt: 700 },
    { protected: [{ startAt: 95, endAt: 96 }, { startAt: 80, endAt: 404 }] },
    { id: "year" }, { allocations: [allocation, allocation] },
    { allocations: [allocation, { ...allocation, projectId: "P2", targetBps: 6000 }] },
    { allocations: [{ ...allocation, limits: { ...allocation.limits, agentMinutes: { soft: 1, hard: 0 } } }] },
  ]) {
    expect(portfolioPlan.safeParse({ ...plan, periods: [{ ...daily, ...change }, annual] }).success).toBe(false);
  }
  const approval = { expectedVersion: "a".repeat(64), action: { kind: "approve", plan } };
  expect(planRequest.safeParse(approval).success).toBe(false);
  expect(planRequest.safeParse({ ...approval, approved: true }).success).toBe(true);
  expect(planRequest.safeParse({ ...approval, approved: true, enforcement: true }).success).toBe(false);
});

test("shared observations count once, debt uses the latest reading, and missing cost stays unknown", () => {
  const observations = [entry, entry, { ...entry, id: "two", at: 125, humanMinutes: 0, attentionMinutes: 4 },
    { ...entry, id: "three", workId: "b", humanMinutes: 30, attentionMinutes: 1 }];
  const result = evaluatePlan(plan, work, observations, 150);
  expect(result.periods[0]).toMatchObject({
    active: true, protectedTime: true, reviewDue: true, totals: { humanMinutes: 90, attentionMinutes: 5, costMinor: null },
  });
  expect(result.rows[0]).toMatchObject({
    actualBps: 6667, driftBps: 1667, driftAlert: true,
    pressures: { humanMinutes: "hard", costMinor: "unknown" },
  });
  expect(result.rows[1]?.used.humanMinutes).toBe(90);
  expect(evaluatePlan(plan, work, [], 300).periods[0]?.protectedTime).toBe(false);
  expect(() => evaluatePlan(plan, work, [entry, { ...entry, humanMinutes: 12 }], 150)).toThrow();
});

test("handoff keeps ancestor limits, selects one priority per project and expires at protected boundaries", () => {
  const preview = (at: number) => planHandoff(plan, evaluatePlan(plan, work, [entry], at), work, "approval", at);
  expect(preview(99)?.expiresAt).toBe(100);
  const current = preview(100);
  expect(current?.expiresAt).toBe(300);
  expect(current?.entries.map(row => [row.priority, row.preview.periodId, row.preview.protectedTime])).toEqual([
    [true, "day", true], [true, "day", true], [false, "year", true], [false, "year", true],
  ]);
  expect(current?.entries[2]?.preview.budgets.humanMinutes.used).toBe(60);
  expect(current?.entries[1]?.workIds).toEqual(["a", "b"]);
  expect(preview(400)?.entries.map(row => row.priority)).toEqual([true, true]);
  expect(preview(1000)).toBeNull();
});

test("Desk compares without writes and binds approval and observation to versioned private work", exercisePortfolioPlan);

test("handoff identifies each target measure and preserves ordered shared work across periods", () => {
  const mixed = { ...plan, periods: plan.periods.map(period => structuredClone(period)) };
  mixed.periods[0]!.allocations[0]!.measure = "outcomes";
  mixed.periods[1]!.allocations[0]!.measure = "costMinor";
  const reversed = new Map([...work].reverse());
  const result = planHandoff(mixed, evaluatePlan(mixed, reversed, [entry], 100), reversed, "approval", 100);
  expect(result?.entries.filter(row => row.preview.projectId === "P1").map(row => row.preview.measure))
    .toEqual(["outcomes", "costMinor"]);
  expect(result?.entries.filter(row => row.preview.projectId === "P2").map(row => row.workIds))
    .toEqual([["a", "b"], ["a", "b"]]);
});
