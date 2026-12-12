import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { GRAPH_REPOSITORY_SQL } from "../graph-repository-schema";
import { setGraphRepositoryEnabled } from "../graph-repositories";
import type { DeskOptions } from "../compose";
import type { PortfolioDiscoveryRequest } from "../../../../desk-api/wire/portfolio-discovery";
import { DISCOVERY_SQL } from "../portfolio-discovery-schema";
import { discoveryView, submitDiscovery } from "../portfolio-discovery-store";

const ref = "github:github.com/example/media";
const context = {
  principal: "p", desk: { catalogHome: "/test/catalog", areas: [], enabled: true, displayName: "", topN: 5, rangerUrl: "", sources: [] } satisfies DeskOptions,
  projects: [{ id: "Pfilm", lifecycle: "active", title: "Film" }],
};
const refresh = { kind: "refresh" as const, repositories: [ref], desk: false };
function fixture() {
  const db = new Database(":memory:");
  for (const sql of [...GRAPH_REPOSITORY_SQL, ...DISCOVERY_SQL]) db.run(sql);
  setGraphRepositoryEnabled(db, ref, true, 1);
  return db;
}
const run = async () => {
  const issues = {
    nodes: [{ number: 1, title: "Draft", state: "OPEN", labels: { nodes: [{ name: "path:film/video" }], pageInfo: { hasNextPage: false } }, parent: null }],
    pageInfo: { hasNextPage: false, endCursor: null },
  };
  return { code: 0, signal: null, stdout: JSON.stringify({ data: { repository: { nameWithOwner: "example/media", issues } } }), stderr: "" };
};
function send(db: Database, action: PortfolioDiscoveryRequest["action"], requestId: string = crypto.randomUUID(),
  expectedVersion = discoveryView(db, context).discovery.version, read = run) {
  return submitDiscovery(db, context, { expectedVersion, approved: true, action }, requestId, 123, read);
}

test("approved refresh is exact, scoped and idempotent across concurrent deliveries", async () => {
  using db = fixture();
  const request = crypto.randomUUID();
  const before = discoveryView(db, context);
  const version = before.discovery.version;
  expect(before.work).toBeNull();
  const [one, two] = await Promise.all([send(db, refresh, request, version), send(db, refresh, request, version)]);
  expect(one).toMatchObject({ receipt: { requestId: request, replayed: false } });
  expect(two).toMatchObject({ receipt: { requestId: request, replayed: true } });
  expect(await send(db, refresh, request, version, () => { throw new Error("duplicate read"); })).toEqual(two);
  expect(await send(db, { ...refresh, desk: true }, request, version)).toEqual({ error: "conflict" });
  expect(await send(db, refresh, crypto.randomUUID(), version)).toEqual({ error: "conflict" });
  const current = discoveryView(db, context);
  expect(current.work).toHaveLength(1);
  expect(discoveryView(db, { ...context, principal: "other" }).work).toBeNull();
  expect(discoveryView(db, { ...context, desk: { ...context.desk, catalogHome: "/test/other" } }).work).toBeNull();
  expect(await send(db, refresh)).toMatchObject({ discovery: { inbox: current.discovery.inbox }, work: current.work });
});

test("structural decisions are audited, assignment decisions stay local and exclusions survive refresh", async () => {
  using db = fixture();
  await send(db, refresh);
  const before = discoveryView(db, context);
  const candidate = before.discovery.inbox.find(row => row.kind === "project")!;
  const link = before.discovery.inbox.find(row => row.kind === "assignment")!;
  const id = crypto.randomUUID();
  const accept = { kind: "review" as const, id: candidate.id, decision: "accept" as const };
  await send(db, accept, id);
  const confirmed = discoveryView(db, context);
  expect(confirmed.work).toEqual(before.work);
  expect(confirmed.discovery.decisions).toMatchObject([{ suggestion: candidate, decision: "accept", requestId: id }]);
  expect(await send(db, accept)).toEqual({ error: "invalid" });
  expect(await send(db, { ...accept, id: link.id })).toEqual({ error: "invalid" });
  expect(await send(db, { ...accept, id: link.id, project: "Pfilm" })).toMatchObject({ work: [{ projects: ["Pfilm"] }] });
  const rule = { source: ref, project: "Pfilm", pathPrefix: "film" };
  await send(db, { kind: "rule", enabled: true, rule });
  const change = { kind: "override" as const, project: "Pfilm", work: link.work!, mode: "exclude" as const };
  expect(await send(db, change)).toMatchObject({ work: [{ projects: [] }] });
  await send(db, refresh);
  const stale = discoveryView(db, context).discovery.inbox.find(row => row.kind === "stale")!;
  expect(await send(db, { kind: "review", id: stale.id, decision: "reject" })).toMatchObject({ discovery: { inbox: [] } });
  expect(await send(db, { ...change, mode: "clear" })).toMatchObject({ work: [{ projects: ["Pfilm"] }] });
  expect(context.projects).toEqual([{ id: "Pfilm", lifecycle: "active", title: "Film" }]);
});

test("revoking a repository hides cached titles, inbox, rules and audit evidence, including on replay", async () => {
  using db = fixture();
  const version = discoveryView(db, context).discovery.version;
  const request = crypto.randomUUID();
  await send(db, refresh, request, version);
  const proposal = discoveryView(db, context).discovery.inbox[0]!;
  await send(db, { kind: "review", id: proposal.id, decision: "reject" });
  await send(db, { kind: "rule", rule: { source: ref, project: "Pfilm" }, enabled: true });
  setGraphRepositoryEnabled(db, ref, false, 2);
  const empty = { work: null, discovery: { inbox: [], rules: [], decisions: [], overrides: [], sources: [] } };
  expect(discoveryView(db, context)).toMatchObject(empty);
  expect(await send(db, refresh, request, version)).toMatchObject(empty);
  expect(await send(db, refresh)).toEqual({ error: "forbidden" });
  setGraphRepositoryEnabled(db, ref, true, 3);
  expect(discoveryView(db, context)).toMatchObject(empty);
  expect(await send(db, refresh)).toMatchObject({ work: [{ projects: [] }] });
});

test("no successful receipt or partial commit for unavailable, unauthorized or stale input", async () => {
  using db = fixture();
  const before = discoveryView(db, context);
  expect(await send(db, refresh, undefined, undefined, async () => ({ ...await run(), code: 1 }))).toEqual({ error: "unavailable" });
  expect(await send(db, { ...refresh, more: true })).toEqual({ error: "invalid" });
  expect(await send(db, { kind: "rule", rule: { source: ref, project: "Pother" }, enabled: true })).toEqual({ error: "invalid" });
  expect(discoveryView(db, context)).toEqual(before);
  expect(db.query("SELECT COUNT(*) AS n FROM desk_portfolio_actions").get()).toEqual({ n: 0 });
});

function forge(numbers: number[], cursor: string | null, nameWithOwner = "example/media", state = "OPEN") {
  const issues = {
    nodes: numbers.map(number => ({ number, title: "Issue " + String(number), state,
      labels: { nodes: [], pageInfo: { hasNextPage: false } }, parent: null })),
    pageInfo: { hasNextPage: !!cursor, endCursor: cursor },
  };
  return async () => ({ code: 0, signal: null, stderr: "", stdout: JSON.stringify({ data: { repository: { nameWithOwner, issues } } }) });
}

test("continuations write only the incoming issue keys and replace only selected sources", async () => {
  using db = fixture();
  const other = "github:github.com/example/other";
  setGraphRepositoryEnabled(db, other, true, 2);
  await send(db, { ...refresh, repositories: [other] }, undefined, undefined, forge([1], null, "example/other"));
  await send(db, refresh, undefined, undefined, forge([1, 2], "next"));
  db.run("CREATE TEMP TABLE changes_log(op TEXT, source TEXT, key TEXT)");
  for (const op of ["INSERT", "UPDATE", "DELETE"]) {
    const row = op === "DELETE" ? "old" : "new";
    db.run(`CREATE TEMP TRIGGER observe_${op} AFTER ${op} ON desk_portfolio_observations
      BEGIN INSERT INTO changes_log VALUES ('${op}', ${row}.source, ${row}.key); END`);
  }
  const next = { ...refresh, more: true };
  const request = crypto.randomUUID();
  const version = discoveryView(db, context).discovery.version;
  const applied = await send(db, next, request, version, forge([2, 3], null, "example/media", "CLOSED"));
  const stored = discoveryView(db, context);
  expect(applied).toMatchObject(stored);
  expect(stored.work).toHaveLength(4);
  expect(stored.work?.filter(row => row.completed)).toHaveLength(2);
  expect(await send(db, next, request, version)).toMatchObject({ ...stored, receipt: { replayed: true } });
  await send(db, { kind: "rule", enabled: true, rule: { source: ref, project: "Pfilm" } });
  expect(db.query("SELECT * FROM changes_log ORDER BY key").all()).toEqual([
    { op: "UPDATE", source: ref, key: "2" }, { op: "INSERT", source: ref, key: "3" },
  ]);
  expect(db.query("SELECT body FROM desk_portfolio_discovery").get()).toEqual({ body: expect.not.stringContaining("Issue 1") });
  await send(db, refresh, undefined, undefined, forge([], null));
  expect(discoveryView(db, context).work).toEqual([expect.objectContaining({ source: other, title: "Issue 1" })]);
  expect(db.query("SELECT source FROM desk_portfolio_observations").all()).toEqual([{ source: other }]);
});

test("missing, malformed or mismatched stored observations fail closed", async () => {
  for (const corrupt of [
    "DELETE FROM desk_portfolio_observations",
    "UPDATE desk_portfolio_observations SET body = '{}'",
    "UPDATE desk_portfolio_observations SET key = '99'",
  ]) {
    using db = fixture();
    await send(db, refresh);
    const version = discoveryView(db, context).discovery.version;
    db.run(corrupt);
    expect(() => discoveryView(db, context)).toThrow();
    await expect(send(db, refresh, crypto.randomUUID(), version)).rejects.toThrow();
  }
});

test("a lost write rolls back observations, metadata and receipt together", async () => {
  using db = fixture();
  await send(db, refresh, undefined, undefined, forge([1], "next"));
  const before = discoveryView(db, context);
  db.run("CREATE TEMP TRIGGER stop_receipt BEFORE INSERT ON desk_portfolio_actions BEGIN SELECT RAISE(ABORT, 'receipt failure'); END");
  const next = { ...refresh, more: true };
  const request = crypto.randomUUID();
  await expect(send(db, next, request, before.discovery.version, forge([2], null))).rejects.toThrow("receipt failure");
  expect(discoveryView(db, context)).toEqual(before);
  db.run("DROP TRIGGER stop_receipt");
  expect(await send(db, next, request, before.discovery.version, forge([2], null))).toMatchObject({ receipt: { replayed: false } });
});

test("concurrent authority changes invalidate pending continuation writes", async () => {
  using db = fixture();
  await send(db, refresh, undefined, undefined, forge([1], "next"));
  const version = discoveryView(db, context).discovery.version;
  const revoked = async () => {
    setGraphRepositoryEnabled(db, ref, false, 3);
    return forge([2], null)();
  };
  expect(await send(db, { ...refresh, more: true }, undefined, version, revoked)).toEqual({ error: "unavailable" });
  expect(discoveryView(db, context).work).toBeNull();
  expect(db.query("SELECT COUNT(*) AS n FROM desk_portfolio_actions").get()).toEqual({ n: 1 });
});

test("a continuation cannot replace a newer revision committed during the source read", async () => {
  using db = fixture();
  await send(db, refresh, undefined, undefined, forge([1], "next"));
  const version = discoveryView(db, context).discovery.version;
  const concurrent = async () => {
    await send(db, refresh, undefined, version, forge([3], null));
    return forge([2], null)();
  };
  expect(await send(db, { ...refresh, more: true }, undefined, version, concurrent)).toEqual({ error: "conflict" });
  expect(discoveryView(db, context).work).toEqual([expect.objectContaining({ title: "Issue 3" })]);
  expect(db.query("SELECT COUNT(*) AS n FROM desk_portfolio_actions").get()).toEqual({ n: 2 });
});

test("a stale operation conflicts before loading observations, while reads validate them", async () => {
  using db = fixture();
  const version = discoveryView(db, context).discovery.version;
  await send(db, refresh);
  db.run("DELETE FROM desk_portfolio_observations");
  expect(await send(db, refresh, undefined, version)).toEqual({ error: "conflict" });
  expect(() => discoveryView(db, context)).toThrow("Incomplete discovery observations");
});

const film = { id: "Pfilm", title: "Film", lifecycle: "active" as const, parent: null, contributesTo: [],
  addGoals: [], excludeGoals: [], effectiveGoals: [] };
const catalog = {
  version: "catalog", revision: 1, records: [], links: [], assignments: [], publications: [], memberships: [], history: [],
  coverage: { goals: "ready" as const, projects: "ready" as const, missions: "ready" as const },
};

test("a disabled source removes all dependent progress, history and replay even after re-enabling", async () => {
  using db = fixture();
  const projects = [film];
  const withHealth = { ...context, projects, health: { days: 1, projects, catalog } };
  const read = () => discoveryView(db, withHealth);
  const sendApproved = (action: PortfolioDiscoveryRequest["action"], key: string = crypto.randomUUID(),
    version = read().discovery.version) => submitDiscovery(db, withHealth, { approved: true, action, expectedVersion: version }, key, 100, run);
  const approval = {
    kind: "health" as const, preference: {
      project: "Pfilm", milestoneDueAt: 1, blockers: 0, lastActivityAt: 200,
      thresholds: { minimumProgress: 0.8, maxIdleDays: 2, maxBlockers: 0, graceDays: 1, minimumGoalShare: 1 },
    },
  };
  expect(await send(db, approval)).toEqual({ error: "forbidden" });
  expect(await sendApproved(approval)).toEqual({ error: "invalid" });
  expect(read().health?.events).toHaveLength(0);
  await sendApproved(refresh);
  const action = { kind: "rule" as const, rule: { source: ref, project: "Pfilm" }, enabled: true };
  const request = crypto.randomUUID();
  const version = read().discovery.version;
  await sendApproved(action, request, version);
  expect(read().health?.rollups).toMatchObject([{ total: 1, progress: 0 }]);
  expect(read().health?.events).toHaveLength(2);
  await sendApproved(action, request, version);
  expect(read().health?.events).toHaveLength(2);
  expect(discoveryView(db, context).health).toBeUndefined();
  const hidden = { rollups: null, history: [], events: [], comparison: null };
  setGraphRepositoryEnabled(db, ref, false, 2);
  expect(read().health).toMatchObject(hidden);
  expect(await sendApproved(action, request, version)).toMatchObject({ health: hidden });
  setGraphRepositoryEnabled(db, ref, true, 3);
  expect(read().health).toMatchObject(hidden);
});

test("adding a parent keeps prior readings and tracks membership without changing the discovery format", async () => {
  using db = fixture();
  const row = film;
  const privateCatalog = { ...catalog, records: [
    { id: "Pdesk", title: "Area", source: "threva" as const, kind: "project" as const, lifecycle: "active" as const, share: [] },
    { id: "Gnew", title: "Goal", source: "soma" as const, kind: "goal" as const, lifecycle: "active" as const, share: [] },
  ] };
  const capture = (projects: (Omit<typeof row, "parent"> & { parent: string | null })[], at: number) => {
    const ctx = { ...context, projects, health: { days: 1, projects, catalog: at === 1 ? catalog : privateCatalog } };
    const expectedVersion = discoveryView(db, ctx).discovery.version;
    return submitDiscovery(db, ctx, { approved: true, action: refresh, expectedVersion }, crypto.randomUUID(), at, run);
  };
  await capture([row], 1);
  const result = await capture([{ ...row, parent: "Pnew" }, { ...row, id: "Pnew", title: "New" }], 86_400_001);
  if ("error" in result) throw Error(result.error);
  expect(result.health?.history).toHaveLength(2);
  expect(result.health?.comparison?.changes.map(item => item.id)).toContain("Pfilm");
  expect(result.health?.events.at(-1)?.membershipChanged).toEqual(["Pfilm"]);
  const saved = db.query<{ body: string }, []>("SELECT body FROM desk_portfolio_discovery").get();
  expect(Object.keys(JSON.parse(saved!.body) as object).sort()).toEqual(["decisions", "overrides", "rules", "sources"]);
  db.run("CREATE TEMP TRIGGER stop_receipt BEFORE INSERT ON desk_portfolio_actions BEGIN SELECT RAISE(ABORT, 'no receipt'); END");
  await expect(capture([row], 86_400_002)).rejects.toThrow("no receipt");
  const view = discoveryView(db, { ...context, health: { days: 1, projects: [row], catalog } });
  expect(view.health?.history).toHaveLength(2);
  const released = { ...privateCatalog, records: privateCatalog.records.map(record => ({ ...record, share: ["office" as const] })) };
  expect(discoveryView(db, { ...context, health: { days: 1, projects: [row], catalog: released } }).health?.history).toHaveLength(0);
});

test("a release leaves older discovery metadata readable and rolls back with its receipt", async () => {
  using db = fixture();
  const projects = [film];
  const ctx = { ...context, projects, health: { days: 1, projects, catalog, releases: true } };
  const read = () => discoveryView(db, ctx);
  const submit = (action: PortfolioDiscoveryRequest["action"]) => submitDiscovery(db, ctx,
    { approved: true, action, expectedVersion: read().discovery.version }, crypto.randomUUID(), 100, run);
  await submit(refresh);
  const metadata = () => db.query<{ body: string }, []>("SELECT body FROM desk_portfolio_discovery").get()?.body;
  const before = metadata();
  const release = { kind: "release" as const, audience: "public" as const, project: "Pfilm", work: [] };
  await submit({ ...release, fields: ["title"] });
  const granted = read();
  expect(granted.discovery.releases).toEqual([{ audience: "public", project: "Pfilm", fields: ["title"], work: [] }]);
  expect(metadata()).toBe(before);
  expect(granted.health?.events).toHaveLength(1);
  expect(discoveryView(db, { ...ctx, principal: "other" }).discovery.releases).toEqual([]);
  expect(discoveryView(db, context).discovery.releases).toBeUndefined();
  db.run("CREATE TEMP TRIGGER stop_revoke BEFORE INSERT ON desk_portfolio_actions BEGIN SELECT RAISE(ABORT, 'no receipt'); END");
  await expect(submit({ ...release, fields: [] })).rejects.toThrow("no receipt");
  expect(read()).toEqual(granted);
  db.run("DROP TRIGGER stop_revoke");
  await submit({ ...release, fields: [] });
  expect(read().discovery.releases).toEqual([]);
  expect(metadata()).toBe(before);
});
