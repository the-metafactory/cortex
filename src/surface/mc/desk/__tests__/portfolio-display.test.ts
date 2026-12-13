import { expect, test } from "bun:test";
import { releaseProject, wallPortfolio, recordTrends } from "../portfolio-display";
import { discoveryHash, discoveryState, reconcileDiscovery } from "../portfolio-discovery";
import { wallDisplay, unregistered, wallNow } from "../fixtures/wall-audience";
import type { PortfolioRelease } from "../../../../desk-api";

const day = 86_400_000;
const projects = ["Ptop", "Popen", "Phidden"].map((id, i) => ({
  id, title: id, lifecycle: "active" as const, parent: i ? "Ptop" : null,
  contributesTo: [], addGoals: [], excludeGoals: [], effectiveGoals: [],
}));
const idOf = (key: string) => discoveryHash(["desk", key]);
const fields: PortfolioRelease["fields"] = ["title", "progress", "health", "trend", "attention"];

function fixture(rows: Parameters<typeof releaseProject>[1] = projects) {
  const state = discoveryState.parse({
    rules: [], decisions: [],
    overrides: ["Popen", "Phidden"].map(project => ({ source: "desk", project, work: idOf(project), mode: "include" })),
    sources: [{
      source: "desk", stamp: "1", observedAt: wallNow, cursor: null, partial: false,
      rows: ["Popen", "Phidden"].map(key => ({ key, title: "Private", labels: [], paths: [], parent: null, completed: false })),
    }],
  });
  const read = (authority: unknown = unregistered, at = wallNow) =>
    wallPortfolio(authority, state, rows, at, (_, ids) => ids.has(idOf("Popen")) ? 10 : 0);
  const release = (project: string, selected: PortfolioRelease["fields"], work: string[] = [], audience: PortfolioRelease["audience"] = "public") =>
    releaseProject(state, rows, reconcileDiscovery(state, rows).work, { project, audience, fields: selected, work }, crypto.randomUUID());
  return { state, read, release };
}

test("inherited restrictions precede disclosure and only explicitly approved work can affect totals", () => {
  const { state, release, read } = fixture();
  expect(read()).toBeUndefined();
  expect(release("Ptop", ["title"])).toBe(true);
  expect(release("Popen", fields, [idOf("Popen")])).toBe(true);
  expect(read()?.projects).toEqual(projects.slice(0, 2).map(({ id, title, parent, contributesTo }) => ({ id, title, parent, contributesTo })));
  expect(release("Ptop", fields)).toBe(true);
  expect(release("Popen", fields, [idOf("Phidden")])).toBe(false);
  const normal = read();
  expect(normal?.projects[0]).toMatchObject({ progress: { total: 1, completed: 0 }, attentionMinutes: 10 });
  expect(JSON.stringify(normal)).not.toMatch(/Private|Phidden|source|requestId|cost|threshold/);
  state.sources[0]!.rows[1]!.completed = true;
  expect(read()).toEqual(normal);
  expect(read(wallDisplay("personal"))).toBeUndefined();
  expect(release("Ptop", [])).toBe(true);
  expect(read()).toBeUndefined();
});

test("comparisons are computed from matching audience work grants only and invalidated on revocation", () => {
  const { state, release, read } = fixture();
  release("Ptop", fields);
  release("Popen", fields, [idOf("Popen")]);
  recordTrends(state, projects, wallNow - day, { kind: "release", audience: "personal", project: "Popen", work: [], fields });
  recordTrends(state, projects, wallNow - day, { kind: "refresh", desk: false, repositories: ["org/other"] });
  expect(read()?.projects[0]?.trends?.every(row => row.delta === null)).toBe(true);
  for (const days of [30, 7, 1]) recordTrends(state, projects, wallNow - days * day, { kind: "refresh", repositories: [], desk: true });
  state.sources[0]!.rows[0]!.completed = true;
  const before = read();
  expect(before?.projects[0]?.trends).toEqual(([1, 7, 30] as const).map(days => ({ days, delta: 1 })));
  state.sources[0]!.rows[1]!.completed = true;
  expect(read()).toEqual(before);
  expect(read(wallDisplay("office"))).toBeUndefined();
  expect(before?.projects[1]?.trends?.[0]?.delta).toBe(1);
  release("Ptop", []);
  release("Ptop", fields);
  expect(read()?.projects[1]?.trends?.every(row => row.delta === null)).toBe(true);
  state.sources[0]!.stamp = "changed";
  expect(read()?.projects[0]?.trends?.every(row => row.delta === null)).toBe(true);
  expect(read()?.projects[0]?.progress?.total).toBe(0);
  release("Popen", []);
  release("Popen", fields, [idOf("Popen")]);
  expect(read()?.projects[0]?.trends?.every(row => row.delta === null)).toBe(true);
});

test("revoked credentials, stale titles and missing direct disclosure never inherit prior authority", () => {
  const { release, read, state } = fixture();
  release("Ptop", fields, [], "office");
  release("Popen", fields, [], "office");
  const auth = wallDisplay("office");
  expect(read(auth)?.projects[0]?.progress?.total).toBe(0);
  expect(read({ ...auth, revoked: true })).toBeUndefined();
  expect(read(auth, wallNow + day)).toBeUndefined();
  const changed = projects.map(row => row.id === "Ptop" ? { ...row, title: "Changed" } : row);
  expect(wallPortfolio(auth, state, changed, wallNow)).toBeUndefined();
});

test("a health grant releases coarse reasons without measurements and a title grant alone reveals no status", () => {
  const { release, read, state } = fixture();
  state.health = { preferences: [{
    project: "Ptop", lastActivityAt: wallNow, blockers: 3, milestoneDueAt: wallNow - day,
    thresholds: { minimumProgress: 0.1, minimumGoalShare: 1, maxIdleDays: 1, maxBlockers: 0, graceDays: 0 },
  }], frames: [] };
  expect(release("Ptop", ["health"])).toBe(false);
  expect(release("Ptop", ["title", "trend"])).toBe(false);
  expect(release("Ptop", ["title"], [idOf("Popen")])).toBe(false);
  expect(release("Ptop", fields)).toBe(true);
  expect(release("Popen", ["title"])).toBe(true);
  const output = read();
  expect(output?.projects[0]?.health).toEqual({ status: "off-track", reasons: ["milestone"] });
  expect(output?.projects[1]?.health).toBeUndefined();
  expect(JSON.stringify(output)).not.toMatch(/lastActivityAt|milestoneDueAt|threshold|sources|goals|preference/);
});

test("changed hidden descendants cannot inflate an approved project or change a denied field", () => {
  const { release, read, state } = fixture();
  release("Ptop", fields);
  release("Popen", fields, [idOf("Popen")]);
  release("Phidden", ["title"]);
  const before = read();
  state.overrides.push({ source: "desk", work: idOf("Phidden"), project: "Popen", mode: "include" });
  state.sources[0]!.rows[1]!.completed = true;
  expect(read()).toEqual(before);
  expect(read()?.projects[0]?.progress?.total).toBe(1);
  expect(read()?.projects[2]?.trends).toBeUndefined();
});

test("partial observations cannot enter new releases or sustain an old total, trend or attention figure", () => {
  for (const incomplete of [{ partial: true }, { cursor: "next" }]) {
    const { state, read, release } = fixture();
    release("Ptop", fields);
    release("Popen", fields, [idOf("Popen")]);
    recordTrends(state, projects, wallNow - day, { kind: "refresh", repositories: [], desk: true });
    expect(read()?.projects[0]?.progress?.total).toBe(1);
    Object.assign(state.sources[0]!, incomplete);
    expect(release("Popen", fields, [idOf("Popen")])).toBe(false);
    const displayed = read()?.projects;
    expect(displayed).toHaveLength(2);
    for (const row of displayed ?? []) {
      expect(row.progress).toMatchObject({ total: 0, progress: null });
      expect(row.attentionMinutes).toBeNull();
      expect(row.trends?.every(item => item.delta === null)).toBe(true);
    }
  }
});

test("ancestor approval starts descendant comparisons and reapproval cannot reuse the former grant", () => {
  const rows = projects.map(row => row.id === "Popen" ? { ...row, parent: "Phidden" } : row);
  const { state, release, read } = fixture(rows);
  const capture = (days: number, selected: PortfolioRelease["fields"]) => {
    expect(release("Ptop", selected)).toBe(true);
    recordTrends(state, rows, wallNow - days * day, {
      kind: "release", project: "Ptop", audience: "public", work: [], fields: selected,
    });
  };
  release("Popen", fields, [idOf("Popen")]);
  release("Phidden", fields);
  expect(read()).toBeUndefined();
  capture(7, fields);
  state.sources[0]!.rows[0]!.completed = true;
  const child = () => read()?.projects.find(row => row.id === "Popen");
  expect(child()?.trends?.find(row => row.days === 7)?.delta).toBe(1);
  capture(5, []);
  expect(read()).toBeUndefined();
  capture(3, ["title"]);
  expect(child()?.trends).toBeUndefined();
  capture(1, fields);
  state.sources[0]!.rows[0]!.completed = false;
  expect(child()?.trends).toEqual([{ days: 1, delta: -1 }, { days: 7, delta: null }, { days: 30, delta: null }]);
});

test("release capture only projects its audience while refresh covers every approved audience", () => {
  const { state, release, read } = fixture();
  for (const target of ["office", "public"] as const) {
    release("Ptop", fields, [], target);
    release("Popen", fields, [idOf("Popen")], target);
  }
  const office = state.releases!.find(row => row.audience === "office")!;
  const fingerprint = office.fingerprint;
  let checks = 0;
  Object.defineProperty(office, "fingerprint", { get() { checks++; return fingerprint; } });
  recordTrends(state, projects, wallNow - 7 * day, { kind: "release", project: "Popen", audience: "public", fields, work: [idOf("Popen")] });
  expect(checks).toBe(0);
  recordTrends(state, projects, wallNow - day, { kind: "refresh", desk: true, repositories: [] });
  state.sources[0]!.rows[0]!.completed = true;
  expect(read(wallDisplay("office"))?.projects[1]?.trends?.map(row => row.delta)).toEqual([1, null, null]);
  expect(read()?.projects[1]?.trends?.map(row => row.delta)).toEqual([1, 1, null]);
});

test("new contribution edges cannot disclose progress, trends or attention without fresh approval", () => {
  const rows = projects.map(row => ({ ...row, parent: null, contributesTo: [] as string[] }));
  const { state, release, read } = fixture(rows);
  release("Ptop", fields);
  release("Popen", fields, [idOf("Popen")]);
  const before = read();
  rows[1]!.contributesTo = ["Ptop"];
  recordTrends(state, rows, wallNow - day, { kind: "refresh", desk: true, repositories: [] });
  expect(read()?.projects[0]).toEqual(before?.projects[0]);
  expect(read()?.projects[1]?.contributesTo).toEqual([]);
  release("Popen", fields, [idOf("Popen")]);
  recordTrends(state, rows, wallNow - day, { kind: "release", project: "Popen", audience: "public", fields, work: [idOf("Popen")] });
  state.sources[0]!.rows[0]!.completed = true;
  expect(read()?.projects[0]).toMatchObject({ progress: { total: 1 }, attentionMinutes: 10 });
  expect(read()?.projects[0]?.trends?.[0]?.delta).toBe(1);
});
