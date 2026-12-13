import type { PortfolioDiscoveryRequest, PortfolioRelease, PortfolioWork, WallAudience, WallCatalog, WallPortfolio } from "../../../desk-api";
import { discoveryHash, reconcileDiscovery, type DiscoveryState } from "./portfolio-discovery";
import { orderedProjects, privateProgress } from "./portfolio-progress";
import { evaluateHealth } from "./portfolio-health";
import { audience, permittedAudience } from "./wall-audience";
import { DAY_MS } from "./time";

type Projects = NonNullable<WallCatalog["portfolio"]>["projects"];
type Project = Projects[number];
type Field = PortfolioRelease["fields"][number];
type Grant = NonNullable<DiscoveryState["releases"]>[number];
type Output = WallPortfolio["projects"][number];
type Trigger = Extract<PortfolioDiscoveryRequest["action"], { kind: "release" | "refresh" }>;
type Attention = (project: string, ids: ReadonlySet<string>) => number | null;

function fingerprint({ id, title, parent }: Project) {
  return discoveryHash([id, title, parent]);
}

function items(state: DiscoveryState, work: PortfolioWork[] | null) {
  const sources = new Map(state.sources.filter(row => !row.partial && !row.cursor)
    .map(row => [row.source, discoveryHash([row.source, row.stamp])]));
  const result = new Map<string, { stamp: string; row: PortfolioWork }>();
  for (const row of work ?? []) {
    const stamp = sources.get(row.source);
    if (stamp) result.set(row.id, { row, stamp });
  }
  return result;
}

export function releaseProject(state: DiscoveryState, projects: Projects, work: PortfolioWork[] | null,
  input: PortfolioRelease, requestId: string) {
  const { project, audience, fields, work: ids } = input;
  const kept = state.releases?.filter(row => row.project !== project || row.audience !== audience) ?? [];
  if (!fields.length) {
    if (ids.length) return false;
    state.releases = kept;
    return true;
  }
  const row = projects.find(row => row.id === project && row.lifecycle !== "archived");
  if (!row || !fields.includes("title") || new Set(fields).size !== fields.length || new Set(ids).size !== ids.length) return false;
  if (!fields.includes("progress") && (fields.includes("trend") || fields.includes("health") || (ids.length && !fields.includes("attention")))) return false;
  const eligible = items(state, work);
  const stamps: Record<string, string> = {};
  for (const id of ids) {
    const item = eligible.get(id);
    if (!item?.row.projects.includes(project)) return false;
    stamps[id] = item.stamp;
  }
  kept.push({
    project, audience, fields, work: ids, stamps, requestId,
    fingerprint: fingerprint(row), contributions: row.contributesTo, samples: [],
  });
  state.releases = kept;
  return true;
}

function forAudience(state: DiscoveryState, projects: Projects, target: WallAudience, work: PortfolioWork[] | null, trigger?: Trigger) {
  const order = orderedProjects(projects);
  if (!order) return;
  const byId = new Map(projects.map(row => [row.id, row]));
  const lineage = new Map<string, string>();
  const affected = new Set<string>();
  const permitted = new Map<string, Set<Field>>();
  const grants = new Map<string, Grant>();
  const approved = new Map<string, PortfolioWork[]>();
  const eligible = items(state, work);
  for (const grant of state.releases ?? []) {
    if (grant.audience !== target) continue;
    const row = byId.get(grant.project);
    if (!row || row.lifecycle === "archived" || grant.fingerprint !== fingerprint(row)) continue;
    if (grants.has(row.id)) return;
    grants.set(row.id, grant);
  }
  for (const id of order.toReversed()) {
    const row = byId.get(id);
    const grant = grants.get(id);
    if (!row || !grant) continue;
    const fields = new Set(grant.fields.filter(field => !row.parent || permitted.get(row.parent)?.has(field)));
    if (!fields.has("title")) continue;
    permitted.set(id, fields);
    if (trigger?.kind === "release" && fields.has("trend") &&
        (trigger.project === id || (row.parent && affected.has(row.parent)))) affected.add(id);
    lineage.set(id, discoveryHash([grant.requestId, row.parent && lineage.get(row.parent)]));
    approved.set(id, grant.work.flatMap(key => {
      const item = eligible.get(key);
      return item && item.stamp === grant.stamps[key] && item.row.projects.includes(id) ? [item.row] : [];
    }));
  }
  function approvedContributions(row: Project) {
    const grant = grants.get(row.id);
    return row.contributesTo.filter(to => grant?.contributions.includes(to));
  }
  function graph(field: Field) {
    return projects.filter(row => permitted.get(row.id)?.has(field)).map(row => ({
      ...row, effectiveGoals: [],
      contributesTo: approvedContributions(row).filter(to => permitted.get(to)?.has(field)),
    }));
  }
  function summarize(field: Field) {
    const rows = graph(field);
    const assignments = rows.flatMap(({ id }) => (approved.get(id) ?? [])
      .map(({ id: workId, completed }) => ({ id: workId, projects: [id], completed })));
    return new Map(privateProgress(rows, [], [], assignments)?.map(row => [row.id, row]));
  }
  const trend = summarize("trend");
  const proofs = new Map<string, string>();
  const children = new Map<string, string[]>();
  const attention = new Map<string, Set<string>>();
  for (const id of order) {
    const grant = grants.get(id);
    const row = byId.get(id);
    const fields = permitted.get(id);
    if (!grant || !row || !fields) continue;
    const keys = approved.get(id)?.map(item => item.id) ?? [];
    if (trigger?.kind === "refresh" && approved.get(id)?.some(item =>
      item.source === "desk" ? trigger.desk : trigger.repositories.includes(item.source))) affected.add(id);
    const proof = discoveryHash([lineage.get(id), keys, children.get(id)?.sort()]);
    const debt = attention.get(id) ?? new Set<string>();
    for (const key of keys) debt.add(key);
    if (fields.has("attention")) attention.set(id, debt);
    if (fields.has("trend")) proofs.set(id, proof);
    const targets = approvedContributions(row);
    if (row.parent) targets.push(row.parent);
    for (const to of targets) {
      if (fields.has("trend") && permitted.get(to)?.has("trend")) {
        if (affected.has(id)) affected.add(to);
        const group = children.get(to) ?? [];
        group.push(proof);
        children.set(to, group);
      }
      if (fields.has("attention") && permitted.get(to)?.has("attention")) {
        const parent = attention.get(to) ?? new Set<string>();
        for (const key of debt) parent.add(key);
        attention.set(to, parent);
      }
    }
  }
  return { rows: graph("title"), totals: summarize("progress"), affected, grants, proofs, trend, attention, permitted };
}

export function recordTrends(state: DiscoveryState, projects: Projects, at: number, trigger: Trigger,
  work = reconcileDiscovery(state, projects).work) {
  if (!state.releases?.length) return;
  const day = Math.floor(at / DAY_MS);
  const targets = trigger.kind === "release" ? [trigger.audience] : audience.options;
  for (const target of targets) {
    const projection = forAudience(state, projects, target, work, trigger);
    if (!projection) continue;
    for (const [id, proof] of projection.proofs) {
      if (!projection.affected.has(id)) continue;
      const grant = projection.grants.get(id);
      const progress = projection.trend.get(id)?.progress;
      if (!grant || progress == null) continue;
      grant.samples = grant.samples.filter(row => row.day < day && row.day >= day - 30);
      grant.samples.push({ day, progress, proof });
    }
  }
}

function health(state: DiscoveryState, row: Project, progress: number | null, now: number): Output["health"] {
  const preference = state.health?.preferences.find(entry => entry.project === row.id);
  if (!preference) return { status: "unknown", reasons: [] };
  const { signals, status } = evaluateHealth({
    id: row.id, progress, lifecycle: row.lifecycle, goalShare: null, preference,
  }, now, false);
  const reasons = signals.flatMap(signal => signal.kind !== "goals" && signal.status === status ? [signal.kind] : []);
  return { status, reasons };
}

export function wallPortfolio(authority: unknown, state: DiscoveryState, projects: Projects, now: number,
  attention?: Attention): WallPortfolio | undefined {
  const target = permittedAudience(authority, now);
  if (!target || !state.releases?.some(row => row.audience === target)) return;
  const projected = forAudience(state, projects, target, reconcileDiscovery(state, projects).work);
  if (!projected?.rows.length) return;
  const day = Math.floor(now / DAY_MS);
  const output: Output[] = [];
  for (const row of projected.rows) {
    const { id, title, parent, contributesTo } = row;
    const grant = projected.grants.get(id);
    const fields = projected.permitted.get(id);
    if (!grant || !fields) continue;
    const result: Output = { id, title, parent, contributesTo };
    const totals = projected.totals.get(id);
    if (totals) {
      const { completed, unknown, total, progress } = totals;
      result.progress = { completed, unknown, total, progress };
      if (fields.has("health")) result.health = health(state, row, progress, now);
    }
    const keys = projected.attention.get(id);
    if (keys) result.attentionMinutes = keys.size && attention ? attention(id, keys) : null;
    const proof = projected.proofs.get(id);
    if (proof) result.trends = ([1, 7, 30] as const).map(days => {
      const prior = grant.samples.find(sample => sample.day === day - days && sample.proof === proof);
      const progress = projected.trend.get(id)?.progress;
      return { days, delta: prior && progress != null ? progress - prior.progress : null };
    });
    output.push(result);
  }
  return { version: 1, projects: output };
}
