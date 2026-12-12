import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { cp } from "node:fs/promises";
import { projectChange, publishChange } from "../fixtures/wall-catalog";
import { at, clock, metric, readingFixture, rule, sample } from "../fixtures/wall-readings";
import { projectWallCatalog } from "../wall-catalog";
import { unregistered } from "../fixtures/wall-audience";

let rig: Awaited<ReturnType<typeof readingFixture>>;
beforeEach(async () => { rig = await readingFixture(); });
afterEach(async () => { await rig.close(); });

test("calendar defaults clamp month ends, one-offs are consumed only by actual reviews", async () => {
  await rig.edit(projectChange("P1"));
  for (const id of ["P1", "M1", "G1"]) await rig.observe({ type: "review", at: "2024-01-31T10:00:00Z" }, id);
  const record = (id: string) => rig.snapshot().records.find(row => row.id === id);
  expect(record("P1")?.nextReview).toBe("2024-02-07");
  expect(record("M1")?.nextReview).toBe("2024-04-30");
  expect(record("G1")).toMatchObject({ nextReview: "2024-02-29", overdue: true, lifecycle: "active" });
  await rig.observe({ type: "schedule", cadence: "weekly", once: "2024-03-03" });
  await rig.observe(metric);
  await rig.observe(sample(1, 12));
  expect(record("G1")).toMatchObject({ nextReview: "2024-03-03", overdue: false });
  await rig.observe({ type: "review", at: at(24) });
  expect(record("G1")).toMatchObject({ lastReview: at(24), nextReview: "2024-03-09" });
  await rig.observe({ type: "assessment", status: "off-track", at: at(0) }, "M2");
  expect(record("M2")).toMatchObject({ assessment: "off-track", cadence: "quarterly", overdue: false });
  expect(record("M2")?.nextReview).toBeUndefined();
});

test("manual and sensor readings coexist, units and period constrain history", async () => {
  await rig.observe(metric);
  const manual = { type: "metric", measurement: "score", direction: "higher" };
  await rig.observe(manual);
  expect(rig.snapshot().measurements.map(row => "state" in row && row.state)).toEqual(["never-measured", "never-measured"]);
  for (const hours of [0, 168, 744]) await rig.observe({ ...sample(hours, 800 - hours, "points"), measurement: "score" });
  const second = (period?: string) => rig.snapshot(period).measurements[1];
  expect(second()).toMatchObject({ source: "manual", state: "fresh", trend: "insufficient-history" });
  expect(second("previous-week")).toMatchObject({ trend: "improving", delta: 168 });
  expect(second("previous-month")).toMatchObject({ trend: "improving", delta: 744 });
  await rig.observe({ ...manual, baselineAt: at(168) });
  expect(second()).toMatchObject({ delta: 168, baseline: { at: at(168), unit: "points" } });
  await rig.observe(sample(169, 400, "seconds"));
  await rig.observe(sample(1, 12));
  expect(rig.fresh().trend).toBe("insufficient-history");
  expect(JSON.stringify(rig.snapshot())).not.toMatch(/percent|progress/);
});

test("sensor failure retains the timestamp, recovery still honors age and goal override", async () => {
  await rig.observe(metric);
  await rig.observe(sample(2, 5));
  const availability = { type: "availability", measurement: "latency", available: false, at: at(1) };
  expect(rig.fresh().state).toBe("fresh");
  await rig.observe(availability);
  expect(rig.snapshot().measurements[0]).toMatchObject({ state: "unavailable", last: { at: at(2), value: 5 } });
  expect(rig.snapshot().coverage.measurements).toBe("partial");
  await rig.observe({ ...availability, available: true, at: at(0) });
  expect(rig.snapshot("baseline", clock + 1).measurements[0]).toMatchObject({ state: "stale" });
  await rig.observe({ ...metric, sensor: { name: "service", freshHours: 1 } });
  expect(rig.snapshot().measurements[0]).toMatchObject({ state: "stale" });
});

test("tolerance, continuous grace, approval and direction gate signals independently", async () => {
  await rig.observe(metric);
  await rig.observe(rule);
  await rig.observe({ type: "assessment", status: "on-track", at: at(2) });
  await rig.observe(sample(4, 14));
  await rig.observe(sample(2, 11));

  expect(rig.fresh().signal).toBeUndefined();
  await rig.observe(sample(0, 12));
  expect(rig.fresh().signal).toBeUndefined();
  await rig.observe(sample(1, 12));
  expect(rig.fresh()).toMatchObject({ discrepancy: true, signal: "at-risk", ruleId: "rule1" });
  expect(rig.snapshot().rules[0]).toMatchObject({ approved: true, condition: "Above 11 min", graceHours: 1 });
  expect(rig.snapshot("baseline", clock + 7200001).rules).toEqual([]);
  await rig.observe({ ...metric, direction: "higher" });
  expect(rig.fresh().signal).toBeUndefined();
  await rig.observe({ ...rule, rule: { ...rule.rule, id: "low", threshold: 14 } });
  expect(rig.snapshot().rules[0]?.condition).toBe("Below 13 min");
  await rig.observe({ ...rule, rule: null });
  expect(rig.snapshot().rules).toEqual([]);
});

test("reject unauthorized, malformed, unconfirmed, orphaned and ambiguous history", async () => {
  const send = (input: unknown, id = "G1", headers = {}) => rig.request({
    expectedVersion: rig.current().version, change: { op: "observe", id, input },
  }, headers);
  expect((await send(metric, "G1", { authorization: "Bearer wall1_example" })).status).toBe(403);
  expect((await send(sample(0, 1))).status).toBe(409);
  for (const id of ["M1", "G2"]) expect((await send(metric, id)).status).toBe(409);
  await rig.observe(metric);
  await rig.observe(sample(0, 12));
  for (const invalid of [sample(0, 13), { ...metric, sensor: undefined }, { type: "review", at: "2999-01-01T00:00:00Z" }]) {
    expect((await send(invalid)).status).toBe(409);
  }
  for (const invalid of [{ ...rule, confirmed: false }, { ...metric, share: ["office"] }, { ...rule, rule: { ...rule.rule, tolerance: -1 } }]) {
    expect((await send(invalid)).status).toBe(400);
  }
  expect(await rig.view()).toEqual(rig.current());
});

test("publishing a goal grants no access to history or derived facts, even after restart and home changes", async () => {
  await rig.edit({ ...publishChange("G1"), share: ["office", "public"] });
  const office = () => rig.snapshot("baseline", clock, "office");
  const publicView = () => projectWallCatalog(unregistered, rig.current(), clock);
  const before = [office(), publicView()];
  await rig.observe(metric);
  await rig.observe(rule);
  await rig.observe(sample(1, 12));
  await rig.observe({ type: "review", at: at(2) });
  await rig.observe({ type: "assessment", status: "on-track", at: at(2) });
  expect([office(), publicView()]).toEqual(before);
  expect(projectWallCatalog(unregistered, rig.current(), clock, "arbitrary")).toBeNull();
  const copy = rig.home + "-other";
  await cp(rig.home, copy, { recursive: true });
  rig.restart(undefined, copy);
  expect((await rig.view()).history).toEqual([]);
  rig.restart();
  expect(await rig.view()).toEqual(rig.current());
});

test("an outage interrupts grace and distant samples cannot fill a previous period", async () => {
  await rig.observe({ ...metric, sensor: { name: "service", freshHours: 6 } });
  await rig.observe({ ...rule, rule: { ...rule.rule, graceHours: 2 } });
  await rig.observe(sample(6000, 5));
  const status = { type: "availability", measurement: "latency" };
  await rig.observe({ ...status, available: false, at: at(4) });
  await rig.observe(sample(3, 14));
  await rig.observe({ ...status, available: true, at: at(1) });
  expect(rig.fresh().signal).toBeUndefined();
  for (const period of ["previous-week", "previous-month"]) {
    expect(rig.snapshot(period).measurements[0]).toMatchObject({ trend: "insufficient-history" });
  }
  await rig.observe(sample(1, 14));
  expect(rig.snapshot("baseline", clock + 3600000).rules).toHaveLength(1);
  await rig.answer({});
  const offline = projectWallCatalog(unregistered, await rig.view(), clock);
  expect(offline?.coverage.measurements).toBe("unavailable");
});

test("explicit measurement membership needs a released goal and reveals only a fixed mask", async () => {
  const membership = { op: "publish-metric", id: "latency", goal: "G1", share: ["office"] };
  const send = (change: unknown, headers = {}) => rig.request({ expectedVersion: rig.current().version, change }, headers);
  expect((await send(membership)).status).toBe(409);
  await rig.observe(metric);
  expect((await send(membership, { cookie: "__Host-cortex-wall=wall1_example" })).status).toBe(403);
  expect((await send({ ...membership, goal: "M1" })).status).toBe(409);
  await rig.edit(membership);
  const office = () => rig.snapshot("baseline", clock, "office");
  expect(office().measurements).toEqual([]);
  await rig.edit({ ...publishChange("G1"), share: ["office", "public"] });
  const released = office();
  expect(released.measurements).toEqual([{ id: "latency", goal: "G1", masked: true }]);
  expect(projectWallCatalog(unregistered, rig.current(), clock)?.measurements).toEqual([]);
  await rig.observe(rule);
  await rig.observe(sample(1, 12));
  await rig.observe({ type: "availability", measurement: "latency", available: false, at: at(0) });
  expect(office()).toEqual(released);
  await rig.edit({ ...membership, share: [] });
  expect(office().measurements).toEqual([]);
});

test("thresholds compare the exact decimal boundary and the adjacent breach in each direction", async () => {
  for (const [direction, threshold, boundary, breach, age] of [
    ["lower", 0.7, 0.8, 0.8 + Number.EPSILON / 2, 3],
    ["higher", 0.4, 0.3, 0.3 - Number.EPSILON / 4, 1],
  ] as const) {
    await rig.observe({ ...metric, direction, sensor: { name: "service", freshHours: 5 } });
    await rig.observe({ ...rule, rule: { ...rule.rule, id: direction, threshold, tolerance: 0.1, graceHours: 0 } });
    await rig.observe(sample(age, boundary));
    expect(rig.fresh().signal).toBeUndefined();
    await rig.observe(sample(age - 1, breach));
    expect(rig.fresh().signal).toBe("at-risk");
    expect(rig.snapshot().rules[0]?.condition).toBe((direction === "lower" ? "Above " : "Below ") + String(boundary) + " min");
  }
});

test("outage and recovery are independent of a missing first measurement", async () => {
  await rig.observe(metric);
  const availability = { type: "availability", measurement: "latency" };
  await rig.observe({ ...availability, available: false, at: at(1) });
  expect(rig.snapshot().measurements[0]).toMatchObject({ state: "never-measured", available: false });
  expect(rig.snapshot().coverage.measurements).toBe("partial");
  await rig.observe({ ...availability, available: true, at: at(0) });
  expect(rig.snapshot().measurements[0]).toMatchObject({ state: "never-measured", available: true });
  expect(rig.snapshot().coverage.measurements).toBe("ready");
});

test("observations append separately from the rollback-compatible registry and share its edit revision", async () => {
  await rig.edit(projectChange("P1"));
  await rig.edit(publishChange("G1"));
  await rig.observe({ type: "review", at: at(1) }, "P1");
  await rig.observe(metric);
  const stale = rig.current().version;
  using db = new Database(join(rig.root, "mc.db"));
  const registry = () => {
    const row = db.query<{ body: string }, []>("SELECT body FROM wall_catalog").get();
    return JSON.parse(row?.body ?? "null") as { revision: number; sources: Record<string, unknown> };
  };
  const initial = registry();
  expect(Object.keys(initial).sort()).toEqual(["projects", "revision", "sources"]);
  expect(Object.values(initial.sources)).toEqual([{ assignments: [], publications: [expect.anything()] }]);
  db.run("CREATE TRIGGER no_update BEFORE UPDATE ON wall_observations BEGIN SELECT RAISE(ABORT, 'update'); END");
  db.run("CREATE TRIGGER no_delete BEFORE DELETE ON wall_observations BEGIN SELECT RAISE(ABORT, 'delete'); END");
  await rig.observe(sample(1, 12));
  await rig.edit({ op: "publish-metric", id: "latency", goal: "G1", share: ["office"] });
  expect(registry()).toEqual({ ...initial, revision: initial.revision + 2 });
  expect((await rig.request({ expectedVersion: stale, change: projectChange("P2") })).status).toBe(409);
  expect(db.query("SELECT revision FROM wall_observations ORDER BY revision").all()).toEqual([
    { revision: 3 }, { revision: 4 }, { revision: 5 },
  ]);
  const copy = rig.home + "-copy";
  await cp(rig.home, copy, { recursive: true });
  rig.restart(undefined, copy);
  const other = await rig.view();
  expect(other.history.map(row => row.id)).toEqual(["P1"]);
  expect(other.memberships).toEqual([]);
  expect((await rig.request({ expectedVersion: other.version, change: { op: "delete", id: "P1" } })).status).toBe(409);
  rig.restart();
  expect(await rig.view()).toEqual(rig.current());
});

test("stale catalog edits return a conflict before reading observation history", async () => {
  const stale = rig.current().version;
  await rig.observe(metric);
  using db = new Database(join(rig.root, "mc.db"));
  db.run("UPDATE wall_observations SET input = 'invalid'");
  const submit = (expectedVersion: string) => rig.request({ expectedVersion, change: projectChange("P1") });
  expect((await submit(stale)).status).toBe(409);
  expect((await submit(rig.current().version)).status).toBe(503);
});
