import { z } from "zod";
import { projectWallCatalog } from "./wall-catalog";
import { severity, wallExceptions, type CatalogProjection } from "./wall-exceptions";
import { comparisonPeriod } from "./wall-readings";
import { horizon, selectHorizon, wallWork, type Work } from "./wall-work";

export const wallSelection = z.strictObject({
  view: z.enum(["portfolio", "current", "exceptions"]).default("portfolio"),
  horizon: horizon.default("today"),
  comparison: comparisonPeriod.default("baseline"),
  severity: severity.optional(),
});

type Records = CatalogProjection["records"];
type Links = CatalogProjection["links"];

function totals(records: Records, work: Work[]) {
  const counts = { mission: 0, goal: 0, project: 0 };
  for (const row of records) counts[row.kind]++;
  return { ...counts, work: work.length };
}

function rollups(records: Records, links: Links, work: Work[]) {
  const children = Map.groupBy(links, edge => edge.to);
  const byProject = new Map<string, Set<Work>>();
  for (const row of work) {
    for (const project of row.projects) {
      const group = byProject.get(project) ?? new Set<Work>();
      group.add(row);
      byProject.set(project, group);
    }
  }
  const kinds = new Map(records.map(row => [row.id, row.kind]));
  return records.map(({ id }) => {
    const direct = children.get(id) ?? [];
    const descendants = new Set(direct.map(link => link.from));
    const related = new Set(byProject.get(id));
    let projects = 0;
    for (const child of descendants) {
      if (kinds.get(child) === "project") projects++;
      for (const row of byProject.get(child) ?? []) related.add(row);
      for (const edge of children.get(child) ?? []) descendants.add(edge.from);
    }
    const weights = direct.flatMap(edge => edge.weight === undefined ? [] : [edge.weight]);
    const sum = weights.reduce((total, value) => total + value, 0);
    return {
      id, goals: descendants.size - projects, projects, work: related.size,
      ...(weights.length && { weightedLinks: weights.length, directWeight: Number.isFinite(sum) ? sum : null }),
    };
  });
}

function related(catalog: CatalogProjection, work: Work[], selected: Set<string>) {
  const parents = Map.groupBy(catalog.links, edge => edge.from);
  for (const row of work) for (const project of row.projects) selected.add(project);
  for (const child of selected) for (const edge of parents.get(child) ?? []) selected.add(edge.to);
  return selectRecords(catalog, selected);
}

function selectRecords(catalog: CatalogProjection, selected: Set<string>) {
  const records = catalog.records.filter(row => selected.has(row.id));
  const links = catalog.links.filter(edge => selected.has(edge.from) && selected.has(edge.to))
    .sort((a, b) => Number(b.primary) - Number(a.primary));
  const measurements = catalog.measurements.filter(row => selected.has(row.goal));
  const ids = new Set(measurements.map(row => row.id));
  const rules = catalog.rules.filter(row => ids.has(row.measurement));
  return { records, links, measurements, rules };
}

function needsYou(work: Work[]) {
  const keys = new Set<string>();
  return work.flatMap(({ attentionKey, id, kind, title }) => {
    if (!attentionKey || keys.has(attentionKey)) return [];
    keys.add(attentionKey);
    return [{ attentionKey, id, kind, title }];
  });
}

interface StrategyRequest {
  authority: unknown;
  catalog: Parameters<typeof projectWallCatalog>[1];
  work: unknown;
  now: number;
  timeZone: string;
  selection?: unknown;
}

export function projectWallStrategy({
  authority, catalog: input, work: facts, now, timeZone, selection = {},
}: StrategyRequest) {
  const query = wallSelection.safeParse(selection);
  if (!query.success || typeof timeZone !== "string" || !Number.isFinite(new Date(now).getTime())) return null;
  const { view, horizon, comparison, severity } = query.data;
  const catalog = projectWallCatalog(authority, input, now, comparison);
  if (!catalog) return null;
  const matches = selectHorizon(now, timeZone, horizon);
  if (!matches) return null;
  const projects = new Set(catalog.records.filter(row => row.kind === "project").map(row => row.id));
  const visible = wallWork(facts, catalog.audience, projects);
  if (!visible) return null;
  const active = catalog.records.filter(row => row.lifecycle === "active" || row.lifecycle === "unknown");
  const portfolio = new Set(active.map(row => row.id));
  let work = visible;
  const selected = new Set<string>();
  if (view === "portfolio") {
    work = visible.map(row => ({ ...row, projects: row.projects.filter(id => portfolio.has(id)) }));
  }
  if (view === "current") work = visible.filter(matches);
  const scope = view === "portfolio" ? selectRecords(catalog, portfolio)
    : view === "current" ? related(catalog, work, selected) : undefined;
  const exceptions = wallExceptions(scope ? { ...scope, coverage: catalog.coverage } : catalog, work, now, severity);
  if (view === "exceptions") {
    const keys = new Set<string>();
    for (const row of exceptions) {
      if (row.record) selected.add(row.record);
      if (row.work) keys.add(row.work.kind + "/" + row.work.id);
    }
    work = visible.filter(row => keys.has(row.kind + "/" + row.id));
  }
  const result = scope ?? related(catalog, work, selected);
  return {
    ...query.data, timeZone, coverage: catalog.coverage, ...result, work, exceptions, needsYou: needsYou(visible),
    totals: totals(result.records, work), rollups: rollups(result.records, result.links, work),
  };
}
