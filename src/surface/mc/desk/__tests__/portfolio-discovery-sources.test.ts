import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { GRAPH_REPOSITORY_SQL } from "../graph-repository-schema";
import { setGraphRepositoryEnabled, type GraphRepositoryRunner } from "../graph-repositories";
import { reconcileDiscovery } from "../portfolio-discovery";
import { loadDiscoveryPage } from "../portfolio-discovery-sources";
import type { DeskOptions } from "../compose";
import { DEFAULT_SETTINGS } from "../../../../balance";
import { saveBalanceState } from "../balance-store";

const ref = "github:github.com/example/media";
const desk: DeskOptions = { enabled: true, displayName: "", topN: 5, rangerUrl: "", sources: [],
  areas: [{ id: "a", label: "A", color: "blue", repos: [], goals: [] }] };
const issue = (number: number) => ({
  number, title: "Media " + String(number), state: "OPEN", parent: null,
  labels: { nodes: [{ name: "path:film/s1" }, { name: "featured" }], pageInfo: { hasNextPage: false } },
});
function page(nodes: unknown[], endCursor: string | null = null, nameWithOwner = "example/media") {
  const issues = { nodes, pageInfo: { hasNextPage: !!endCursor, endCursor } };
  return { code: 0, signal: null, stderr: "", stdout: JSON.stringify({ data: { repository: { nameWithOwner, issues } } }) };
}
function fixture() {
  const db = new Database(":memory:");
  db.run(GRAPH_REPOSITORY_SQL[0]!);
  return db;
}

test("one scoped metadata read per page, opaque continuation and overlap by issue number", async () => {
  using db = fixture();
  setGraphRepositoryEnabled(db, ref, true, 12);
  const calls: string[][] = [];
  const run: GraphRepositoryRunner = async argv => {
    calls.push(argv);
    return argv.includes("after=more")
      ? page([{ ...issue(1), state: "CLOSED" }, { ...issue(2), parent: { number: 1, repository: { nameWithOwner: "example/media" } } }])
      : page([issue(1), issue(3)], "more");
  };
  const first = await loadDiscoveryPage(db, desk, ref, 50, run);
  expect(first?.cursor).toBe("more");
  const next = await loadDiscoveryPage(db, desk, ref, 51, run, first);
  expect(next?.cursor).toBeNull();
  expect(next?.rows).toMatchObject([
    { key: "1", title: "Media 1", completed: true, paths: ["film/s1"] },
    { key: "2", parent: "1", labels: ["path:film/s1", "featured"] },
  ]);
  expect(calls).toHaveLength(2);
  for (const args of calls) {
    expect(args).toContain("owner=example");
    expect(args).toContain("name=media");
    expect(args.join(" ")).not.toContain("body");
  }
});

test("a foreign parent leaves coverage complete without matching the same issue number in a local map", async () => {
  using db = fixture();
  setGraphRepositoryEnabled(db, ref, true, 12);
  const child = (number: number, nameWithOwner: string) => ({
    ...issue(number), parent: { number: 1, repository: { nameWithOwner } },
  });
  const source = await loadDiscoveryPage(db, desk, ref, 50, async () =>
    page([issue(1), child(2, "other/media"), child(3, "example/media")]));
  if (!source) throw new Error("Missing discovery page");
  expect(source.rows.map(row => row.parent)).toEqual([null, null, "1"]);
  expect(JSON.stringify(source)).not.toContain("other/media");
  const view = reconcileDiscovery({
    sources: [source], rules: [{ source: ref, project: "Pfilm", map: 1 }], overrides: [], decisions: [],
  }, [{ id: "Pfilm", title: "Film", lifecycle: "active" }]);
  expect(view.work?.find(row => row.title === "Media 2")?.projects).toEqual([]);
  expect(view.work?.find(row => row.title === "Media 3")?.projects).toEqual(["Pfilm"]);
  expect(view.sources).toMatchObject([{ status: "ready", canContinue: false }]);
});

test("incomplete parent metadata, labels, paths and pending pages still limit coverage", async () => {
  using db = fixture();
  setGraphRepositoryEnabled(db, ref, true, 12);
  const foreign = { ...issue(2), parent: { number: 1, repository: { nameWithOwner: "other/media" } } };
  const load = (node: unknown, cursor: string | null = null) =>
    loadDiscoveryPage(db, desk, ref, 50, async () => page([node], cursor));
  expect(await load({ ...foreign, parent: { number: 1, repository: null } })).toBeUndefined();
  expect(await load({ ...foreign, parent: { number: 1, repository: { nameWithOwner: "" } } })).toMatchObject({ partial: true });
  for (const labels of [
    { ...foreign.labels, pageInfo: { hasNextPage: true } },
    { ...foreign.labels, nodes: [{ name: "path:../private" }] },
  ]) expect(await load({ ...foreign, labels })).toMatchObject({ partial: true });
  const first = await load(foreign, "next");
  expect(first?.cursor).toBe("next");
  expect(await loadDiscoveryPage(db, desk, ref, 51, async () => page([foreign], "next"), first)).toBeUndefined();
});

test("refuse unticked, withdrawn and wrong-source data without retaining or echoing evidence", async () => {
  using db = fixture();
  let reads = 0;
  const run: GraphRepositoryRunner = async () => { reads++; return page([issue(1)]); };
  expect(await loadDiscoveryPage(db, desk, ref, 50, run)).toBeUndefined();
  expect(reads).toBe(0);
  setGraphRepositoryEnabled(db, ref, true, 12);
  expect(await loadDiscoveryPage(db, desk, ref, 50, async () => page([issue(1)], null, "other/media"))).toBeUndefined();
  expect(await loadDiscoveryPage(db, desk, ref, 50, async () => ({ ...page([]), stdout: "bad" }))).toBeUndefined();
  expect(await loadDiscoveryPage(db, desk, ref, 50, async () => {
    setGraphRepositoryEnabled(db, ref, false, 15);
    return page([issue(1)]);
  })).toBeUndefined();
});

test("Desk reads only leaves under currently configured areas without issuing any forge command", async () => {
  using db = fixture();
  db.run("CREATE TABLE desk_balance (id INTEGER PRIMARY KEY, data TEXT NOT NULL)");
  const row = { title: "Draft", weight: 50, ordering: "parallel" as const, children: [] };
  const area = (key: string) => ({ ...row, id: "area:" + key, title: key, children: [{ ...row, id: key, done: true, note: "private" }] });
  saveBalanceState(db, { outline: { ...row, id: "root", children: [area("a"), area("unselected")] },
    log: [], dayState: null, settings: DEFAULT_SETTINGS, history: { deficits: {}, lastSurfaced: {} } });
  const local = await loadDiscoveryPage(db, desk, "desk", 50, () => { throw new Error("unexpected network"); });
  expect(local?.rows).toHaveLength(1);
  expect(local?.rows[0]).toMatchObject({ title: "Draft", completed: true, paths: ["a"] });
  expect(JSON.stringify(local)).not.toContain("private");
});

test("an ambiguous project title keeps the known Balance prefix and marks incomplete paths", async () => {
  using db = fixture();
  db.run("CREATE TABLE desk_balance (id INTEGER PRIMARY KEY, data TEXT NOT NULL)");
  const base = { weight: 50, ordering: "parallel" as const };
  const task = { ...base, id: "t", title: "Draft", children: [] };
  const project = { ...base, id: "show", title: "Film/TV", children: [task] };
  const area = { ...base, id: "area:a", title: "A", children: [project] };
  saveBalanceState(db, { outline: { ...base, id: "base", title: "Root", children: [area] },
    log: [], dayState: null, settings: DEFAULT_SETTINGS, history: { deficits: {}, lastSurfaced: {} } });
  const local = await loadDiscoveryPage(db, desk, "desk", 51);
  expect(local?.rows[0]?.paths).toEqual(["A"]);
  expect(local?.partial).toBe(true);
});
