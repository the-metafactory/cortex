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
