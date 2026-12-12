import { afterEach, beforeEach, expect, test } from "bun:test";
import { cp, rename, symlink, writeFile } from "node:fs/promises";
import { assignmentChange, catalogFixture, projectChange, publishChange } from "../fixtures/wall-catalog";
import { unregistered, wallDisplay, wallNow } from "../fixtures/wall-audience";
import { projectWallCatalog } from "../wall-catalog";
import { readWallSoma } from "../wall-soma";

let fixture: Awaited<ReturnType<typeof catalogFixture>>;
beforeEach(async () => { fixture = await catalogFixture(); });
afterEach(async () => { await fixture.close(); });

async function goal(id = "G1", supports = "M1, M2", title = "Service") {
  const { response } = fixture;
  response.records = response.records.filter(row => row.id !== id);
  response.records.push({ id, title, kind: "goal", lifecycle: "paused", source: "soma" });
  response.links = response.links.filter(edge => edge.from !== id);
  for (const to of supports.split(", ").filter(Boolean)) response.links.push({ from: id, to });
  await fixture.answer();
}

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
  await rename(fixture.output, fixture.output + "-offline");
  const offline = await apply({ ...publishChange("G1"), share: [] });
  expect(offline.coverage.goals).toBe("unavailable");
  expect(offline.links).toEqual([]);
  await rename(fixture.output + "-offline", fixture.output);
  await goal();
  const restored = await fixture.view();
  expect(restored.links.filter(row => row.primary).map(row => row.to)).toEqual(["M2"]);
  expect(restored.publications).toEqual([]);
});

test("missing, malformed and redirected sources differ from authorized empty collections", async () => {
  const unavailable = { missions: "unavailable", goals: "unavailable" } as const;
  const { somaBin, home, response, output } = fixture;
  for (const config of [{}, { somaBin }, { catalogHome: home }, { somaBin, catalogHome: "." }, { somaBin: somaBin + "-missing", catalogHome: home }]) {
    expect((await readWallSoma(config)).coverage).toEqual(unavailable);
  }
  await fixture.answer({ ...response, records: [] });
  const empty = await fixture.view();
  expect(empty.records).toEqual([]);
  expect(empty.coverage).toEqual({ missions: "ready", goals: "ready", projects: "ready" });
  await goal();
  const first = response.records[0]!;
  for (const invalid of [
    { ...response, version: 2 },
    { ...response, extra: "private" },
    { ...response, records: [...response.records, first] },
    { ...response, records: [{ ...first, id: "G1" }] },
    { ...response, records: [{ ...first, title: "" }] },
    { ...response, records: [{ ...first, sensor: "private" }] },
    { ...response, coverage: { missions: "unavailable", goals: "ready" } },
    { ...response, links: [{ from: "G1", to: "M3" }] },
    { ...response, links: [...response.links, response.links[0]] },
  ]) {
    await fixture.answer(invalid);
    expect((await fixture.view()).coverage).toEqual({ ...unavailable, projects: "ready" });
  }
  await writeFile(output, "private invalid JSON");
  expect((await fixture.view()).records).toEqual([]);
  await writeFile(output, JSON.stringify(response) + " ".repeat(1024 * 1024));
  expect((await fixture.view()).coverage.goals).toBe("unavailable");
  await fixture.answer({ ...response, records: [first], links: [], coverage: { missions: "ready", goals: "unavailable" } });
  expect((await fixture.view()).records.map(row => row.id)).toEqual(["M1"]);
});

test("the CLI must exit successfully within the time limit", async () => {
  for (const last of ["exit 1", "exec sleep 30"]) {
    await writeFile(fixture.somaBin, `#!/bin/sh
cat "$5/response"
echo confidential >&2
${last}
`);
    const result = await fixture.view();
    expect(result.coverage.missions).toBe("unavailable");
    expect(result.records).toEqual([]);
    expect(JSON.stringify(result)).not.toContain("confidential");
  }
}, 10000);

test("switching Soma homes preserves projects but never inherits publications or edges for reused codes", async () => {
  await goal();
  const initial = await apply(projectChange("P1"), publishChange("G1"), assignmentChange("P1", "G1"));
  const deletion = async (expectedVersion: string) => {
    const response = await fixture.request({ expectedVersion, change: { op: "delete", id: "P1" } });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "linked-project" });
  };
  await deletion(initial.version);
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
  await deletion(other.version);
  const alias = fixture.home + "-alias";
  await symlink(copy, alias);
  fixture.restart(undefined, alias);
  expect((await fixture.view()).records.map(row => row.id)).toEqual(["P1"]);
  fixture.restart();
  expect(await fixture.view()).toEqual(initial);
});
