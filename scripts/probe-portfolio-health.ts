import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import type { PortfolioDiscoveryRequest, PortfolioDiscoveryResponse, WallCatalog } from "../src/desk-api";
import { DESK_DISCOVERY_PATH } from "../src/desk-api/routes";
import { catalogFixture, seedDiscoveryTask } from "../src/surface/mc/desk/fixtures/wall-catalog";
import { runWithTemporaryHome } from "./probe-temp-home";

await runWithTemporaryHome(import.meta.path, async () => {
  const fixture = await catalogFixture();
  const clock = Date.now;
  let now = Date.UTC(2026, 0, 1, 12);
  Date.now = () => now;
  try {
    const project = "P1";
    const projects = [{
      id: project, title: "Library", lifecycle: "active", parent: null, contributesTo: [],
      addGoals: ["G1"], excludeGoals: [], effectiveGoals: ["G1"],
    }];
    await fixture.answer({
      ...fixture.response, links: [{ from: "G1", to: "M1" }],
      records: [...fixture.response.records, { id: "G1", kind: "goal", title: "Read", source: "soma", lifecycle: "active" }],
    });
    await writeFile(fixture.home + "/snapshot", JSON.stringify({ version: 1, status: "ready", projects, revision: "c".repeat(64) }));
    await writeFile(fixture.somaBin, `#!/bin/sh
[ "$2" = catalog ] && exec cat "$5/response"
[ "$2" = project-edit ] && grep -q '"op":"read"' && exec cat "$5/snapshot"
exit 2
`);
    fixture.restart(undefined, fixture.home, true);
    const flags = { "X-Desk-Portfolio": "1", "X-Desk-Discovery": "1" };
    const headers = { ...flags, "X-Desk-Health": "1" };
    async function read() {
      const response = await fixture.request(undefined, headers);
      assert.equal(response.status, 200);
      const { portfolio } = await response.json() as WallCatalog;
      assert(portfolio?.health && portfolio.discovery);
      return { health: portfolio.health, expectedVersion: portfolio.discovery.version };
    }
    async function submit(action: PortfolioDiscoveryRequest["action"]) {
      const { expectedVersion } = await read();
      const response = await fetch(new URL(DESK_DISCOVERY_PATH, fixture.projectsUrl()), {
        method: "POST", headers: { ...headers, "content-type": "application/json", "X-Request-Id": crypto.randomUUID() },
        body: JSON.stringify({ action, expectedVersion, approved: true }),
      });
      assert.equal(response.status, 200);
      const { health } = await response.json() as PortfolioDiscoveryResponse;
      assert(health);
      return health;
    }
    const edit = async (share: string[]) => fixture.view({
      expectedVersion: (await fixture.view()).version, change: { op: "publish", id: "G1", share },
    });
    await edit(["office"]);
    const refresh = { kind: "refresh" as const, repositories: [], desk: true };
    seedDiscoveryTask(fixture.database());
    assert.equal((await read()).health.rollups, null);
    await submit(refresh);
    await submit({ kind: "rule", rule: { source: "desk", project }, enabled: true });
    await submit({ kind: "health", preference: {
      project, milestoneDueAt: now + 1000, lastActivityAt: now, blockers: 0,
      thresholds: { minimumProgress: 0.5, maxIdleDays: 7, maxBlockers: 0, graceDays: 0, minimumGoalShare: 1 },
    } });
    now += 86_400_000;
    seedDiscoveryTask(fixture.database(), true);
    const health = await submit(refresh);
    assert.equal(health.comparison?.changes[0]?.delta, 1);
    assert(health.events.some(row => row.membershipChanged.includes(project)));
    assert.equal(health.current[0]?.signals.find(row => row.kind === "goals")?.status, "unknown");
    assert.equal(health.current[0]?.signals.find(row => row.kind === "milestone")?.status, "off-track");
    for (const id of [project, "G1", "M1"]) assert.equal(health.rollups?.find(row => row.id === id)?.completed, 1);
    fixture.restart(undefined, fixture.home, true);
    assert.deepEqual((await read()).health, health);
    await edit([]);
    const revoked = (await read()).health;
    assert.equal(revoked.events.length, 0);
    assert.equal(revoked.history.length, 0);
    assert.equal(revoked.comparison, null);
    assert.deepEqual(revoked.rollups, health.rollups);
    const plain = await fixture.request(undefined, flags);
    assert.equal((await plain.json() as WallCatalog).portfolio?.health, undefined);
    const denied = await fixture.request(undefined, { ...headers, cookie: "__Host-cortex-wall=display" });
    assert.equal(denied.status, 403);
    console.log("Desk replay verified across two UTC days and restart. Delta +1, overdue milestone, unknown goals, release invalidation and display denial.");
  } finally {
    Date.now = clock;
    await fixture.close();
  }
});
