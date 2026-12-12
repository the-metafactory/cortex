import assert from "node:assert/strict";
import { resolve } from "node:path";
import { mkdir, rename, symlink, unlink, writeFile } from "node:fs/promises";
import { assignmentChange, catalogFixture, projectChange, publishChange } from "../src/surface/mc/desk/fixtures/wall-catalog";
import { unregistered, wallDisplay, wallNow } from "../src/surface/mc/desk/fixtures/wall-audience";
import { projectWallCatalog } from "../src/surface/mc/desk/wall-catalog";

const fixture = await catalogFixture();
try {
  const cli = resolve(process.argv[2] ?? "../soma/src/cli.ts");
  const profile = resolve(fixture.home, "profile");
  await mkdir(profile);
  const purpose = resolve(profile, "purpose.md");
  const missions = "## Missions\n- M1: Service\n- M2: Hidden mission\n";
  await writeFile(purpose, missions);
  const env = { PATH: process.env.PATH, HOME: fixture.root, SOMA_HOME: fixture.home };
  const command = [process.execPath, cli];
  await writeFile(fixture.somaBin, `#!/usr/bin/env bun
const result = Bun.spawnSync([...${JSON.stringify(command)}, ...process.argv.slice(2)], {
  env: ${JSON.stringify(env)}, stdout: "inherit", stderr: "ignore"
});
process.exit(result.exitCode);
`);
  for (const supports of [["--supports", "M1", "--supports", "M2"], []]) {
    const added = Bun.spawnSync([...command, "goal", "add", "--wording", "Service", ...supports,
      "--home-dir", fixture.root, "--soma-home", fixture.home], { env });
    assert.equal(added.exitCode, 0, "Isolated Soma goal creation failed");
  }
  await writeFile(purpose, "## Missions\n* Missing code\n");
  const malformed = await fixture.view();
  assert.equal(malformed.coverage.missions, "unavailable");
  assert.equal(malformed.coverage.goals, "ready");
  assert.deepEqual(malformed.links, []);
  await writeFile(purpose, missions);
  const goals = resolve(profile, "goals");
  const moved = resolve(fixture.root, "outside");
  await rename(goals, moved);
  await symlink(moved, goals);
  const redirected = await fixture.view();
  assert.equal(redirected.coverage.goals, "unavailable");
  assert.deepEqual(redirected.links, []);
  await unlink(goals);
  await rename(moved, goals);
  let result = await fixture.view();
  const verifyGoals = (view: typeof result) => {
    for (const id of ["G5", "G6"]) {
      const goal = view.records.find(row => row.kind === "goal" && row.id === id);
      assert.ok(goal, `Missing Soma goal ${id}`);
      assert.equal(goal.title, "Service", `Incorrect title for Soma goal ${id}`);
      const native = view.links.filter(link => link.origin === "native" && link.from === id);
      assert.deepEqual(native.map(link => link.to), id === "G5" ? ["M1", "M2"] : [], `Incorrect missions for ${id}`);
    }
  };
  verifyGoals(result);
  assert.deepEqual(result.records.map(row => row.id), ["M1", "M2", "G5", "G6"]);
  for (const change of [
    projectChange("P1"), projectChange("P2"), publishChange("M1"), publishChange("G5"), publishChange("G6"),
    assignmentChange("G5", "M1"), assignmentChange("G5", "M2", false),
    assignmentChange("P1", "G5"), assignmentChange("P1", "G6", false),
  ]) result = await fixture.view({ expectedVersion: result.version, change });
  const verify = (view: typeof result) => {
    verifyGoals(view);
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
