import assert from "node:assert/strict";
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
  console.log("Wall verified missing baseline, worsening trend, disagreement, overdue review, expiry, unit change and restart");
} finally {
  await rig.close();
}
