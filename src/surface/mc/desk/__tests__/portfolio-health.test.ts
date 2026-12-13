import { expect, test } from "bun:test";
import type { WallCatalog } from "../../../../desk-api";
import { portfolioHealth } from "../portfolio-health-view";
import { discoveryState } from "../portfolio-discovery";
import { healthPreference, healthLog, healthSnapshot, healthView, recordHealth } from "../portfolio-health";

const day = 86_400_000;
const start = Date.UTC(2026, 0, 1);
const id = "P1";
const thresholds = { maxIdleDays: 2, maxBlockers: 1, graceDays: 0, minimumProgress: 0.8, minimumGoalShare: 1 };
const preference = { project: id, thresholds, milestoneDueAt: start + day, blockers: 0, lastActivityAt: start };
const witness = { id, lifecycle: "active", goalShare: null, membership: "c".repeat(64), progress: 0.5, preference };
const scope = "a".repeat(64);
const snapshot = (at: number, values = {}) => healthSnapshot(scope, at, [{ ...witness, ...values }]);
const empty = () => healthLog.parse({ frames: [], preferences: [preference] });
const event = () => ({ kind: "refresh" as const, requestId: crypto.randomUUID() });

test("each threshold has explicit evidence, including unknown goals and a missed milestone", () => {
  const current = snapshot(start + 3 * day, { preference: { ...preference, blockers: 3 } });
  const row = healthView(empty(), current, 1).current[0];
  expect(row?.status).toBe("off-track");
  expect(row?.signals.map(item => [item.kind, item.status, item.value, item.threshold])).toEqual([
    ["progress", "at-risk", 0.5, 0.8],
    ["activity", "at-risk", 3, 2],
    ["blockers", "at-risk", 3, 1],
    ["milestone", "off-track", 2, 0],
    ["goals", "unknown", null, 1],
  ]);
  expect(healthView(empty(), snapshot(start, { progress: 1 }), 1).current[0]?.status).toBe("unknown");
  expect(healthView(empty(), snapshot(start, { progress: 1, goalShare: 1 }), 1).current[0]?.status).toBe("on-track");
  expect(healthView(empty(), snapshot(start, { progress: 1, goalShare: 0 }), 1).current[0]?.status).toBe("at-risk");
  expect(healthPreference.safeParse({ ...preference, thresholds: { ...thresholds, minimumProgress: 2 } }).success).toBe(false);
});

test("comparison uses the latest observations on the chosen UTC days and suppresses revoked history", () => {
  const log = empty();
  recordHealth(log, snapshot(start), event());
  recordHealth(log, snapshot(start + 1, { progress: 0.25 }), event());
  const latest = snapshot(start + day + 1, { progress: 1, membership: "b".repeat(64) });
  recordHealth(log, latest, event());
  const review = healthView(log, latest, 1);
  expect(review.events.at(-1)?.membershipChanged).toEqual([id]);
  expect(review.comparison).toEqual({ from: start + 1, to: latest.at, changes: [{ id, before: "at-risk", after: "off-track", delta: 0.75 }] });
  expect(healthView(log, latest, 7).comparison).toBeNull();
  expect(healthView(log, { ...latest, scope: "d".repeat(64) }, 1)).toMatchObject({ events: [], history: [], comparison: null });
  expect(healthView(log, snapshot(start), 1).history).toHaveLength(1);
});

test("retained frames stay bounded and replay never upgrades unknown progress", () => {
  const log = empty();
  for (let i = 0; i < 95; i++) recordHealth(log, snapshot(start + day * i, { progress: null }), event());
  const result = healthView(log, snapshot(start + day * 95), 1);
  expect(result.history).toHaveLength(90);
  expect(result.comparison?.changes[0]?.delta).toBeNull();
  expect(healthLog.safeParse(log).success).toBe(true);
});

test("partial sources cannot imply completion and only fresh measurements with approved matching units are evidence", () => {
  const projects = [{
    id, title: "Site", lifecycle: "active" as const, parent: null, contributesTo: [],
    addGoals: ["G1"], excludeGoals: [], effectiveGoals: ["G1"],
  }];
  const state = discoveryState.parse({
    health: empty(), sources: [{
      source: "desk", stamp: "scope", observedAt: start, cursor: "next", partial: false, rows: [
        { key: "1", title: "Article", completed: true, labels: [], paths: [], parent: null },
      ],
    }], rules: [{ source: "desk", project: id }], overrides: [], decisions: [],
  });
  const measurement = "ready";
  const catalog: WallCatalog = {
    version: "v1", revision: 1, assignments: [], memberships: [], publications: [], links: [],
    records: [{ id: "G1", title: "Write", kind: "goal", source: "soma", lifecycle: "active", share: [] }],
    coverage: { goals: "ready", missions: "ready", projects: "ready" },
    history: [{ id: "G1", input: { type: "metric", direction: "higher", measurement, sensor: { name: "feed", freshHours: 1 } } }],
  };
  const read = (at = start) => portfolioHealth({ projects, catalog, days: 1 }, state, at);
  const goal = (at = start) => read(at).current[0]?.signals.find(signal => signal.kind === "goals");
  expect(read().rollups).toBeNull();
  expect(read().current[0]?.progress).toBeNull();
  state.sources[0]!.cursor = null;
  expect(read().current[0]?.progress).toBe(1);
  expect(goal()?.status).toBe("unknown");
  const at = new Date(start).toISOString();
  catalog.history.push({ id: "G1", input: { type: "sample", at, unit: "items", measurement, value: 1 } });
  expect(goal()?.status).toBe("unknown");
  catalog.history.push({ id: "G1", input: { type: "rule", measurement, confirmed: true,
    rule: { id: "warning", unit: "items", threshold: 2, tolerance: 0, graceHours: 0, signal: "at-risk" } } });
  expect(goal()).toMatchObject({ status: "at-risk", value: 0 });
  expect(goal(start + day)?.status).toBe("unknown");
  catalog.history.push({ id: "G1", input: { type: "availability", measurement, at, available: false } });
  expect(goal()?.status).toBe("unknown");
});
