import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PortfolioDiscoveryRequest, PortfolioDiscoveryResponse, PortfolioRelease, PortfolioPlanRequest, PortfolioPlanResponse, WallCatalog, WallSnapshot } from "../src/desk-api";
import { DESK_DISCOVERY_PATH, DESK_PORTFOLIO_PLAN_PATH, wallRoutes } from "../src/desk-api/routes";
import { seedDiscoveryTask } from "../src/surface/mc/desk/fixtures/wall-catalog";
import { waitUntil } from "../src/surface/mc/__tests__/fixtures/websocket-client";
import { wallRig, watchWallChanges } from "../src/surface/mc/testing/wall-rig";
import { runWithTemporaryHome } from "./probe-temp-home";

await runWithTemporaryHome(import.meta.path, async () => {
  const home = realpathSync(homedir());
  const somaBin = join(home, "fixture-cli");
  const projects = ["Pbase", "Pshared", "Phidden"].map((id, i) => ({
    id, title: id, lifecycle: "active", parent: i ? "Pbase" : null, contributesTo: [], addGoals: [], excludeGoals: [], effectiveGoals: [],
  }));
  const response = { version: 1, coverage: { missions: "ready", goals: "ready" }, records: [], links: [] };
  const snapshot = { version: 1, status: "ready", projects, revision: "a".repeat(64) };
  await writeFile(somaBin, `#!/bin/sh
[ "$2" = catalog ] && echo '${JSON.stringify(response)}' && exit 0
[ "$2" = project-edit ] && grep -q '"op":"read"' && echo '${JSON.stringify(snapshot)}' && exit 0
exit 2
`, { flag: "wx", mode: 0o700 });
  using rig = wallRig({
    enabled: true, displayName: "", topN: 5, rangerUrl: "", sources: [], projectEdits: true, somaBin, catalogHome: home,
    areas: [{ id: "demo", label: "Demo", color: "blue", repos: [], goals: [] }],
  });
  const legacy = { "X-Desk-Portfolio": "1", "X-Desk-Discovery": "1", "X-Desk-Health": "1" };
  const headers = { ...legacy, "X-Desk-Releases": "1" };
  async function submit(action: PortfolioDiscoveryRequest["action"], withHealth = true) {
    const requestHeaders = withHealth ? headers : { "X-Desk-Portfolio": "1", "X-Desk-Discovery": "1" };
    const catalog = await (await fetch(rig.day + wallRoutes.catalog, { headers: requestHeaders })).json() as WallCatalog;
    const expectedVersion = catalog.portfolio?.discovery?.version;
    assert(expectedVersion);
    assert.equal(Array.isArray(catalog.portfolio?.discovery?.releases), withHealth);
    const response = await fetch(rig.day + DESK_DISCOVERY_PATH, {
      method: "POST", headers: { ...requestHeaders, "Content-Type": "application/json", "X-Request-Id": crypto.randomUUID() },
      body: JSON.stringify({ approved: true, action, expectedVersion }),
    });
    assert.equal(response.status, 200);
    return await response.json() as PortfolioDiscoveryResponse;
  }
  async function plan(action: PortfolioPlanRequest["action"]) {
    const url = rig.day + DESK_PORTFOLIO_PLAN_PATH;
    const { version } = await (await fetch(url)).json() as PortfolioPlanResponse;
    const result = await fetch(url, {
      method: "POST", headers: { "Content-Type": "application/json", "X-Request-Id": crypto.randomUUID() },
      body: JSON.stringify({ approved: true, expectedVersion: version, action }),
    });
    assert.equal(result.status, 200, await result.clone().text());
  }
  const refresh = { kind: "refresh" as const, repositories: [], desk: true };
  const fields: PortfolioRelease["fields"] = ["title", "progress", "trend", "health", "attention"];
  const clock = Date.now;
  try {
    Date.now = () => clock() - 2 * 86_400_000;
    seedDiscoveryTask(rig.database(), false, false);
    const work = (await submit(refresh)).work;
    const shared = work?.find(row => row.title === "Review draft");
    const hidden = work?.find(row => row.title === "Private task");
    assert(shared && hidden);
    await submit({ kind: "override", work: shared.id, project: "Pshared", mode: "include" });
    await submit({ kind: "override", work: hidden.id, project: "Phidden", mode: "include" });
    for (const audience of ["public", "office", "personal"] as const) {
      await submit({ kind: "release", project: "Pbase", audience, fields, work: [] });
      await submit({ kind: "release", project: "Pshared", audience, fields, work: [shared.id] });
    }
    Date.now = () => clock() - 86_400_000;
    const plain = await submit(refresh, false);
    assert.equal(plain.health, undefined);
    assert.equal(plain.discovery.releases, undefined);
  } finally {
    Date.now = clock;
  }
  const previous = await (await fetch(rig.day + wallRoutes.catalog, { headers: legacy })).json() as WallCatalog;
  assert(previous.portfolio?.health);
  assert.equal(previous.portfolio.discovery?.releases, undefined);
  const denied = await fetch(rig.day + DESK_DISCOVERY_PATH, {
    method: "POST", headers: { ...legacy, "Content-Type": "application/json", "X-Request-Id": crypto.randomUUID() },
    body: JSON.stringify({ approved: true, expectedVersion: previous.portfolio.discovery?.version,
      action: { kind: "release", audience: "public", project: "Pbase", fields: [], work: [] } }),
  });
  assert.equal(denied.status, 403);
  seedDiscoveryTask(rig.database(), true, false);
  const tasks = (await submit(refresh)).work;
  const at = Date.now();
  const limit = { soft: 20, hard: 60 };
  await plan({ kind: "approve", plan: {
    version: 1, policyId: "display", currency: "CHF", periods: [{
      id: "active", startAt: at - 1000, endAt: at + 60000, reviewAt: at, horizon: "live", protected: [], parent: null,
      allocations: [{ projectId: "Pbase", areaId: null, measure: "attentionMinutes", targetBps: 5000, driftBps: 500,
        limits: { attentionMinutes: limit, costMinor: limit, humanMinutes: limit, agentMinutes: limit } }],
    }],
  } });
  for (const task of tasks ?? []) {
    const hidden = task.title === "Private task";
    await plan({ kind: "observe", observation: {
      id: task.id, at, workId: task.id, currency: "CHF", attentionMinutes: hidden ? 100 : 7, costMinor: 12345,
    } });
  }
  const { host, port } = new URL(rig.origin);
  const url = "http://127.0.0.1:" + port + wallRoutes.snapshot;
  const identity = { host, origin: rig.origin };
  const office = await rig.registerAndPair({ displayId: "screen", name: "Office", ceiling: "office", audience: "office" });
  const personal = await rig.registerAndPair({ displayId: "home", name: "Home", ceiling: "personal", audience: "personal" });
  const read = (cookie?: string) => fetch(url, { headers: { ...identity, "X-Desk-Portfolio": "1", ...(cookie ? { cookie } : {}) } });
  const body = async (cookie?: string) => {
    const response = await read(cookie);
    assert.equal(response.status, 200);
    return (await response.json() as WallSnapshot).portfolio;
  };
  assert.equal((await (await fetch(url, { headers: identity })).json() as WallSnapshot).portfolio, undefined);
  const before = await body();
  assert.deepEqual(before?.projects.map(row => row.id), ["Pbase", "Pshared"]);
  assert.equal(before?.projects[0]?.progress?.total, 1);
  assert.equal(before?.projects[0]?.attentionMinutes, 7);
  assert.equal(before?.projects[0]?.trends?.[0]?.delta, 1);
  assert.doesNotMatch(JSON.stringify(before), /Phidden|Private task|workId|costMinor|12345|threshold|source|preference/);
  const socket = watchWallChanges("ws://127.0.0.1:" + port + wallRoutes.changes + "?view=current&portfolio=1&horizon=today", identity);
  assert.equal(await socket.opened(), true);
  seedDiscoveryTask(rig.database(), true, true);
  await submit(refresh);
  for (const cookie of [office, personal, undefined]) assert.deepEqual(await body(cookie), before);
  assert.deepEqual(socket.frames, []);
  await submit({ kind: "release", project: "Pbase", audience: "public", fields: [], work: [] });
  await waitUntil(() => socket.frames.length > 0, "public release revocation");
  assert.deepEqual(socket.frames, ["changed"]);
  socket.ws.close();
  assert.equal(await body(), undefined);
  assert.deepEqual(await body(office), before);
  const revoke = await fetch(rig.day + wallRoutes.displays, {
    method: "POST", headers: { ...rig.otp(), "Content-Type": "application/json" }, body: JSON.stringify({ op: "revoke", displayId: "screen" }),
  });
  assert.equal(revoke.status, 200);
  assert.equal((await read(office)).status, 401);
  assert.deepEqual(await body(personal), before);
  console.log("Public, Office and Personal share one approved item, seven outstanding attention minutes and a +1 daily trend. Hidden work and costs are withheld. Unapproved and revoked views denied.");
});
