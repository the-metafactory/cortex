import { afterAll, beforeAll, expect, test } from "bun:test";
import { activity, strategyFixture, task } from "../fixtures/wall-strategy";
import { clock, at } from "../fixtures/wall-readings";
import { unregistered, wallDisplay, wallNow } from "../fixtures/wall-audience";
import { projectWallStrategy, wallSelection } from "../wall-strategy";

let rig: Awaited<ReturnType<typeof strategyFixture>>;
beforeAll(async () => { rig = await strategyFixture(); });
afterAll(async () => { await rig.close(); });
const current = { view: "current" };

test("portfolio keeps unknown missions, counts a diamond once and preserves approved direct weights", () => {
  const result = rig.read({}, "personal", [...activity, ...activity]);
  expect(result).toMatchObject({ view: "portfolio", horizon: "today", comparison: "baseline" });
  expect(result.totals).toEqual({ mission: 2, goal: 2, project: 2, work: 5 });
  expect(result.links.at(-1)).toMatchObject({ from: "P1", to: "G2", primary: false });
  expect(result.rollups.find(row => row.id === "M1")).toMatchObject({ projects: 1, goals: 2, work: 2, directWeight: 1 });
  expect(result.rollups.find(row => row.id === "G2")).toMatchObject({ projects: 1, work: 2, directWeight: 0.5 });
  expect(result.records.find(row => row.id === "G2")?.assessment).toBe("unknown");
  expect(JSON.stringify(result)).not.toMatch(/progress|percent|completion/i);
});

test("current follows only explicit projects and ancestors, preserving unlinked work and typed identities", () => {
  const result = rig.read(current);
  expect(result.totals).toEqual({ mission: 1, goal: 2, project: 1, work: 2 });
  expect(result.work.map(row => [row.kind, row.id, row.projects])).toEqual([["task", "a", ["P1"]], ["run", "a", ["P1"]]]);
  const sameTitle = rig.read(current, "personal", [{ ...task, active: true }]);
  expect(sameTitle.records).toEqual([]);
  expect(sameTitle.measurements).toEqual([]);
  expect(sameTitle.rules).toEqual([]);
  expect(sameTitle.work[0]?.projects).toEqual([]);
});

test("local horizons handle Sunday, interval overlap, the DST gap and the exclusive thirtieth midnight", () => {
  const ids = (horizon: string, zone = "Europe/Zurich") =>
    rig.read({ ...current, horizon }, "personal", activity, zone).work.map(row => row.id);
  expect(ids("today")).toEqual(["a", "a"]);
  expect(ids("this-week", "UTC")).toEqual(["a", "a", "b"]);
  expect(ids("this-week")).toEqual(["a", "a"]);
  expect(ids("next-30-days")).toEqual(["a", "a", "b", "c"]);
  const now = Date.parse("2024-03-31T01:00:00Z");
  const rows = [
    { ...task, start: "2024-03-30T22:30:00Z", end: "2024-03-30T23:00:00Z" },
    { ...task, id: "b", start: "2024-03-30T22:30:00Z", end: new Date(now).toISOString() },
    { ...task, id: "c", start: new Date(now).toISOString(), end: "2024-03-31T02:00:00Z" },
    { ...task, id: "d", due: "2024-03-31T22:00:00Z" },
  ];
  const select = (horizon: string) => rig.read({ ...current, horizon }, "personal", rows, "Europe/Zurich", now);
  expect(select("now").work.map(row => row.id)).toEqual(["c"]);
  expect(select("today").work.map(row => row.id)).toEqual(["b", "c"]);
});

test("ranked reasons retain their evidence and filter records and work independently", () => {
  const view = "exceptions";
  const result = rig.read({ view });
  expect(result.exceptions.map(row => row.reason)).toEqual([
    "missed-deadline", "overdue-review", "worsening-trend", "at-risk", "blocked",
    "assessment-disagreement", "never-measured", "stale", "neglected", "unlinked-project",
  ]);
  expect(result.exceptions.find(row => row.reason === "assessment-disagreement")).toMatchObject({
    ruleId: "rule1", record: "G1", measurement: "latency",
  });
  for (const severity of ["critical", "warning", "attention", "informational"]) {
    const filtered = rig.read({ view, severity });
    expect(filtered.exceptions).toEqual(result.exceptions.filter(row => row.severity === severity));
  }
  expect(rig.read({ view, severity: "informational" }).records.map(row => row.id)).toEqual(["P2"]);
  const overdue = [{ ...task, due: at(30) }];
  expect(rig.read({ ...current, horizon: "now" }, "personal", overdue).work).toEqual([]);
  expect(rig.read({ view, severity: "critical" }, "personal", overdue).work).toHaveLength(1);
  expect(rig.read({ view }, "personal", [], "UTC", clock + 7200000).rules).toEqual([]);
});

test("Needs you admits only explicit released principal decisions, preserving exact key case across views", () => {
  const add = (id: string, principal: boolean, attentionKey?: string) => ({
    ...task, id, wait: { principal, attentionKey, publishedTo: task.publishedTo },
  });
  const rows = [...activity, add("x", false, "other"), add("y", true), add("z", true, "Review:1"), add("bad", true, " review:1"), add("invalid", true, "ranger:bogus")];
  const decisions = rig.read(current, "personal", rows).needsYou;
  expect(decisions.map(row => row.attentionKey)).toEqual(["review:1", "Review:1"]);
  expect(rig.read({}, "office").needsYou).toEqual([]);
});

test("Office retains the published task and deadline when its only project is private", () => {
  const catalog = structuredClone(rig.catalog);
  const project = catalog.records.find(row => row.id === "P1");
  if (project?.kind !== "project") throw new Error("Missing project fixture");
  const request = {
    authority: wallDisplay("office"), catalog, work: [activity[0]], now: wallNow, timeZone: "UTC", selection: current,
  };
  expect(projectWallStrategy(request)?.work[0]?.projects).toEqual(["P1"]);
  project.share = [];
  const result = projectWallStrategy(request);
  expect(result?.work).toEqual([{ kind: "task", id: task.id, title: task.title, active: true, blocked: true, due: at(1), projects: [] }]);
  expect(result?.needsYou).toEqual([]);
  expect(result?.records).toEqual([]);
  expect(JSON.stringify(result)).not.toContain("P1");
});

test("hidden records, edges, work, values and wait keys have no effect on released strategy", () => {
  const display = wallDisplay("office");
  const read = (catalog: typeof rig.catalog, work: unknown) => projectWallStrategy({
    authority: display, catalog, work, now: wallNow, timeZone: "UTC",
  });
  const clean = read(rig.catalog, activity);
  expect(clean?.measurements).toEqual([{ goal: "G1", id: "latency", masked: true }]);
  expect(clean?.exceptions.some(row => row.measurement)).toBe(false);
  const hidden = { ...task, id: "private", publishedTo: ["personal"], blocked: true };
  const inherited = Object.assign(Object.create({ publishedTo: ["office"] }), { kind: "task", id: "foreign", title: "Hidden" });
  const work = activity.map(row => ({
    ...row, secret: "credentials", projects: [...(row.projects ?? []), { id: "P2", publishedTo: ["personal"] },
      { id: "P3", publishedTo: ["office"] }, { id: "G1", publishedTo: ["office"] }],
  }));
  const catalog = structuredClone(rig.catalog);
  catalog.records.push({ id: "P3", title: "Hidden", kind: "project", source: "threva", lifecycle: "active", share: [] });
  catalog.links.push({ from: "P2", to: "M1", origin: "confirmed", primary: true, share: [], weight: 0.3 });
  catalog.history = [];
  expect(read(catalog, [hidden, inherited, ...work])).toEqual(clean);
  expect(JSON.stringify(clean)).not.toMatch(/M2|Hidden|weight|review:1|latency.*min"|credentials|publishedTo|audit|survey/i);
  expect(rig.read({}, "public").totals).toEqual({ mission: 0, goal: 0, project: 0, work: 0 });
});

test("invalid selection, expired lease and malformed zones fail closed", () => {
  for (const selection of [{ view: "all" }, { comparison: "yesterday" }, { horizon: "month" }, { severity: "low" }, { audience: "personal" }]) {
    expect(wallSelection.safeParse(selection).success).toBe(false);
  }
  const request = { catalog: rig.catalog, work: [], now: wallNow, timeZone: "UTC" };
  expect(projectWallStrategy({ ...request, authority: wallDisplay("office"), now: wallNow + 15000 })).toBeNull();
  for (const authority of [unregistered, wallDisplay("personal")]) {
    expect(projectWallStrategy({ ...request, authority })).not.toBeNull();
    expect(projectWallStrategy({ ...request, authority, timeZone: "Bad/Zone" })).toBeNull();
  }
});

test("inactive parents stay outside the active portfolio even with an active child", () => {
  const catalog = structuredClone(rig.catalog);
  const goal = catalog.records.find(row => row.id === "G1");
  if (goal?.kind !== "goal") throw new Error("Missing goal fixture");
  goal.lifecycle = "dropped";
  const portfolio = projectWallStrategy({ authority: wallDisplay("personal"), catalog, work: activity, now: wallNow, timeZone: "UTC" });
  expect(portfolio?.totals.goal).toBe(1);
  expect(portfolio?.measurements).toEqual([]);
  expect(portfolio?.rules).toEqual([]);
  expect(JSON.stringify(portfolio)).not.toContain("G1");
});

test("source failures and unavailable readings carry distinct evidence", () => {
  const catalog = structuredClone(rig.catalog);
  catalog.history.push({ id: "G1", input: { type: "availability", measurement: "audit", available: false, at: at(1) } });
  catalog.coverage.missions = "unavailable";
  catalog.records = catalog.records.filter(row => row.kind !== "mission");
  catalog.links = catalog.links.filter(edge => !edge.to.startsWith("M"));
  const result = projectWallStrategy({
    authority: wallDisplay("personal"), catalog, work: [], now: wallNow, timeZone: "UTC", selection: { view: "exceptions" },
  });
  const unavailable = result?.exceptions.filter(row => row.reason === "unavailable");
  expect(unavailable).toEqual([
    { severity: "attention", reason: "unavailable", source: "missions" },
    { severity: "attention", reason: "unavailable", record: "G1", measurement: "audit" },
  ]);
  expect(result?.coverage.measurements).toBe("partial");
});
