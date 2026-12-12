import assert from "node:assert/strict";
import type { WallCatalog, WallObservation } from "../src/desk-api/generated/desk-api";
import { at, clock, metric, readingFixture, rule, sample } from "../src/surface/mc/desk/fixtures/wall-readings";

const rig = await readingFixture();
try {
  for (const input of [
    { type: "review", at: "2024-01-31T00:00:00Z" }, { type: "assessment", status: "on-track", at: at(2) },
    metric, rule, sample(1, 12),
  ]) await rig.observe(input);

  assert.equal(rig.fresh().trend, "insufficient-history");
  await rig.observe(sample(169, 10));
  const result = rig.snapshot();
  const goal = result.records.find(record => record.id === "G1");
  assert.equal(goal?.assessment, "on-track");
  assert.equal(goal?.nextReview, "2024-02-29");
  assert.equal(goal?.overdue, true);
  assert.equal(rig.fresh().trend, "worsening");
  assert.equal(rig.fresh().discrepancy, true);
  assert.equal(result.rules[0]?.condition, "Above 11 min");
  const expired = rig.snapshot("baseline", clock + 3600001).measurements[0];
  assert(expired && "state" in expired && expired.state === "stale");
  assert.equal(expired?.last?.at, at(1));
  await rig.observe(sample(0, 720, "seconds"));
  assert.equal(rig.fresh().trend, "insufficient-history");
  assert.equal(rig.fresh().signal, undefined);
  rig.restart();
  assert.deepEqual(await rig.view(), rig.current());
  const manage = async (body?: unknown) => {
    const response = await rig.request(body, { "X-Desk-Wall-Reviews": "1" });
    assert.equal(response.status, 200);
    return await response.json() as WallCatalog;
  };
  let catalog = await manage();
  assert.equal(catalog.version, rig.current().version);
  assert.equal(catalog.reviewSchedules?.find(row => row.id === "G1")?.nextReview, "2024-02-29");
  const observe = async (input: WallObservation) => {
    catalog = await manage({ expectedVersion: catalog.version, change: { op: "observe", id: "G1", input } });
    const schedule = catalog.reviewSchedules?.find(row => row.id === "G1");
    assert.ok(schedule);
    return schedule;
  };
  const once = "2099-03-01";
  const pending = await observe({ type: "schedule", once });
  assert.equal(pending.once, once);
  assert.equal(pending.nextReview, once);
  await observe({ type: "metric", measurement: "quality", direction: "higher" });
  assert.deepEqual(await observe({ type: "sample", measurement: "quality", value: 7, unit: "points", at: at(0) }), pending);
  assert.deepEqual(await observe({ type: "review", at: at(0) }), {
    id: "G1", cadence: "monthly", lastReview: at(0), nextReview: "2024-04-03", overdue: true,
  });
  console.log("Cortex Day catalog API probe verified month-end recurrence, independent manual readings and one-off consumption");
  console.log("Wall verified missing baseline, worsening trend, disagreement, overdue review, expiry, unit change and restart");
} finally {
  await rig.close();
}
