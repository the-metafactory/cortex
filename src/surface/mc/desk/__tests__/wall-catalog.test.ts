import { afterEach, beforeEach, expect, test } from "bun:test";
import { cp, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { assignmentChange, catalogFixture, projectChange, publishChange } from "../fixtures/wall-catalog";
import { unregistered, wallDisplay, wallNow } from "../fixtures/wall-audience";
import { projectWallCatalog } from "../wall-catalog";
import { readWallSoma } from "../wall-soma";

let fixture: Awaited<ReturnType<typeof catalogFixture>>;
beforeEach(async () => { fixture = await catalogFixture(); });
afterEach(async () => { await fixture.close(); });

const goal = (id = "G1", supports = "M1, M2", title = "Service") =>
  writeFile(join(fixture.goals, id + ".md"), `---
id: ${id}
status: paused
supports: [${supports}]
sensor: confidential
---
# ${title}
Private body
`);
async function apply(...changes: unknown[]) {
  let view = await fixture.view();
  for (const change of changes) view = await fixture.view({ expectedVersion: view.version, change });
  return view;
}

test("principal, origin and display denials precede catalog reads and writes", async () => {
  const body = { change: projectChange("P1"), expectedVersion: (await fixture.view()).version };
  for (const input of [undefined, body]) {
    for (const headers of [
      { origin: "https://foreign.invalid" },
      { authorization: "Bearer wall1_example" },
      { cookie: "__Host-cortex-wall=wall1_example" },
    ] as Record<string, string>[]) expect((await fixture.request(input, headers)).status).toBe(403);
  }
  expect((await fixture.view()).revision).toBe(0);
  for (const principals of [[], ["other@example.invalid"]]) {
    fixture.restart(principals);
    expect((await fixture.request()).status).toBe(403);
    expect((await fixture.request(body)).status).toBe(403);
  }
});

test("identity and lifecycle survive restart, only individually released endpoints and edges appear", async () => {
  await goal();
  await goal("G2", "");
  const result = await apply(projectChange("P1"), projectChange("P2"), publishChange("G1"), publishChange("M1"),
    assignmentChange("G1", "M1"), assignmentChange("G1", "M2", false),
    assignmentChange("P1", "G1"), assignmentChange("P1", "G2", false));
  fixture.restart();
  expect(await fixture.view()).toEqual(result);
  const project = (authority: unknown) => projectWallCatalog(authority, result, wallNow);
  expect(project(null)).toBeNull();
  expect(project(unregistered)?.records).toEqual([]);
  const office = project(wallDisplay("office"));
  expect(office?.records.map(row => row.id)).toEqual(["M1", "G1", "P1", "P2"]);
  expect(office?.links.map(row => row.origin)).toEqual(["native", "confirmed"]);
  expect(JSON.stringify(office)).not.toMatch(/M2|G2|Hidden|weight|share|version|assignments/);
  const personal = project(wallDisplay("personal"));
  expect(personal?.links).toHaveLength(4);
  expect(personal?.links[0]).toMatchObject({ primary: true, weight: 0.5 });
  expect(personal?.records.find(row => row.id === "G1")).toMatchObject({ title: "Service", source: "soma", lifecycle: "paused" });
  expect(JSON.stringify(result)).not.toMatch(/Private|confidential/);
});

test("only confirmed upward edges can be added, one primary per child and parent kind", async () => {
  await goal();
  await goal("G2", "");
  const result = await apply(projectChange("P1"), assignmentChange("P1", "G1"), assignmentChange("P1", "M1"));
  const send = (change: unknown) => fixture.request({ expectedVersion: result.version, change });
  for (const change of [
    assignmentChange("P1", "G2"), assignmentChange("P2", "G2"), assignmentChange("P1", "M3"),
    assignmentChange("M1", "G1"), assignmentChange("G2", "M1"), assignmentChange("G1", "G1"),
    { op: "delete", id: "P1" },
  ]) expect((await send(change)).status).toBe(409);
  for (const change of [
    assignmentChange("G1", "P1"), { ...assignmentChange("P1", "G2"), confirmed: false },
    { ...projectChange("P2"), audience: "personal" },
  ]) expect((await send(change)).status).toBe(400);
  expect(await fixture.view()).toEqual(result);
  const clean = await apply({ op: "remove", from: "P1", to: "G1" }, { op: "remove", from: "P1", to: "M1" }, { op: "delete", id: "P1" });
  expect(clean.links).toHaveLength(2);
});

test("competing writers and stale source versions cannot overwrite current data", async () => {
  const expectedVersion = (await fixture.view()).version;
  const statuses = await Promise.all(["P1", "P2"].map(async id =>
    (await fixture.request({ expectedVersion, change: projectChange(id) })).status));
  expect(statuses.sort()).toEqual([200, 409]);
  const before = await fixture.view();
  await goal();
  expect((await fixture.request({ expectedVersion: before.version, change: publishChange("G1") })).status).toBe(409);
  expect((await fixture.view()).revision).toBe(1);
});

test("native membership changes allow primary replacement and offline revocation", async () => {
  await goal("G1", "M1");
  await apply(publishChange("G1"), assignmentChange("G1", "M1"));
  await goal("G1", "M2", "Changed");
  const updated = await apply(assignmentChange("G1", "M2"));
  expect(updated.publications[0]?.active).toBe(false);
  expect(updated.links).toMatchObject([{ to: "M2", primary: true }]);
  await rename(fixture.goals, fixture.goals + "-offline");
  const offline = await apply({ ...publishChange("G1"), share: [] });
  expect(offline.coverage.goals).toBe("unavailable");
  expect(offline.links).toEqual([]);
  await rename(fixture.goals + "-offline", fixture.goals);
  await goal();
  const restored = await fixture.view();
  expect(restored.links.filter(row => row.primary).map(row => row.to)).toEqual(["M2"]);
  expect(restored.publications).toEqual([]);
});

test("missing, malformed and redirected sources differ from authorized empty collections", async () => {
  expect((await readWallSoma()).coverage).toEqual({ missions: "unavailable", goals: "unavailable" });
  await writeFile(join(fixture.profile, "purpose.md"), "## Missions\n");
  const empty = await fixture.view();
  expect(empty.records).toEqual([]);
  expect(empty.coverage).toEqual({ missions: "ready", goals: "ready", projects: "ready" });
  for (const bullet of ["M1:", "Missing code"]) {
    await writeFile(join(fixture.profile, "purpose.md"), "## Missions\n- " + bullet + "\n");
    expect((await fixture.view()).coverage.missions).toBe("unavailable");
  }
  await symlink(join(fixture.profile, "purpose.md"), join(fixture.goals, "G1.md"));
  expect((await fixture.view()).coverage).toEqual({ missions: "unavailable", goals: "unavailable", projects: "ready" });
});

test("switching Soma homes preserves projects but never inherits publications or edges for reused codes", async () => {
  await goal();
  const initial = await apply(projectChange("P1"), publishChange("G1"), assignmentChange("P1", "G1"));
  fixture.restart(undefined, fixture.home + "/");
  expect(await fixture.view()).toEqual(initial);
  const copy = fixture.home + "-copy";
  await cp(fixture.home, copy, { recursive: true });
  fixture.restart(undefined, copy);
  const other = await fixture.view();
  expect(other.records.find(row => row.id === "P1")).toEqual(initial.records.find(row => row.id === "P1"));
  expect(other.assignments).toEqual([]);
  expect(other.publications).toEqual([]);
  expect(other.version).not.toBe(initial.version);
  const alias = fixture.home + "-alias";
  await symlink(copy, alias);
  fixture.restart(undefined, alias);
  expect((await fixture.view()).records.map(row => row.id)).toEqual(["P1"]);
  fixture.restart();
  expect(await fixture.view()).toEqual(initial);
});
