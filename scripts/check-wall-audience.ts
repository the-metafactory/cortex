import assert from "node:assert/strict";
import { unregistered, wallDisplay, wallFacts, wallNow } from "../src/surface/mc/desk/fixtures/wall-audience";
import { projectWall } from "../src/surface/mc/desk/wall-audience";

const paired = (authority: unknown) => {
  const visible = projectWall(authority, wallFacts(true), wallNow);
  assert(visible);
  assert.equal(JSON.stringify(visible), JSON.stringify(projectWall(authority, wallFacts(false), wallNow)));
  return visible;
};

const anonymous = paired(unregistered);
assert.deepEqual(anonymous.records.map(record => record.id), ["g1", "m1"]);
assert.deepEqual(anonymous.measurements, []);
assert.deepEqual(paired(wallDisplay("office")).measurements, [{ id: "r1", goal: "g1", masked: true }]);
const display = wallDisplay("personal");
assert.equal(projectWall(display, wallFacts(true), wallNow)?.measurements[0]?.value, 12);
display.revoked = true;
assert.equal(projectWall(display, wallFacts(true), wallNow), null);
console.log("Wall passed paired Public and Office projections, Office masking, Personal detail and revocation.");
