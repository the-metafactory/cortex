import assert from "node:assert/strict";
import { activity, strategyFixture, task } from "../src/surface/mc/desk/fixtures/wall-strategy";

const rig = await strategyFixture();
try {
  const personal = rig.read();
  assert.deepEqual(personal.rollups.find(row => row.id === "M1"), {
    id: "M1", goals: 2, projects: 1, work: 2, weightedLinks: 2, directWeight: 1,
  });
  const office = rig.read({}, "office");
  const hidden = { ...task, id: "hidden", publishedTo: ["personal"], blocked: true };
  assert.deepEqual(rig.read({}, "office", [...activity, hidden]), office);
  assert.equal(rig.read({}, "public").records.length, 0);
  assert(!office.exceptions.some(row => row.measurement));
  assert(personal.exceptions.some(row => row.reason === "assessment-disagreement"));
  const current = (horizon: string, zone: string) =>
    rig.read({ view: "current", horizon }, "personal", activity, zone).work.map(row => row.id);
  const ranges = ["now", "today", "this-week", "next-30-days"];
  const counts = (zone: string) => ranges.map(range => current(range, zone).length);
  assert.deepEqual(counts("Europe/Zurich"), [2, 2, 2, 4]);
  assert.deepEqual(counts("UTC"), [2, 3, 3, 5]);
  console.log(JSON.stringify({ horizons: ranges, Zurich: counts("Europe/Zurich"), UTC: counts("UTC"),
    office: office.totals, personal: personal.totals, reasons: personal.exceptions.map(row => row.reason) }));
} finally {
  await rig.close();
}
