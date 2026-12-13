import { z } from "zod";
import { ownEntries, permittedAudience, publishedTo, released, wallId, wallProjectId } from "./wall-audience";
import { somaId } from "./wall-history";

const goal = somaId.refine(id => id.startsWith("G"));
const project = z.object({
  id: wallProjectId, parent: wallProjectId.nullable(), contributesTo: z.array(wallProjectId),
  effectiveGoals: z.array(goal),
});
const source = z.object({
  version: z.literal(1), coverage: z.object({ projects: z.literal("ready") }), projects: z.array(project).max(1024),
});
const recordId = z.union([wallProjectId, somaId]);
const weight = z.number().positive().optional().catch(undefined);
const record = z.object({
  id: recordId, publishedTo, mode: z.enum(["activity", "equal", "weighted"]).default("activity"), directWeight: weight,
});
const link = z.object({ from: recordId, to: recordId, publishedTo, weight });
const assignment = z.object({ id: wallProjectId, publishedTo });
const work = z.object({ id: wallId, completed: z.boolean().nullable(), projects: z.unknown(), publishedTo });

type Project = z.infer<typeof project>;
type Grant = Omit<z.infer<typeof record>, "publishedTo">;
type Link = Omit<z.infer<typeof link>, "publishedTo">;
type Status = Map<string, boolean | null>;
interface Part { progress: number | null; weight?: number }
type Audience = NonNullable<ReturnType<typeof permittedAudience>>;

export function orderedProjects(projects: Project[]) {
  const ids = new Set(projects.map(row => row.id));
  if (ids.size !== projects.length) return null;
  const parents = new Map<string, string[]>();
  const pending = new Map<string, number>();
  for (const { id, parent, contributesTo, effectiveGoals } of projects) {
    const targets = parent === null ? contributesTo : [parent, ...contributesTo];
    if (new Set(targets).size !== targets.length || new Set(effectiveGoals).size !== effectiveGoals.length) return null;
    parents.set(id, targets);
    for (const target of targets) {
      if (!ids.has(target)) return null;
      pending.set(target, (pending.get(target) ?? 0) + 1);
    }
  }
  const order = [...ids].filter(id => !pending.has(id));
  for (const child of order) {
    for (const parent of parents.get(child) ?? []) {
      const count = (pending.get(parent) ?? 0) - 1;
      pending.set(parent, count);
      if (count === 0) order.push(parent);
    }
  }
  return order.length === ids.size ? order : null;
}

function allowedLink({ from, to }: Link, projects: Map<string, Project>) {
  const child = projects.get(from);
  return child
    ? child.parent === to || child.contributesTo.includes(to) || child.effectiveGoals.includes(to)
    : from.startsWith("G") && to.startsWith("M");
}

function include(direct: Map<string, Set<string>>, statuses: Status, project: string, row: { id: string; completed: boolean | null }) {
  const ids = direct.get(project) ?? new Set();
  ids.add(row.id);
  direct.set(project, ids);
  const prior = statuses.get(row.id);
  statuses.set(row.id, prior === undefined || prior === row.completed ? row.completed : null);
}

function assignments(entries: unknown[], audience: Audience, visible: Set<string>) {
  const statuses: Status = new Map();
  const direct = new Map<string, Set<string>>();
  for (const entry of entries) {
    const row = released(work, entry, audience);
    if (!row) continue;
    for (const ref of ownEntries(row.projects) ?? []) {
      const project = released(assignment, ref, audience);
      if (!project || !visible.has(project.id)) continue;
      include(direct, statuses, project.id, row);
    }
  }
  return { direct, statuses };
}

function activity(ids: Set<string>, statuses: Status) {
  let completed = 0;
  let unknown = 0;
  for (const id of ids) {
    const done = statuses.get(id);
    if (done === true) completed++;
    else if (done !== false) unknown++;
  }
  return { total: ids.size, completed, unknown, progress: ids.size && !unknown ? completed / ids.size : null };
}

function average(mode: Grant["mode"], parts: Part[]) {
  let numerator = 0;
  let denominator = 0;
  for (const { progress, weight } of parts) {
    const factor = mode === "equal" ? 1 : weight;
    if (progress === null || factor === undefined) return null;
    numerator += progress * factor;
    denominator += factor;
  }
  return Number.isFinite(denominator) && denominator > 0 ? numerator / denominator : null;
}

interface Facts { source: unknown; records: unknown; links: unknown; work: unknown }

export function portfolioProgress(authority: unknown, input: Facts, now: number) {
  const audience = permittedAudience(authority, now);
  const parsed = source.safeParse(input.source);
  const records = ownEntries(input.records);
  const grants = ownEntries(input.links);
  const entries = ownEntries(input.work);
  if (!audience || !parsed.success || !records || !grants || !entries) return null;
  const order = orderedProjects(parsed.data.projects);
  if (!order) return null;
  const projects = new Map(parsed.data.projects.map(row => [row.id, row]));
  const visible = new Map<string, Grant>();
  for (const entry of records) {
    const row = released(record, entry, audience);
    if (!row || (row.id.startsWith("P") && !projects.has(row.id))) continue;
    if (visible.has(row.id)) return null;
    visible.set(row.id, row);
  }
  const links: Link[] = [];
  const seen = new Set<string>();
  for (const entry of grants) {
    const edge = released(link, entry, audience);
    if (!edge || !visible.has(edge.from) || !visible.has(edge.to) || !allowedLink(edge, projects)) continue;
    const key = edge.from + "/" + edge.to;
    if (seen.has(key)) return null;
    seen.add(key);
    links.push(edge);
  }
  return aggregate(order, projects, visible, links, assignments(entries, audience, new Set(visible.keys())));
}

export function privateProgress(
  rows: (Project & { mode?: Grant["mode"]; weights?: Record<string, number>; directWeight?: number })[],
  objectives: { id: string; kind: string }[], memberships: Link[], items: { id: string; projects: string[]; completed: boolean | null }[],
) {
  const order = orderedProjects(rows);
  if (!order) return null;
  const projects = new Map(rows.map(row => [row.id, row]));
  const visible = new Map<string, Grant>();
  const links: Link[] = [];
  for (const { id, kind } of objectives) if (kind !== "project") visible.set(id, { id, mode: "activity" });
  for (const { from, to } of memberships) {
    if (visible.has(from) && visible.has(to) && from.startsWith("G") && to.startsWith("M")) links.push({ from, to });
  }
  for (const { id, mode = "activity", directWeight, weights, parent, contributesTo, effectiveGoals } of rows) {
    visible.set(id, { id, mode, directWeight });
    for (const to of parent ? [parent, ...contributesTo] : contributesTo) links.push({ from: id, to, weight: weights?.[to] });
    for (const to of effectiveGoals) if (visible.has(to)) links.push({ from: id, to });
  }
  const direct = new Map<string, Set<string>>();
  const statuses: Status = new Map();
  for (const item of items) {
    for (const id of item.projects) {
      if (projects.has(id)) include(direct, statuses, id, item);
    }
  }
  return aggregate(order, projects, visible, links, { direct, statuses });
}

function aggregate(order: string[], projects: Map<string, Project>, visible: Map<string, Grant>, links: Link[],
  { direct, statuses }: ReturnType<typeof assignments>) {
  const children = Map.groupBy(links, row => row.to);
  const byId = new Map<string, Set<string>>();
  const totals = new Map<string, ReturnType<typeof activity>>();
  for (const id of [...visible.keys()].sort()) if (!projects.has(id)) order.push(id);
  for (const id of order) {
    const grant = visible.get(id);
    if (!grant) continue;
    const ids = new Set(direct.get(id));
    const parts: Part[] = [];
    const edges = children.get(id) ?? [];
    if (ids.size) parts.push({ progress: activity(ids, statuses).progress, weight: grant.directWeight });
    for (const { from, weight } of edges) {
      const related = id.startsWith("G") ? direct : byId;
      for (const key of related.get(from) ?? []) ids.add(key);
      parts.push({ progress: totals.get(from)?.progress ?? null, weight });
    }
    const result = activity(ids, statuses);
    if (projects.has(id) && edges.length && grant.mode !== "activity") result.progress = average(grant.mode, parts);
    byId.set(id, ids);
    totals.set(id, result);
  }
  return [...visible.keys()].map(id => {
    const result = totals.get(id);
    if (!result) throw new Error("Missing progress for a visible record");
    return { id, ...result };
  });
}
