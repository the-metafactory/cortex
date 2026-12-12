import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import type { PortfolioDiscoveryRequest, PortfolioDiscoveryResponse } from "../src/desk-api";
import { DESK_DISCOVERY_PATH } from "../src/desk-api/routes";
import { catalogFixture } from "../src/surface/mc/desk/fixtures/wall-catalog";
import { setGraphRepositoryEnabled } from "../src/surface/mc/desk/graph-repositories";
import { runWithTemporaryHome } from "./probe-temp-home";

await runWithTemporaryHome(import.meta.path, async () => {
  if (!process.argv.includes("--stubbed")) {
    const issues = {
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: [{ number: 8, state: "OPEN", title: "One shared item", parent: null,
        labels: { nodes: [{ name: "path:articles/story" }, { name: "path:film/story" }], pageInfo: { hasNextPage: false } } }],
    };
    const repository = { nameWithOwner: "example/library", issues };
    const bin = await mkdtemp(tmpdir() + "/mock-");
    await writeFile(bin + "/gh", `#!/bin/sh\necho '${JSON.stringify({ data: { repository } })}'\n`, { mode: 0o700, flag: "wx" });

    const child = Bun.spawn([process.execPath, import.meta.path, "--isolated", "--stubbed"], {
      env: { ...process.env, PATH: bin }, stdio: ["ignore", "inherit", "inherit"],
    });
    process.exitCode = await child.exited;
    return;
  }
  assert(process.env.PATH?.startsWith(tmpdir() + "/mock-"));
  assert.equal(Bun.which("gh"), process.env.PATH + "/gh");
  const fixture = await catalogFixture();
  const source = "github:github.com/example/library";
  try {
    const projects = ["Pvideo", "Ptext", "Pstale"].map(id => ({
      id, title: id, lifecycle: "active", parent: null, contributesTo: [], addGoals: [], excludeGoals: [], effectiveGoals: [],
    }));
    const snapshot = { version: 1, status: "ready", revision: "a".repeat(64), projects };
    await writeFile(fixture.somaBin, `#!/bin/sh
[ "$2" = catalog ] && exec /bin/cat "$5/response"
[ "$2" = project-edit ] || exit 2
case "$(/bin/cat)" in
  *'"op":"read"'*) echo '${JSON.stringify(snapshot)}' ;;
  *) /usr/bin/touch "$5/unexpected"; exit 1 ;;
esac
`);
    fixture.restart(undefined, fixture.home, true);
    setGraphRepositoryEnabled(fixture.database(), source, true, 1);
    const catalog = async () => {
      const response = await fixture.request(undefined, { "X-Desk-Portfolio": "1", "X-Desk-Discovery": "1" });
      assert.equal(response.status, 200);
      return (await response.json() as { portfolio: Omit<PortfolioDiscoveryResponse, "receipt"> }).portfolio;
    };
    const submit = async (action: PortfolioDiscoveryRequest["action"], expected = 200) => {
      const expectedVersion = (await catalog()).discovery.version;
      const response = await fetch(new URL(DESK_DISCOVERY_PATH, fixture.projectsUrl()), {
        method: "POST", headers: { "Content-Type": "application/json", "X-Request-Id": crypto.randomUUID() },
        body: JSON.stringify({ expectedVersion, approved: true, action }),
      });
      assert.equal(response.status, expected);
      await response.arrayBuffer();
    };
    const refresh = { kind: "refresh" as const, repositories: [source], desk: false };
    await submit(refresh);
    for (const [project, pathPrefix] of [["Pvideo", "film"], ["Ptext", "articles"], ["Pstale", "archive"]] as const) {
      await submit({ kind: "rule", enabled: true, rule: { source, project, pathPrefix } });
    }
    const shared = (await catalog()).work?.[0];
    assert.deepEqual(shared?.projects, ["Ptext", "Pvideo"]);
    assert(shared);
    await submit({ kind: "override", work: shared.id, project: "Ptext", mode: "exclude" });
    await submit(refresh);
    const first = await catalog();
    await submit(refresh);
    const second = await catalog();
    assert.deepEqual(second.work, [{ ...shared, projects: ["Pvideo"] }]);
    assert.deepEqual(first.work, second.work);
    assert.deepEqual(first.discovery.inbox, second.discovery.inbox);
    assert(second.discovery.inbox.some(entry => entry.kind === "stale" && entry.project === "Pstale"));
    setGraphRepositoryEnabled(fixture.database(), source, false, 2);
    await submit(refresh, 403);
    assert.equal((await catalog()).work, null);
    assert.equal(await Bun.file(fixture.home + "/unexpected").exists(), false);
    console.log("Two refreshes yielded one shared item, one exclusion and stable stale suggestions. Unticked source denied. No strategy write.");
  } finally {
    await fixture.close();
  }
});
