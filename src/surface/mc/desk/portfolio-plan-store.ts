import type { Database } from "bun:sqlite";
import { z } from "zod";
import type { WallCatalog, PortfolioWork } from "../../../desk-api";
import type { PortfolioPlan, PortfolioPlanRequest, PortfolioPlanResponse } from "../../../desk-api/wire/portfolio-plan";
import type { DeskOptions } from "./compose";
import { loadBalanceState } from "./balance-store";
import { weeklyBalance } from "./mirror";
import { discoveryHash } from "./portfolio-discovery";
import { discoveryView, portfolioScope } from "./portfolio-discovery-store";
import { orderedProjects } from "./portfolio-progress";
import { revision } from "./portfolio-reader";
import { evaluatePlan, latestAttention, planHandoff, planObservation, planRequest, portfolioPlan } from "./portfolio-plan";

type Projects = NonNullable<WallCatalog["portfolio"]>["projects"];
interface Context { desk: DeskOptions; principal: string; projects: Projects }
const identity = z.uuid().refine(id => !id.startsWith("00000000-0000-0000-0000-"));
const approval = z.strictObject({
  kind: z.enum(["approve", "observe"]), at: z.int().nonnegative(), requestId: identity,
  operation: revision, subject: z.string().min(1).max(128),
});
const stored = z.strictObject({
  plan: portfolioPlan.nullable(), approvalId: identity.nullable(), membership: revision.nullable(),
  assignments: z.array(z.tuple([revision, z.array(z.string())])),
});
interface Input { edit: PortfolioPlanRequest; requestId: string }
interface Rejection { error: "conflict" | "invalid" }

function membership(projects: Projects, work: PortfolioWork[] | null) {
  const order = orderedProjects(projects);
  if (!order) throw new Error("Invalid project graph");
  const ancestors = new Map<string, Set<string>>();
  const rows = new Map(projects.map(project => [project.id, project]));
  for (const id of order.reverse()) {
    const project = rows.get(id);
    if (!project || project.lifecycle === "archived") continue;
    const targets = new Set([id]);
    for (const key of [project.parent, ...project.contributesTo]) {
      if (key) for (const parent of ancestors.get(key) ?? []) targets.add(parent);
    }
    ancestors.set(id, targets);
  }
  const members = new Map<string, Set<string>>();
  let remaining = 65536;
  for (const row of work ?? []) {
    const ids = new Set<string>();
    for (const project of row.projects) {
      for (const target of ancestors.get(project) ?? []) ids.add(target);
    }
    remaining -= ids.size;
    if (remaining < 0 || members.has(row.id)) throw new Error("Unsupported work memberships");
    if (ids.size) members.set(row.id, ids);
  }
  return { members, projects: new Set(ancestors.keys()) };
}

function loadState(db: Database, scope: string) {
  const raw = db.query<{ body: string }, [string]>("SELECT body FROM desk_portfolio_plans WHERE scope = ?").get(scope);
  return stored.parse(raw ? JSON.parse(raw.body) : { plan: null, approvalId: null, membership: null, assignments: [] });
}

type Approval = z.infer<typeof approval>;
const receipts = "SELECT request_id AS requestId, kind, operation, at, subject FROM desk_portfolio_plan_receipts WHERE scope = ?";

function history(db: Database, scope: string, replay?: Approval) {
  const recent = db.query<Approval, [string]>(receipts + " ORDER BY sequence DESC LIMIT 1024").all(scope)
    .map(row => approval.parse(row)).reverse();
  if (replay && !recent.some(row => row.requestId === replay.requestId)) {
    recent[0] = replay;
  }
  return recent.map(({ kind, requestId, at, subject }) => ({ kind, requestId, at, subject }));
}

function observations(db: Database, scope: string, ids: Iterable<string>, at: number, start?: number) {
  const latest = db.query<{ body: string }, [string, string, number]>(
    `SELECT body FROM desk_portfolio_plan_observations
     WHERE scope = ? AND work_id = ? AND attention IS NOT NULL AND at <= ? ORDER BY at DESC LIMIT 1`,
  );
  const before = start === undefined ? at : Math.min(at, start - 1);
  const previous: { body: string }[] = [];
  for (const id of ids) {
    const reading = latest.get(scope, id, before);
    if (reading) previous.push(reading);
  }
  const events = start === undefined ? [] : db.query<{ body: string }, [string, number, number]>(
    "SELECT body FROM desk_portfolio_plan_observations WHERE scope = ? AND at BETWEEN ? AND ?",
  ).all(scope, start, at);
  return [...previous, ...events].map(row => planObservation.parse(JSON.parse(row.body)));
}

function current(db: Database, context: Context, at: number) {
  const scope = portfolioScope(context);
  const state = loadState(db, scope);
  const { discovery, work } = discoveryView(db, context);
  const { members, projects } = membership(context.projects, work);
  const balance = weeklyBalance(at, context.desk, loadBalanceState(db)).balance?.areas ?? null;
  const areas = new Set(balance?.map(area => area.areaId));
  const binding = discoveryHash([scope, context.projects, [...areas], [...members].map(([id, parents]) => [id, [...parents].sort()])]);
  const valid = (plan: PortfolioPlan) => plan.periods.every(item => item.allocations.every(row =>
    projects.has(row.projectId) && (row.areaId === null || areas.has(row.areaId))));
  const complete = work !== null && discovery.sources.every(source => source.status === "ready");
  return { db, scope, state, members, balance, binding, valid, complete, source: discovery.version };
}

type Current = ReturnType<typeof current>;

function version({ db, scope, state, source, balance }: Current) {
  const latest = db.query<Approval, [string]>(receipts + " ORDER BY sequence DESC LIMIT 1").get(scope);
  return discoveryHash([stored.parse(state), latest, source, balance]);
}

function view(context: Current, at: number, scenario: PortfolioPlan | null = null, replay?: Approval): PortfolioPlanResponse {
  const { db, scope, state, members, balance, complete, binding, valid } = context;
  const approved = state.plan && valid(state.plan) ? state.plan : null;
  const periods = [...(approved?.periods ?? []), ...(scenario?.periods ?? [])].filter(row => row.startAt <= at);
  const through = Math.min(at, Math.max(...periods.map(row => row.endAt)) - 1);
  const events = periods.length ? observations(db, scope, members.keys(), through, Math.min(...periods.map(row => row.startAt))) : [];
  const actuals = approved ? evaluatePlan(approved, members, events, at) : null;
  const comparison = scenario ? evaluatePlan(scenario, members, events, at) : null;
  const handoff = complete && binding === state.membership && approved && state.approvalId && actuals
    ? planHandoff(approved, actuals, members, state.approvalId, at) : null;
  const approvals = history(db, scope, replay);
  return { version: version(context), approved, scenario, actuals, comparison, balance, approvals, handoff, enforcement: false };
}

function record(context: Current, input: Input, at: number, operation: string): Rejection | undefined {
  const { db, scope, state, members, binding } = context;
  const { edit: { action }, requestId } = input;
  if (action.kind === "compare") return { error: "invalid" };
  if (action.kind === "observe") {
    const event = action.observation;
    if (!members.has(event.workId) || event.at > at) return { error: "invalid" };
    const inserted = db.run(
      `INSERT INTO desk_portfolio_plan_observations(scope, id, work_id, at, attention, body)
       VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      [scope, event.id, event.workId, event.at, event.attentionMinutes ?? null, JSON.stringify(event)],
    );
    if (!inserted.changes) return { error: "conflict" };
  } else {
    state.plan = action.plan;
    state.approvalId = requestId;
    state.membership = binding;
    const targets = new Set(action.plan.periods.flatMap(period => period.allocations.map(row => row.projectId)));
    state.assignments = [];
    for (const [id, projects] of members) {
      const selected = [...projects].filter(project => targets.has(project));
      if (selected.length) state.assignments.push([id, selected]);
    }
    const body = JSON.stringify(stored.parse(state));
    if (Buffer.byteLength(body) > 1_048_576) return { error: "invalid" };
    db.run("INSERT INTO desk_portfolio_plans(scope, body) VALUES (?, ?) ON CONFLICT(scope) DO UPDATE SET body=excluded.body", [scope, body]);
  }
  const subject = action.kind === "approve" ? action.plan.policyId : action.observation.id;
  db.run("INSERT INTO desk_portfolio_plan_receipts(scope, kind, operation, request_id, at, subject) VALUES (?, ?, ?, ?, ?, ?)",
    [scope, action.kind, operation, requestId, at, subject]);
}

export function portfolioPlanning(db: Database, context: Context, at: number, input?: Input) {
  const transaction = db.transaction((): PortfolioPlanResponse | Rejection => {
    if (context.desk.projectEdits !== true || (input && (!identity.safeParse(input.requestId).success ||
      !planRequest.safeParse(input.edit).success))) return { error: "invalid" };
    const snapshot = current(db, context, at);
    if (!input) return view(snapshot, at);
    const { edit, requestId } = input;
    const operation = discoveryHash(edit);
    const { scope, valid } = snapshot;
    const prior = db.query<Approval, [string, string]>(receipts + " AND request_id = ?").get(scope, requestId);
    if (prior) {
      if (prior.operation !== operation) return { error: "conflict" };
      return { ...view(snapshot, at, null, approval.parse(prior)), receipt: { requestId, at: prior.at, replayed: true } };
    }
    if (version(snapshot) !== edit.expectedVersion) return { error: "conflict" };
    const { action } = edit;
    if (action.kind !== "observe" && !valid(action.plan)) return { error: "invalid" };
    if (action.kind === "compare") return view(snapshot, at, action.plan);
    const error = record(snapshot, input, at, operation);
    if (error) return error;
    return { ...view(snapshot, at), receipt: { requestId, at, replayed: false } };
  });
  return input && input.edit.action.kind !== "compare" ? transaction.immediate() : transaction.deferred();
}

export function releasedPlanAttention(db: Database, context: Context, at: number) {
  const scope = context.desk.projectEdits ? portfolioScope(context) : null;
  const state = scope ? loadState(db, scope) : null;
  const current = new Set(state?.plan?.periods.filter(period => period.startAt <= at && at < period.endAt)
    .flatMap(period => period.allocations.map(row => row.projectId)));
  const approved = new Map(state?.assignments);
  const debt = latestAttention(scope && current.size ? observations(db, scope, approved.keys(), at) : [], at);
  return (projectId: string, ids: ReadonlySet<string>): number | null => {
    if (!current.has(projectId)) return null;
    let total: number | null = null;
    for (const id of ids) {
      const item = debt.get(id);
      if (item?.attentionMinutes !== undefined && approved.get(id)?.includes(projectId)) total = (total ?? 0) + item.attentionMinutes;
    }
    return Number.isSafeInteger(total) ? total : null;
  };
}
