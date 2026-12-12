import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { rename, writeFile } from "node:fs/promises";
import { assignmentChange, catalogFixture, projectChange, publishChange } from "../src/surface/mc/desk/fixtures/wall-catalog";
import { unregistered, wallDisplay, wallNow } from "../src/surface/mc/desk/fixtures/wall-audience";
import { projectWallCatalog } from "../src/surface/mc/desk/wall-catalog";

const fixture = await catalogFixture();
try {
  const cli = resolve(process.argv[2] ?? "../soma/src/cli.ts");
  const soma = (...args: string[]) => {
    const result = Bun.spawnSync([process.execPath, cli, "goal", ...args, "--home-dir", fixture.root, "--soma-home", fixture.home], {
      env: { PATH: process.env.PATH, HOME: fixture.root, SOMA_HOME: fixture.home },
    });
    assert.equal(result.exitCode, 0, result.stderr.toString());
    return result.stdout.toString();
  };
  soma("add", "--wording", "Service", "--supports", "M1", "--supports", "M2");
  soma("add", "--wording", "Service");
  assert.match(soma("list", "--wording"), /G5\tdraft\tsupports: \[M1, M2\].*Service\nG6\tdraft.*Service/);
  for (const file of ["assistant", "principal"]) await writeFile(resolve(fixture.profile, file + ".md"), "Name: Example");
  const { loadSomaProfile } = await import(resolve(dirname(cli), "home/index.ts"));
  const { purpose } = await loadSomaProfile(fixture.home);
  assert.deepEqual(purpose.missions, ["M1: Service", "M2: Hidden mission"]);
  assert.deepEqual(purpose.goals[0].supports, ["M1", "M2"]);
  let result = await fixture.view();
  assert.deepEqual(result.records.map(row => row.id), ["M1", "M2", "G5", "G6"]);
  for (const change of [
    projectChange("P1"), projectChange("P2"), publishChange("M1"), publishChange("G5"), publishChange("G6"),
    assignmentChange("G5", "M1"), assignmentChange("G5", "M2", false),
    assignmentChange("P1", "G5"), assignmentChange("P1", "G6", false),
  ]) result = await fixture.view({ expectedVersion: result.version, change });
  const verify = (view: typeof result) => {
    assert.equal(projectWallCatalog(unregistered, view, wallNow)?.records.length, 0);
    const office = projectWallCatalog(wallDisplay("office"), view, wallNow);
    assert.deepEqual(office?.records.map(row => row.id), ["M1", "G5", "G6", "P1", "P2"]);
    assert.deepEqual(office?.links.map(row => [row.from, row.to]), [["G5", "M1"], ["P1", "G5"], ["P1", "G6"]]);
    assert.doesNotMatch(JSON.stringify(office), /M2|Hidden|weight/);
    assert.equal(projectWallCatalog(wallDisplay("personal"), view, wallNow)?.links.length, 4);
  };
  verify(result);
  fixture.restart();
  const restored = await fixture.view();
  assert.deepEqual(restored, result);
  verify(restored);
  await rename(fixture.home, fixture.home + "-offline");
  const offline = await fixture.view();
  assert.deepEqual(offline.coverage, { missions: "unavailable", goals: "unavailable", projects: "ready" });
  assert.deepEqual(offline.records.map(row => row.id), ["P1", "P2"]);
  assert.deepEqual(offline.links, []);
  await rename(fixture.home + "-offline", fixture.home);
  verify(await fixture.view());
  console.log("Isolated Soma CLI and Desk catalog verified duplicate titles, native links, multi-goal and unlinked projects, hidden mission, restart, loss and recovery.");
} finally {
  await fixture.close();
}
