import { expect, test } from "bun:test";
import { unregistered, wallDisplay, wallNow } from "../fixtures/wall-audience";
import { portfolioProgress, privateProgress } from "../portfolio-progress";

const publishedTo = ["personal", "office", "public"];
const privateOnly = ["personal"];

function project(id: string, parent: string | null = null, contributesTo: string[] = [], effectiveGoals = ["G1"]) {
  return { id, parent, contributesTo, effectiveGoals };
}

function link(from: string, to: string, weight?: number) {
  return { from, to, weight, publishedTo };
}

function work(id: string, completed: boolean | null, ...ids: string[]) {
  return { id, completed, projects: ids.map(id => ({ id, publishedTo })), publishedTo };
}

function fixture(mode = "activity") {
  const projects = [project("P0"), project("P1", "P0"), project("P2", "P0"), project("P3", "P1", ["P2"], ["G2"])];
  return {
    source: { version: 1, coverage: { projects: "ready" }, projects },
    records: ["P0", "P1", "P2", "P3", "G1", "G2", "M1"].map(id => ({ id, publishedTo, mode: id === "P0" ? mode : undefined })),
    links: [
      link("P1", "P0", 3), link("P2", "P0", 1), link("P3", "P1"), link("P3", "P2"),
      link("P0", "G1"), link("P1", "G1"), link("P2", "G1"), link("P3", "G2"),
      link("G1", "M1"), link("G2", "M1"),
    ],
    work: [work("a", true, "P1", "P2"), work("b", false, "P2"), work("c", true, "P3")],
  };
}

const read = (data: ReturnType<typeof fixture>, authority: unknown = unregistered) =>
  portfolioProgress(authority, data, wallNow);

test("only effective goal memberships carry direct work, even through a diamond", () => {
  const input = fixture();
  input.links.push(link("P3", "G1"));
  input.work.push(work("a", true, "P3"));
  expect(read(input)).toEqual([
    { id: "P0", total: 3, completed: 2, unknown: 0, progress: 2 / 3 },
    { id: "P1", total: 2, completed: 2, unknown: 0, progress: 1 },
    { id: "P2", total: 3, completed: 2, unknown: 0, progress: 2 / 3 },
    { id: "P3", total: 2, completed: 2, unknown: 0, progress: 1 },
    { id: "G1", total: 2, completed: 1, unknown: 0, progress: 0.5 },
    { id: "G2", total: 2, completed: 2, unknown: 0, progress: 1 },
    { id: "M1", total: 3, completed: 2, unknown: 0, progress: 2 / 3 },
  ]);
});

test("per-parent averaging changes progress while preserving distinct counts", () => {
  const equal = read(fixture("equal"))?.[0];
  const weighted = read(fixture("weighted"))?.[0];
  expect(equal).toMatchObject({ total: 3, completed: 2 });
  expect(equal?.progress).toBeCloseTo((1 + 2 / 3) / 2);
  expect(weighted?.progress).toBeCloseTo((3 + 2 / 3) / 4);
  const direct = fixture("equal");
  direct.work.push(work("d", false, "P0"));
  expect(read(direct)?.[0]?.progress).toBeCloseTo((1 + 2 / 3) / 3);
});

test("unknown completion, conflicting duplicates, missing weights and empty sets never imply zero progress", () => {
  const input = fixture();
  input.work.push(work("b", true, "P2"), work("d", null, "P1"));
  expect(read(input)?.[0]).toMatchObject({ progress: null, unknown: 2, total: 4 });
  input.work = [];
  expect(read(input)?.[0]).toMatchObject({ total: 0, progress: null });
  const weighted = fixture("weighted");
  weighted.links[0] = link("P1", "P0");
  expect(read(weighted)?.[0]?.progress).toBeNull();
  expect(read(weighted)?.[1]?.progress).toBe(1);
});

test("bad hierarchy, unavailable source and ambiguous grants fail closed", () => {
  const invalid = [
    project("P0", "P3"), project("P0", null, ["P3"]), project("P0", "P8"),
    project("P1"), project("P0", "P1", ["P1"]), project("P0", null, ["P9"]),
  ];
  for (const bad of invalid) {
    const input = fixture();
    input.source.projects[0] = bad;
    expect(read(input)).toBeNull();
  }
  const duplicate = fixture();
  duplicate.links.push(link("P1", "P0", 7));
  expect(read(duplicate)).toBeNull();
  const missing = fixture();
  missing.source.coverage.projects = "unavailable";
  expect(read(missing)).toBeNull();
});

test("filter hidden projects, edges, work and assignments before all counts and averages", () => {
  const baseline = fixture("weighted");
  const expanded = fixture("weighted");
  expanded.source.projects.push(project("P4", "P0"));
  expanded.records.push({ id: "P4", publishedTo: privateOnly, mode: undefined });
  expanded.links.push(link("P4", "P0", 100), link("P4", "G1"));
  const hiddenAssignment = work("y", true, "P1");
  hiddenAssignment.projects = [{ id: "P1", publishedTo: privateOnly }];
  expanded.work.push(work("x", false, "P4"), hiddenAssignment, { ...work("a", false, "P1"), publishedTo: privateOnly });
  expect(read(expanded)).toEqual(read(baseline));
  expect(read(expanded, wallDisplay("office"))).toEqual(read(baseline));
  expect(read(expanded, wallDisplay("personal"))?.[0]).toMatchObject({ total: 5, unknown: 1 });
  expanded.links[3] = { ...link("P3", "P2"), publishedTo: privateOnly };
  expect(read(expanded)?.[2]?.total).toBe(2);
  expect(read(expanded, { ...wallDisplay("personal"), revoked: true })).toBeNull();
});

test("invalid weights preserve counts and make only weighted progress unknown", () => {
  for (const weight of [0, -1, Infinity, NaN]) {
    const input = fixture("weighted");
    input.links[1] = link("P2", "P0", weight);
    expect(read(input)?.[0]).toMatchObject({ id: "P0", total: 3, completed: 2, progress: null });
    const direct = fixture("weighted");
    direct.work.push(work("own", false, "P0"));
    direct.records = direct.records.map(row => ({ ...row, directWeight: weight }));
    expect(read(direct)?.[0]).toMatchObject({ id: "P0", total: 4, completed: 2, progress: null });
    const activity = fixture();
    activity.links[1] = link("P2", "P0", weight);
    expect(read(activity)).toEqual(read(fixture()));
  }
});

test("private reading reuses distinct work, weighted children and effective goals without display grants", () => {
  const projects = [
    { ...project("P0"), mode: "weighted" as const },
    { ...project("P1", "P0"), weights: { P0: 1 } },
    { ...project("P2", "P0", [], []), weights: { P0: 3 } },
  ];
  const totals = privateProgress(projects, [{ id: "G1", kind: "goal" }, { id: "M1", kind: "mission" }],
    [{ from: "G1", to: "M1" }], [
      { id: "shared", completed: true, projects: ["P1", "P2"] },
      { id: "excluded", completed: false, projects: ["P2"] },
    ]);
  expect(totals?.find(row => row.id === "P0")).toMatchObject({ total: 2, completed: 1, progress: 0.625 });
  expect(totals?.find(row => row.id === "G1")).toMatchObject({ total: 1, completed: 1, progress: 1 });
  expect(totals?.find(row => row.id === "M1")).toMatchObject({ total: 1, completed: 1, progress: 1 });
});
