import { loadBalanceState, saveBalanceState } from "../balance-store";
import { releasedPlanAttention } from "../portfolio-plan-store";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { DESK_DISCOVERY_PATH, DESK_PORTFOLIO_PLAN_PATH } from "../../../../desk-api/routes";
import type { PortfolioDiscoveryResponse, PortfolioPlan, PortfolioPlanResponse, WallCatalog } from "../../../../desk-api";
import { catalogFixture, seedDiscoveryTask } from "./wall-catalog";

export async function enablePlanning(fixture: Awaited<ReturnType<typeof catalogFixture>>) {
  const project = "P1";
  const projects = [{ id: project, title: "Demo", lifecycle: "active", parent: null, contributesTo: [],
    addGoals: [], excludeGoals: [], effectiveGoals: [] }];
  await writeFile(fixture.home + "/snapshot", JSON.stringify({ version: 1, projects, status: "ready", revision: "d".repeat(64) }));
  await writeFile(fixture.somaBin, `#!/bin/sh
case "$2" in
catalog) cat "$5/response";;
project-edit) cat "$5/snapshot";;
*) exit 2;;
esac
`);
  fixture.restart(undefined, fixture.home, true);
  return project;
}

export async function exercisePortfolioPlan() {
  const fixture = await catalogFixture();
  try {
    const call = (body?: unknown, requestId = crypto.randomUUID(), path: string = DESK_PORTFOLIO_PLAN_PATH) =>
      fetch(new URL(path, fixture.projectsUrl()), {
        method: body ? "POST" : "GET", body: JSON.stringify(body),
        headers: { "content-type": "application/json", "X-Request-Id": requestId },
      });
    const read = async (body?: unknown, requestId?: ReturnType<typeof crypto.randomUUID>) => {
      const res = await call(body, requestId);
      assert.equal(res.status, 200, await res.clone().text());
      return await res.json() as PortfolioPlanResponse;
    };
    assert.equal((await call()).status, 403);
    const project = await enablePlanning(fixture);
    seedDiscoveryTask(fixture.database());
    const catalog = await fixture.request(undefined, { "X-Desk-Portfolio": "1", "X-Desk-Discovery": "1" });
    const { portfolio } = await catalog.json() as WallCatalog;
    assert(portfolio?.discovery);
    let version = portfolio.discovery.version;
    let workId;
    for (const action of [{ kind: "refresh", desk: true, repositories: [] }, { kind: "rule", rule: { project, source: "desk" }, enabled: true }]) {
      const result = await call({ expectedVersion: version, approved: true, action }, undefined, DESK_DISCOVERY_PATH);
      assert.equal(result.status, 200);
      const body = await result.json() as PortfolioDiscoveryResponse;
      version = body.discovery.version;
      workId = body.work?.[0]?.id;
    }
    assert(workId);
    const before = await read();
    assert.equal(before.balance?.[0]?.targetShare, 1);
    const now = Date.now();
    const limit = { soft: 10, hard: 20 };
    const plan: PortfolioPlan = {
      version: 1, currency: "CHF", policyId: "example", periods: [{
        id: "today", horizon: "daily", parent: null, startAt: now - 60000, endAt: now + 60000,
        reviewAt: now, protected: [], allocations: [{
          projectId: project, measure: "humanMinutes", areaId: "area:demo", targetBps: 6000, driftBps: 200,
          limits: { humanMinutes: limit, agentMinutes: limit, costMinor: limit, attentionMinutes: limit },
        }],
      }],
    };
    const observe = { expectedVersion: before.version, approved: true, action: { kind: "observe",
      observation: { id: "record", currency: "CHF", workId, at: now, humanMinutes: 12, attentionMinutes: 2 } } };
    const observed = await read(observe);
    assert.equal(observed.handoff, null);
    assert.equal((await call({ ...observe, expectedVersion: observed.version })).status, 409);
    const approval = { expectedVersion: observed.version, action: { kind: "approve", plan } };
    assert.equal((await call(approval)).status, 400);
    const requestId = crypto.randomUUID();
    const approved = { ...approval, approved: true };
    assert.equal((await call(approved, "00000000-0000-0000-0000-000000000000")).status, 400);
    const saved = await read(approved, requestId);
    assert.equal(saved.handoff?.entries[0]?.approvalId, requestId);
    assert.equal(saved.handoff.entries[0].preview.measure, "humanMinutes");
    assert.equal(saved.enforcement, false);
    assert.equal(saved.actuals?.rows[0]?.used.costMinor, null);
    assert.equal(saved.actuals.rows[0].used.humanMinutes, 12);
    assert.deepEqual(saved.balance, before.balance);
    const released = releasedPlanAttention(fixture.database(), {
      principal: "owner@example.invalid", projects: portfolio.projects, desk: {
        enabled: true, projectEdits: true, catalogHome: fixture.home, displayName: "", topN: 5, rangerUrl: "", areas: [], sources: [],
      },
    }, now);
    assert.equal(released(project, new Set([workId])), 2);
    assert.equal(released("P2", new Set([workId])), null);
    assert.equal(released(project, new Set(["unreleased"])), null);
    assert.equal((await call(approved)).status, 409);
    assert.equal((await read(approved, requestId)).receipt?.replayed, true);
    assert.equal((await call(observe, requestId)).status, 409);
    const alternative = structuredClone(plan);
    const row = alternative.periods[0]?.allocations[0];
    assert(row);
    row.targetBps = 8000;
    const compare = { expectedVersion: saved.version, action: { kind: "compare", plan: alternative } };
    const comparison = await read(compare);
    assert.equal(comparison.comparison?.rows[0]?.driftBps, 2000);
    assert.equal(comparison.handoff?.entries[0]?.preview.targetBps, 6000);
    row.areaId = "unknown";
    assert.equal((await call(compare)).status, 400);
    fixture.restart(undefined, fixture.home, true);
    const after = await read();
    assert.equal(after.version, saved.version);
    assert.deepEqual(after.approved, plan);
    assert.equal(after.scenario, null);
    const display = await fetch(new URL(DESK_PORTFOLIO_PLAN_PATH, fixture.projectsUrl()), { headers: { cookie: "__Host-cortex-wall=display" } });
    assert.equal(display.status, 403);
    const db = fixture.database();
    const balance = loadBalanceState(db);
    const area = balance?.outline.children[0];
    assert(balance && area);
    area.children = [{ id: "folder", title: "Film/TV", ordering: "parallel", weight: 50, children: area.children }];
    saveBalanceState(db, balance);
    const partial = await call({ expectedVersion: version, approved: true,
      action: { kind: "refresh", desk: true, repositories: [] } }, undefined, DESK_DISCOVERY_PATH);
    assert.equal(partial.status, 200);
    const discovery = await partial.json() as PortfolioDiscoveryResponse;
    assert.equal(discovery.discovery.sources[0]?.status, "partial");
    assert.equal(discovery.work?.[0]?.id, workId);
    assert.equal((await read()).handoff, null);
    assert.equal((await read(approved, requestId)).handoff, null);
  } finally {
    await fixture.close();
  }
}
