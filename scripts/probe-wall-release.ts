import assert from "node:assert/strict";
import { mkdir, realpath, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { WallCatalog, WallCatalogEdit, WallCommand, WallLayoutResponse, WallObservation, WallSnapshot } from "../src/desk-api/generated/desk-api";
import { DESK_API_VERSION } from "../src/desk-api";
import { visibleDigest } from "../src/surface/mc/api/wall-changes";
import { wallRoutes } from "../src/surface/mc/api/wall-routes";
import { connectWebSocket } from "../src/surface/mc/__tests__/fixtures/websocket-client";
import { wallRig, watchWallChanges } from "../src/surface/mc/testing/wall-rig";
import { verifyWallRelease } from "./lib/wall-release";
import { runWithTemporaryHome } from "./probe-temp-home";

async function syntheticSoma() {
  const root = await realpath(homedir());
  assert.equal(root, await realpath(process.env.CORTEX_TEST_HOME ?? "missing"));
  const catalogHome = join(root, "test-soma");
  const profile = join(catalogHome, "profile");
  const activations = join(root, "activations");
  await mkdir(profile, { recursive: true });
  await mkdir(activations);
  await writeFile(join(profile, "purpose.md"), "## Missions\n- M1: Service\n- M2: Private mission\n");
  await writeFile(join(activations, "service.yaml"), "schema: metafactory/activation/v1\nactivations:\n  - id: fixture-sensor\n");
  const cli = resolve(process.env.WALL_PROBE_SOMA ?? "../soma/src/cli.ts");
  const env = { PATH: process.env.PATH, HOME: root, SOMA_HOME: catalogHome, TMPDIR: root, REFLEX_ACTIVATIONS_DIR: activations };
  const run = (...args: string[]) => {
    const result = Bun.spawnSync([process.execPath, cli, "goal", ...args, "--home-dir", root, "--soma-home", catalogHome], { env, cwd: root });
    assert.equal(result.exitCode, 0, result.stderr.toString());
    return result.stdout.toString().trim();
  };
  const reviewBy = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
  const goal = run("add", "--wording", "Service response", "--supports", "M1", "--supports", "M2", "--sensor", "fixture-sensor", "--review-by", reviewBy);
  assert.match(goal, /^G\d+$/);
  assert.equal(run("activate", goal), goal + ": active");
  const somaBin = join(root, "soma");
  await writeFile(somaBin, `#!/usr/bin/env bun
const result = Bun.spawnSync([process.execPath, ${JSON.stringify(cli)}, ...process.argv.slice(2)], {
  cwd: ${JSON.stringify(root)}, env: ${JSON.stringify(env)}, stdout: "inherit", stderr: "ignore"
});
process.exit(result.exitCode);
`, { mode: 0o700 });
  return { catalogHome, somaBin, goal };
}

async function exercise() {
  const artifacts = resolve(import.meta.dir, "../src/desk-api/generated");
  const release = verifyWallRelease(
    Bun.YAML.parse(await Bun.file(resolve(import.meta.dir, "../arc-manifest.yaml")).text()),
    await Bun.file(join(artifacts, "desk-api-contract.json")).json(),
    await Bun.file(join(artifacts, "desk-api.d.ts")).text(),
  );
  process.env.TZ = "UTC";
  const { catalogHome, somaBin, goal } = await syntheticSoma();
  const now = Date.now();
  const at = (hours: number) => new Date(now - hours * 3600000).toISOString();
  const event = { id: "fixture", title: "Private meeting", start: at(-0.25), end: at(-1) };
  const task = { id: "plan", kind: "todo", title: "Private task", dueDate: at(0).slice(0, 10) };
  const output = JSON.stringify({ events: [event], items: [task] });
  const desk = { enabled: true, displayName: "Synthetic", topN: 5, rangerUrl: "", somaBin, catalogHome,
    areas: [{ id: "work", label: "Work", color: "", repos: [], goals: [] }],
    sources: [{ id: "demo", area: "work", command: [process.execPath, "-e", "console.log(" + JSON.stringify(output) + ")"], everySeconds: 600, timeoutSeconds: 3 }] };
  let available = true;
  const review = "https://github.com/example/service/issues/12";
  using rig = wallRig(desk, () => available ? {
    version: 1, observedAt: Date.now(), sources: [{ source: "soma", state: "ready" }], spotlightRunId: null,
    runs: [{ id: "Rprivate", sessionId: "Sprivate", projectId: "releaseDemo", source: "soma", title: "Private run",
      state: "waiting", waitingOn: "principal", attentionKey: "decision:12",
      criteria: [{ id: "smoke", label: "Smoke", state: "passed", evidence: { summary: "Verified", href: review } }] }],
  } : null, undefined, [{ kind: "run", id: "releaseDemo", project: "Pprivate" }]);
  const { host, port } = new URL(rig.origin);
  const wall = "http://127.0.0.1:" + port;
  const anonymous = { host, origin: rig.origin };
  const post = (url: string, body: unknown, headers: Record<string, string> = {}) => fetch(url, {
    method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const management = (command: WallCommand) => post(rig.day + wallRoutes.displays, command, rig.otp());
  async function pair(displayId: string, ceiling: "personal" | "office") {
    const cookie = await rig.registerAndPair({ displayId, name: displayId, audience: ceiling, ceiling });
    return { ...anonymous, cookie };
  }
  const capabilities = await fetch(wall + wallRoutes.capabilities, { headers: anonymous });
  assert.equal(capabilities.status, 200);
  assert.deepEqual(await capabilities.json(), { version: 1 });
  const api = wall + wallRoutes.snapshot;
  const read = async (headers: Record<string, string>, query = "") => {
    const response = await fetch(api + query, { headers });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-desk-api-version"), DESK_API_VERSION);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const snapshot = await response.json() as WallSnapshot;
    assert.equal(snapshot.version, 1);
    assert.ok(snapshot.strategy);
    return { ...snapshot, strategy: snapshot.strategy };
  };
  const catalog = rig.day + wallRoutes.catalog;
  const initial = await fetch(catalog);
  assert.equal(initial.status, 200, "Failed to read the initial Wall catalog");
  const { coverage, version: initialVersion } = await initial.json() as WallCatalog;
  assert.ok(coverage.missions === "ready" && coverage.goals === "ready",
    "Synthetic Soma catalog unavailable. Set WALL_PROBE_SOMA to a CLI source with Soma #1359 (goal catalog --wording --soma-home) and installed dependencies.");
  let version = initialVersion;
  const edit = async (change: WallCatalogEdit["change"]) => {
    const response = await post(catalog, { expectedVersion: version, change });
    assert.equal(response.status, 200, change.op);
    version = (await response.json() as WallCatalog).version;
  };
  const project = (id: string, share: ("public" | "office")[]) => edit({ op: "project", project: { id, title: id, lifecycle: "active", share } });
  const assign = (from: string, to: string, office = true) => edit({ op: "assign", confirmed: true, primary: true, weight: 0.5, from, to, share: office ? ["office"] : [] });
  const observe = (input: WallObservation) => edit({ op: "observe", id: goal, input });
  await project("Ppublic", ["office", "public"]);
  await project("Poffice", ["office"]);
  await project("Pprivate", []);
  for (const id of [goal, "M1"]) await edit({ op: "publish", id, share: ["office"] });
  await assign(goal, "M1");
  await assign("Poffice", goal);
  await assign("Pprivate", goal, false);
  await observe({ type: "assessment", at: at(2), status: "on-track" });
  for (const measurement of ["latency", "oldSample", "missingSample"]) {
    await observe({ type: "metric", measurement, direction: "lower", sensor: { name: "service", freshHours: 2 }, baselineAt: at(24) });
  }
  await observe({ type: "sample", measurement: "oldSample", value: 3, at: at(8), unit: "min" });
  await observe({ type: "sample", measurement: "latency", value: 4, at: at(24), unit: "min" });
  await observe({ type: "sample", measurement: "latency", value: 15, at: at(1), unit: "min" });
  await observe({ type: "rule", measurement: "latency", confirmed: true,
    rule: { id: "rule1", threshold: 10, tolerance: 1, graceHours: 0, unit: "min", signal: "at-risk" } });
  await edit({ op: "publish-metric", goal, id: "latency", share: ["office"] });
  assert.equal((await fetch(rig.day + "/api/desk")).status, 200);
  const personal = await pair("desk", "personal");
  const office = await pair("lobby", "office");
  const layout = (input: unknown) => post(rig.day + wallRoutes.layouts, input, rig.otp());
  const { document, presets } = await (await layout({ op: "read", displayId: "desk" })).json() as WallLayoutResponse;
  assert.equal((await layout({ op: "save", displayId: "desk", requestId: crypto.randomUUID(), document: {
    ...document, layouts: document.layouts.map(row => ({ ...row, name: "Private label", preset: "overview", panels: presets.overview })),
  } })).status, 200);
  const portfolio = await read(personal);
  assert.equal(portfolio.audience, "personal");
  assert.equal(portfolio.strategy.view, "portfolio");
  assert.equal(portfolio.panels.length, 8);
  assert.deepEqual(portfolio.strategy.totals, { mission: 2, goal: 1, project: 3, work: 3 });
  assert.deepEqual(portfolio.strategy.work.map(row => row.kind).sort(), ["meeting", "run", "task"]);
  assert.equal(portfolio.strategy.records.find(row => row.id === goal)?.assessment, "on-track");
  const latency = portfolio.strategy.measurements.find(row => row.id === "latency");
  assert.ok(latency && "state" in latency && latency.state === "fresh" && latency.discrepancy && latency.signal === "at-risk");
  assert.ok(latency.trend === "worsening" && latency.delta === 11);
  assert.equal(portfolio.operational.liveWork?.runs[0]?.criteria?.[0]?.evidence?.href, review);
  assert.equal(portfolio.operational.needsYou.length, 1);
  assert.ok(portfolio.operational.comingUp.some(row => row.title === event.title));
  assert.equal(portfolio.operational.now?.title, task.title);
  const current = await read(personal, "?view=current&horizon=now");
  assert.deepEqual(current.strategy.totals, { mission: 2, goal: 1, project: 1, work: 2 });
  assert.deepEqual(current.strategy.work.map(row => row.kind).sort(), ["run", "task"]);
  assert.deepEqual(current.strategy.work.find(row => row.id === "Rprivate")?.projects, ["Pprivate"]);
  assert.deepEqual(current.strategy.records.map(row => row.id).sort(), [goal, "M1", "M2", "Pprivate"].sort());
  const exceptions = await read(personal, "?view=exceptions");
  const reasons = new Set(exceptions.strategy.exceptions.map(row => row.reason));
  assert.deepEqual(reasons, new Set([
    "worsening-trend", "at-risk", "assessment-disagreement", "stale", "never-measured", "unlinked-project",
  ]));
  const shared = (snapshot: typeof portfolio) => {
    assert.equal(snapshot.audience, "office");
    assert.deepEqual(snapshot.strategy.totals, { mission: 1, goal: 1, project: 2, work: 0 });
    assert.deepEqual(snapshot.strategy.links.map(row => row.from).sort(), [goal, "Poffice"].sort());
    assert.deepEqual(snapshot.strategy.measurements, [{ id: "latency", goal, masked: true }]);
    assert.equal(snapshot.panels.length, 4);
    assert.deepEqual(snapshot.strategy.needsYou, []);
    assert.ok(snapshot.strategy.rollups.every(row => row.work === 0 && row.directWeight === undefined));
    assert.doesNotMatch(JSON.stringify(snapshot), /M2|private|decision:12|github\.com|oldSample|missingSample|rule1|live-work|needs-you|coming-up/i);
  };
  assert.equal((await management({ op: "setAudience", displayId: "lobby", audience: "personal" })).status, 403);
  shared(await read(office));
  const pub = await read(anonymous);
  assert.equal(pub.audience, "public");
  assert.deepEqual(pub.strategy.records.map(row => row.id), ["Ppublic"]);
  assert.deepEqual(pub.strategy.links, []);
  assert.doesNotMatch(JSON.stringify(pub), /private|Poffice|latency|github\.com/i);
  assert.equal((await fetch(wall + "/api/desk", { headers: personal })).status, 404);
  assert.equal((await fetch(rig.day + "/api/desk", { headers: { cookie: personal.cookie } })).status, 403);
  assert.equal((await fetch(api + "?audience=personal", { headers: office })).status, 400);
  const socket = "ws://127.0.0.1:" + port + wallRoutes.changes;
  available = false;
  const partial = await read(personal);
  assert.equal(partial.operational.coverage.live, "unavailable");
  assert.equal(partial.operational.now?.title, task.title);
  assert.equal(partial.strategy.coverage.goals, "ready");
  available = true;
  await rename(catalogHome, catalogHome + ".offline");
  const outage = await read(personal);
  assert.equal(outage.strategy.coverage.goals, "unavailable");
  assert.equal(outage.strategy.totals.project, 3);
  assert.deepEqual(outage.strategy.links, []);
  assert.equal(outage.operational.liveWork?.runs.length, 1);
  await rename(catalogHome + ".offline", catalogHome);
  const personalSocket = watchWallChanges(socket, personal);
  const officeSocket = watchWallChanges(socket, office);
  assert.ok(await personalSocket.opened());
  assert.ok(await officeSocket.opened());
  const beforeHiddenEdit = visibleDigest(await read(office));
  await project("PprivateUpdate", []);
  await personalSocket.waitForFrames(1);
  assert.deepEqual(personalSocket.frames, ["changed"]);
  assert.equal(visibleDigest(await read(office)), beforeHiddenEdit, "Private project changed the Office projection");
  assert.deepEqual(officeSocket.frames, []);
  assert.equal((await management({ op: "setAudience", displayId: "desk", audience: "office" })).status, 200);
  await personalSocket.rejected();
  shared(await read(personal));
  assert.deepEqual(officeSocket.frames, []);
  await project("Pnew", ["office"]);
  await officeSocket.waitForFrames(1);
  assert.deepEqual(officeSocket.frames, ["changed"]);
  assert.equal((await management({ op: "revoke", displayId: "lobby" })).status, 200);
  await officeSocket.rejected();
  assert.deepEqual(officeSocket.frames, ["changed"]);
  assert.equal((await fetch(api, { headers: office })).status, 401);
  assert.equal(await connectWebSocket(socket, office).opened(), false);
  assert.equal((await fetch(rig.day + "/api/desk")).status, 200);
  console.log(JSON.stringify({ ...release, wall: portfolio.version, portfolio: portfolio.strategy.totals,
    current: current.strategy.totals, exceptions: [...reasons], audiences: [pub.audience, "office", portfolio.audience],
    independentOutages: true, downgrade: true, revoked: true, dayIndependent: true }));
}

await runWithTemporaryHome(import.meta.path, exercise);
