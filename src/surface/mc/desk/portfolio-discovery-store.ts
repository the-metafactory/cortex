import type { Database } from "bun:sqlite";
import { resolve } from "node:path";
import { z } from "zod";
import type { PortfolioDiscoveryRequest, PortfolioDiscoveryResponse } from "../../../desk-api/wire/portfolio-discovery";
import type { DeskOptions } from "./compose";
import { graphRepositoryRefs, type GraphRepositoryRunner } from "./graph-repositories";
import {
  discoveryHash, discoveryRequest, discoveryState, reconcileDiscovery,
  type DiscoveryPage, type DiscoveryProjects, type DiscoveryState,
} from "./portfolio-discovery";
import { discoveryStamp, loadDiscoveryPage } from "./portfolio-discovery-sources";

interface Context { principal: string; desk: DeskOptions; projects: DiscoveryProjects }
type View = Omit<PortfolioDiscoveryResponse, "receipt">;
type Action = PortfolioDiscoveryRequest["action"];
interface Rejection { error: "invalid" | "conflict" | "unavailable" | "forbidden" }

function current(db: Database, context: Context) {
  const { desk, principal, projects } = context;
  if (!desk.catalogHome || !principal.trim()) throw new Error("Missing private discovery scope");
  const scope = discoveryHash([principal.trim().toLowerCase(), resolve(desk.catalogHome)]);
  const stored = db.query<{ revision: number; body: string }, [string]>(
    "SELECT revision, body FROM desk_portfolio_discovery WHERE scope = ?",
  ).get(scope);
  const revision = stored?.revision ?? 0;
  const state = discoveryState.parse(stored ? JSON.parse(stored.body) : { sources: [], rules: [], overrides: [], decisions: [] });
  const access = new Map([...graphRepositoryRefs(db), "desk"].map(source => [source, discoveryStamp(db, desk, source)]));
  state.sources = state.sources.filter(page => access.get(page.source) === page.stamp);
  const enabled = new Set(state.sources.map(page => page.source));
  state.rules = state.rules.filter(rule => enabled.has(rule.source));
  state.overrides = state.overrides.filter(edge => enabled.has(edge.source));
  state.decisions = state.decisions.filter(choice => enabled.has(choice.suggestion.source));
  const version = discoveryHash([scope, revision, projects, [...access]]);
  const { work, ...derived } = reconcileDiscovery(state, projects);
  const { rules, overrides, decisions } = state;
  const view: View = { work, discovery: { version, rules, overrides, decisions, ...derived } };
  return { state, revision, scope, view, access };
}

export function discoveryView(db: Database, context: Context): View {
  return db.transaction(() => current(db, context).view).deferred();
}

function applyChoice(state: DiscoveryState, view: View, action: Exclude<Action, { kind: "refresh" }>,
  projects: DiscoveryProjects, requestId: string, at: number): boolean {
  const target = (id: string) => projects.some(project => project.id === id && project.lifecycle !== "archived");
  if (action.kind === "rule") {
    const { rule } = action;
    if (!state.sources.some(row => row.source === rule.source) || (action.enabled && !target(rule.project))) return false;
    const key = discoveryHash(rule);
    state.rules = state.rules.filter(prior => discoveryHash(prior) !== key);
    if (action.enabled) state.rules.push(rule);
    return true;
  }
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

function replay(db: Database, scope: string, requestId: string, operation: string, view: View): PortfolioDiscoveryResponse | Rejection | undefined {
  const receipt = db.query<{ operation: string; at: number }, [string, string]>(
    "SELECT operation, at FROM desk_portfolio_actions WHERE scope = ? AND request_id = ?",
  ).get(scope, requestId);
  if (!receipt) return;
  if (receipt.operation !== operation) return { error: "conflict" };
  return { ...view, receipt: { requestId, at: receipt.at, replayed: true } };
}

export async function submitDiscovery(db: Database, context: Context, input: PortfolioDiscoveryRequest, requestId: string, at: number,
  run?: GraphRepositoryRunner): Promise<PortfolioDiscoveryResponse | Rejection> {
  const checked = discoveryRequest.safeParse(input);
  if (!checked.success || !z.uuid().safeParse(requestId).success) return { error: "invalid" };
  const { expectedVersion, action } = checked.data;
  const operation = JSON.stringify(checked.data);
  const before = db.transaction(() => current(db, context)).deferred();
  const previous = replay(db, before.scope, requestId, operation, before.view);
  if (previous) return previous;
  if (expectedVersion !== before.view.discovery.version) return { error: "conflict" };

  const pages: DiscoveryPage[] = [];
  if (action.kind === "refresh") {
    const sources = action.desk ? [...action.repositories, "desk"] : action.repositories;
    if (sources.some(source => !before.access.get(source))) return { error: "forbidden" };
    const pending = sources.map(source => action.more ? before.state.sources.find(page => page.source === source) : undefined);
    if (action.more && pending.some(page => !page?.cursor)) return { error: "invalid" };
    const results = await Promise.all(sources.map((source, i) => loadDiscoveryPage(db, context.desk, source, at, run, pending[i])));
    for (const page of results) {
      if (!page) return { error: "unavailable" };
      pages.push(page);
    }
  }

  return db.transaction((): PortfolioDiscoveryResponse | Rejection => {
    const { scope, revision, state, view } = current(db, context);
    const seen = replay(db, scope, requestId, operation, view);
    if (seen) return seen;
    if (expectedVersion !== view.discovery.version) return { error: "conflict" };
    if (action.kind === "refresh") {
      state.sources = state.sources.filter(row => !pages.some(page => page.source === row.source)).concat(pages);
      state.sources.sort((a, b) => a.source.localeCompare(b.source));
    } else if (!applyChoice(state, view, action, context.projects, requestId, at)) {
      return { error: "invalid" };
    }
    db.run("INSERT INTO desk_portfolio_discovery(scope, revision, body) VALUES (?, ?, ?) ON CONFLICT(scope) DO UPDATE SET revision=excluded.revision, body=excluded.body",
      [scope, revision + 1, JSON.stringify(discoveryState.parse(state))]);
    db.run("INSERT INTO desk_portfolio_actions(scope, request_id, operation, at) VALUES (?, ?, ?, ?)", [scope, requestId, operation, at]);
    return { ...current(db, context).view, receipt: { requestId, at, replayed: false } };
  }).immediate();
}
