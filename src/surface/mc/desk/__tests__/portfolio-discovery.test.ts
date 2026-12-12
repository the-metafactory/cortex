import { expect, test } from "bun:test";
import { discoveryRequest, reconcileDiscovery, type DiscoveryState, type DiscoveryPage } from "../portfolio-discovery";

const source = "github:github.com/example/media";
const projects = ["Pfilm", "Pnews", "Pold"].map(id => ({ id, title: id.slice(1), lifecycle: "active" }));
function fixture(): DiscoveryState {
  return {
    sources: [{
      source, stamp: "ticked", observedAt: 123, cursor: null, partial: false, rows: [
        { key: "1", title: "Root", parent: null, labels: [], paths: [], completed: false },
        { key: "2", title: "Linked", parent: "1", labels: ["shared"], paths: ["news/video", "films/demo"], completed: true },
        { key: "3", title: "Uncertain", parent: null, labels: [], paths: ["newsroom/demo"], completed: null },
      ],
    }],
    rules: [
      { source, project: "Pnews", pathPrefix: "news" },
      { source, project: "Pfilm", pathPrefix: "films", map: 1, label: "shared" },
      { source, project: "Pold", pathPrefix: "archived" },
    ],
    overrides: [], decisions: [],
  };
}

test("shared matches, manual changes and stale candidates are deterministic without structural writes", () => {
  const state = fixture();
  const links = () => reconcileDiscovery(state, projects);
  const discovered = links();
  const work = discovered.work?.find(row => row.title === "Linked");
  expect(work?.projects).toEqual(["Pfilm", "Pnews"]);
  expect(discovered.work?.find(row => row.title === "Uncertain")?.projects).toEqual([]);
  expect(discovered.inbox.filter(row => row.kind === "stale").map(row => row.project)).toEqual(["Pold"]);
  if (!work) throw new Error("missing shared work");
  state.overrides.push({ source, work: work.id, project: "Pnews", mode: "exclude" });
  const before = structuredClone({ state, projects });
  const first = links();
  expect(links()).toEqual(first);
  expect({ state, projects }).toEqual(before);
  expect(first.work?.filter(row => row.id === work.id)).toEqual([{ ...work, projects: ["Pfilm"] }]);
  state.overrides.push({ source, work: work.id, project: "Pold", mode: "include" });
  expect(links().work?.find(row => row.id === work.id)?.projects).toEqual(["Pfilm", "Pold"]);
});

test("partial reads never imply stale projects and absent strategy never creates one", () => {
  const state = fixture();
  const page: DiscoveryPage = state.sources[0]!;
  page.cursor = "next";
  expect(reconcileDiscovery(state, projects).inbox.some(row => row.kind === "stale")).toBe(false);
  page.cursor = null;
  page.partial = true;
  expect(reconcileDiscovery(state, projects).inbox.some(row => row.kind === "stale")).toBe(false);
  const empty = reconcileDiscovery(state, []);
  expect(empty.inbox.map(row => row.kind)).toEqual(["project"]);
  expect(empty.work?.every(row => row.projects.length === 0)).toBe(true);
  expect(reconcileDiscovery({ ...state, sources: [] }, projects).work).toBeNull();
});

test("mapping checks exact parent, label and path and does not infer from a matching title", () => {
  const state = fixture();
  const row = state.sources[0]!.rows[1]!;
  row.title = "film";
  for (const changes of [{ labels: ["Shared"] }, { parent: null }, { paths: ["films-new"] }]) {
    const snapshot = fixture();
    snapshot.sources[0]!.rows[1] = { ...row, ...changes };
    expect(reconcileDiscovery(snapshot, projects).work?.find(entry => entry.title === "film")?.projects).not.toContain("Pfilm");
  }
});

test("rule inputs cannot request ambiguous paths, unsupported scopes or unapproved action", () => {
  const edit = (rule: unknown, approved = true) => discoveryRequest.safeParse({
    expectedVersion: "a".repeat(64), approved, action: { kind: "rule", rule, enabled: true },
  }).success;
  const rule = fixture().rules[0]!;
  expect(edit(rule)).toBe(true);
  expect(edit(rule, false)).toBe(false);
  for (const pathPrefix of ["", "../folder", "folder/.", "news//videos", "/home", "news\\videos"]) expect(edit({ ...rule, pathPrefix })).toBe(false);
  for (const invalid of [{ source: "github:other/example/media" }, { extra: true }, { map: -1 }, { label: "" }]) expect(edit({ ...rule, ...invalid })).toBe(false);
});

test("a partial source does not suppress stale suggestions for a complete source", () => {
  const state = fixture();
  state.sources.push({ source: "desk", partial: true, cursor: null, stamp: "local", observedAt: 123, rows: [] });
  state.rules.push({ source: "desk", project: "Pold" });
  const stale = reconcileDiscovery(state, projects).inbox.filter(row => row.kind === "stale");
  expect(stale.map(row => [row.source, row.project])).toEqual([[source, "Pold"]]);
});
