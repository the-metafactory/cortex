import { releaseProject, recordTrends, wallPortfolio } from "./portfolio-display";
import { type healthContext, portfolioHealth } from "./portfolio-health-view";
import type { Database } from "bun:sqlite";
import { resolve } from "node:path";
import { z } from "zod";
import type { PortfolioDiscoveryRequest, PortfolioDiscoveryResponse } from "../../../desk-api/wire/portfolio-discovery";
import type { DeskOptions } from "./compose";
import { graphRepositoryRefs, type GraphRepositoryRunner } from "./graph-repositories";
import {
  discoveryHash, discoveryRequest, reconcileDiscovery,
  type DiscoveryPage, type DiscoveryProjects, type DiscoveryState,
} from "./portfolio-discovery";
import { encodeDiscovery, mergePages, persistPages, readDiscovery } from "./portfolio-observations";
import { discoveryStamp, loadDiscoveryPage } from "./portfolio-discovery-sources";

interface Context { principal: string; desk: DeskOptions; projects: DiscoveryProjects; projection?: Parameters<typeof recordTrends>[1]; health?: ReturnType<typeof healthContext> }
type View = Omit<PortfolioDiscoveryResponse, "receipt">;
type Action = PortfolioDiscoveryRequest["action"];
interface Rejection { error: "invalid" | "conflict" | "unavailable" | "forbidden" }

export function portfolioScope({ desk, principal }: Pick<Context, "desk" | "principal">) {
  if (!desk.catalogHome || !principal.trim()) throw new Error("Missing private discovery scope");
  return discoveryHash([principal.trim().toLowerCase(), resolve(desk.catalogHome)]);
}

function authority(db: Database, context: Context) {
  const { desk, projects } = context;
  const scope = portfolioScope(context);
  const stored = db.query<{ revision: number }, [string]>(
    "SELECT revision FROM desk_portfolio_discovery WHERE scope = ?",
  ).get(scope);
  const revision = stored?.revision ?? 0;
  const access = new Map([...graphRepositoryRefs(db), "desk"].map(source => [source, discoveryStamp(db, desk, source)]));
  const versionAt = (value: number) => {
    const identity = [scope, value, projects, [...access]];
    return discoveryHash(context.health ? [...identity, context.health.catalog.version] : identity);
  };
  return { scope, revision, access, version: versionAt(revision), versionAt };
}

function derive(context: Context, state: DiscoveryState, version: string, at: number, event?: Parameters<typeof portfolioHealth>[4]): View {
  const { work, ...derived } = reconcileDiscovery(state, context.projects);
  const { rules, overrides, decisions } = state;
  const view: View = { work, discovery: { version, rules, overrides, decisions, ...derived } };
  if (context.health) view.health = portfolioHealth(context.health, state, at, { work, ...derived }, event);
  if (context.health?.releases) {
    const accessible = new Set(work?.map(item => item.id));
    view.discovery.releases = state.releases?.map(({ project, audience, fields, work }) => ({
      project, audience, fields, work: work.filter(id => accessible.has(id)),
    })) ?? [];
  }
  return view;
}

function current(db: Database, context: Context, at = Date.now(), head = authority(db, context)) {
  const { state, revoked } = readDiscovery(db, head.scope, head.access);
  return { ...head, state, revoked, view: () => derive(context, state, head.version, at) };
}

export function discoveryView(db: Database, context: Context): View {
  return db.transaction(() => current(db, context).view()).deferred();
}

export function publishedPortfolio(db: Database, context: Context & Pick<NonNullable<Context["health"]>, "projects">,
  authority: unknown, at: number, attention?: Parameters<typeof wallPortfolio>[4]) {
  return db.transaction(() => wallPortfolio(authority, current(db, context, at).state, context.projects, at, attention)).deferred();
}

function applyChoice(state: DiscoveryState, prior: () => View, action: Exclude<Action, { kind: "refresh" | "release" }>,
  projects: DiscoveryProjects, requestId: string, at: number): boolean {
  const target = (id: string) => projects.some(project => project.id === id && project.lifecycle !== "archived");
  if (action.kind === "health") {
    const { preference } = action;
    if (!target(preference.project) || (preference.lastActivityAt !== null && preference.lastActivityAt > at)) return false;
    state.health ??= { preferences: [], frames: [] };
    state.health.preferences = state.health.preferences.filter(row => row.project !== preference.project && target(row.project));
    state.health.preferences.push(preference);
    return true;
  }
  if (action.kind === "rule") {
    const { rule } = action;
    if (!state.sources.some(row => row.source === rule.source) || (action.enabled && !target(rule.project))) return false;
    const key = discoveryHash(rule);
    state.rules = state.rules.filter(prior => discoveryHash(prior) !== key);
    if (action.enabled) state.rules.push(rule);
    return true;
  }
  const view = prior();
  if (action.kind === "review") {
    const { id } = action;
    const suggestion = view.discovery.inbox.find(row => row.id === id);
    if (!suggestion) return false;
    const assign = action.decision === "accept" && suggestion.kind === "assignment";
    if (assign !== !!action.project) return false;
    state.decisions.push({ suggestion, decision: action.decision, ...(action.project && { project: action.project }), requestId, at });
    if (!action.project || !suggestion.work) return true;
    action = { kind: "override", project: action.project, work: suggestion.work, mode: "include" };
  }
  const { work, project, mode } = action;
  const item = view.work?.find(entry => entry.id === work);
  if (!item || (mode !== "clear" && !target(project))) return false;
  state.overrides = state.overrides.filter(row => row.work !== work || row.project !== project);
  if (mode !== "clear") state.overrides.push({ source: item.source, work, project, mode });
  return true;
}

function replay(db: Database, scope: string, requestId: string, operation: string, view: () => View): PortfolioDiscoveryResponse | Rejection | undefined {
  const receipt = db.query<{ operation: string; at: number }, [string, string]>(
    "SELECT operation, at FROM desk_portfolio_actions WHERE scope = ? AND request_id = ?",
  ).get(scope, requestId);
  if (!receipt) return;
  if (receipt.operation !== operation) return { error: "conflict" };
  return { ...view(), receipt: { requestId, at: receipt.at, replayed: true } };
}

export async function submitDiscovery(db: Database, context: Context, input: PortfolioDiscoveryRequest, requestId: string, at: number,
  run?: GraphRepositoryRunner): Promise<PortfolioDiscoveryResponse | Rejection> {
  const checked = discoveryRequest.safeParse(input);
  if (!checked.success || !z.uuid().safeParse(requestId).success) return { error: "invalid" };
  const { expectedVersion, action } = checked.data;
  if ((action.kind === "health" && !context.health) || (action.kind === "release" && !context.health?.releases)) return { error: "forbidden" };
  const operation = context.health ? discoveryHash({ ...checked.data, health: true }) : JSON.stringify(checked.data);
  const before = db.transaction(() => {
    const head = authority(db, context);
    const prior = replay(db, head.scope, requestId, operation, () => current(db, context, at, head).view());
    if (prior) return prior;
    if (expectedVersion !== head.version) return { error: "conflict" } as const;
    return current(db, context, at, head);
  }).deferred();
  if (!("state" in before)) return before;

  const pages: DiscoveryPage[] = [];
  if (action.kind === "refresh") {
    const sources = action.desk ? [...action.repositories, "desk"] : action.repositories;
    if (sources.some(source => !before.access.get(source))) return { error: "forbidden" };
    const pending = sources.map(source => action.more ? before.state.sources.find(row => row.source === source) : undefined);
    if (action.more && pending.some(page => !page?.cursor)) return { error: "invalid" };
    const results = await Promise.all(sources.map((source, i) => loadDiscoveryPage(db, context.desk, source, at, run, pending[i])));
    for (const page of results) {
      if (!page) return { error: "unavailable" };
      pages.push(page);
    }
  }

  const { scope, revision, state, revoked } = before;
  const more = action.kind === "refresh" && action.more === true;
  if (action.kind === "refresh") {
    mergePages(state, pages, more);
  } else if (action.kind === "release") {
    if (!context.health || !releaseProject(state, context.health.projects, before.view().work, action, requestId)) return { error: "invalid" };
  } else if (!applyChoice(state, before.view, action, context.projects, requestId, at)) {
    return { error: "invalid" };
  }
  const event = action.kind === "release" ? undefined : { kind: action.kind, requestId };
  const view = derive(context, state, before.versionAt(revision + 1), at, event);
  const capture = action.kind === "refresh" || action.kind === "release";
  const projection = context.projection ?? context.health?.projects;
  if (capture && projection) recordTrends(state, projection, at, action, view.work);
  const { body, health, grants } = encodeDiscovery(state, !!projection && capture);
  return db.transaction((): PortfolioDiscoveryResponse | Rejection => {
    const seen = replay(db, scope, requestId, operation, () => current(db, context, at).view());
    if (seen) return seen;
    if (expectedVersion !== authority(db, context).version) return { error: "conflict" };
    persistPages(db, scope, pages, more, revoked);
    if (grants) db.run(
      "INSERT INTO desk_portfolio_releases(scope, body) VALUES (?, ?) ON CONFLICT(scope) DO UPDATE SET body=excluded.body",
      [scope, grants],
    );
    if (context.health && event && health) db.run(
      "INSERT INTO desk_portfolio_health(scope, body) VALUES (?, ?) ON CONFLICT(scope) DO UPDATE SET body=excluded.body",
      [scope, health],
    );
    db.run("INSERT INTO desk_portfolio_discovery(scope, revision, body) VALUES (?, ?, ?) ON CONFLICT(scope) DO UPDATE SET revision=excluded.revision, body=excluded.body",
      [scope, revision + 1, body]);
    db.run("INSERT INTO desk_portfolio_actions(scope, request_id, operation, at) VALUES (?, ?, ?, ?)", [scope, requestId, operation, at]);
    return { ...view, receipt: { requestId, at, replayed: false } };
  }).immediate();
}
