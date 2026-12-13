import type { Database } from "bun:sqlite";
import { z } from "zod";
import type { OutcomeRequest, OutcomeWorkspace } from "../../../desk-api";
import type { DeskOptions } from "./compose";
import { discoveryHash } from "./portfolio-discovery";
import { portfolioScope } from "./portfolio-discovery-store";
import { revision } from "./portfolio-reader";
import { goalId } from "./wall-soma";

const slug = z.string().max(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const text = (limit: number) => z.string().trim().min(1).max(limit);
const outcome = z.strictObject({
  id: slug, goal: goalId, title: text(120), criterion: text(500), trial: text(500), provisional: z.literal(true),
});
const minutes = z.int().min(0).max(1440).nullable();
const review = z.strictObject({
  outcome: slug, result: z.enum(["helped", "mixed", "missed"]), note: text(1000),
  savedMinutes: minutes, upkeepMinutes: minutes,
});
const recorded = review.extend({ at: z.int().nonnegative() });
export const outcomeRequest = z.strictObject({
  approved: z.literal(true), expectedVersion: revision,
  action: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("add"), outcomes: z.array(outcome).min(1) }),
    z.strictObject({ kind: z.literal("review"), review }),
  ]),
});

interface Context { desk: DeskOptions; principal: string; goals: Set<string> }
interface Input { edit: OutcomeRequest; requestId: string }
interface Rejection { error: "invalid" | "conflict" }

function workspaceVersion(db: Database, scope: string, current: string[]) {
  const latest = db.query<{ request_id: string; operation: string }, [string]>(
    "SELECT request_id, operation FROM desk_portfolio_outcome_receipts WHERE scope = ? ORDER BY sequence DESC LIMIT 1",
  ).get(scope);
  return discoveryHash([scope, current, latest]);
}

function workspace(db: Database, scope: string, current: string[]): OutcomeWorkspace {
  const version = workspaceVersion(db, scope, current);
  const visible = JSON.stringify(current);
  const outcomes = db.query<Omit<OutcomeWorkspace["outcomes"][number], "provisional">, [string, string]>(
    "SELECT id, goal, title, criterion, trial FROM desk_portfolio_outcomes WHERE scope = ? AND goal IN (SELECT value FROM json_each(?)) ORDER BY rowid",
  ).all(scope, visible).map(row => outcome.parse({ ...row, provisional: true }));
  const reviews = db.query<OutcomeWorkspace["reviews"][number], [string, string]>(
    `SELECT r.outcome, r.at, r.result, r.note, r.saved_minutes AS savedMinutes, r.upkeep_minutes AS upkeepMinutes
     FROM desk_portfolio_outcome_reviews r
     JOIN desk_portfolio_outcomes o ON o.scope = r.scope AND o.id = r.outcome
     WHERE r.scope = ? AND o.goal IN (SELECT value FROM json_each(?)) ORDER BY r.sequence DESC LIMIT 100`,
  ).all(scope, visible).map(row => recorded.parse(row));
  return { version, outcomes, reviews };
}

function append(db: Database, scope: string, goals: Set<string>, action: OutcomeRequest["action"], at: number): Rejection | undefined {
  if (action.kind === "review") {
    const lookup = db.query<{ goal: string }, [string, string]>("SELECT goal FROM desk_portfolio_outcomes WHERE scope = ? AND id = ?");
    const row = action.review;
    const parent = lookup.get(scope, row.outcome);
    if (!parent || !goals.has(parent.goal)) return { error: "invalid" };
    db.run(`INSERT INTO desk_portfolio_outcome_reviews(scope, outcome, at, result, note, saved_minutes, upkeep_minutes)
      VALUES (?, ?, ?, ?, ?, ?, ?)`, [scope, row.outcome, at, row.result, row.note, row.savedMinutes, row.upkeepMinutes]);
    return;
  }
  const ids = new Set<string>();
  for (const row of action.outcomes) {
    if (!goals.has(row.goal) || ids.has(row.id)) return { error: "invalid" };
    ids.add(row.id);
  }
  const duplicate = db.query<{ id: string }, [string, string]>(
    "SELECT id FROM desk_portfolio_outcomes WHERE scope = ? AND id IN (SELECT value FROM json_each(?)) LIMIT 1",
  ).get(scope, JSON.stringify([...ids]));
  if (duplicate) return { error: "conflict" };
  for (const row of action.outcomes) {
    db.run("INSERT INTO desk_portfolio_outcomes(scope, id, goal, title, criterion, trial) VALUES (?, ?, ?, ?, ?, ?)",
      [scope, row.id, row.goal, row.title, row.criterion, row.trial]);
  }
}

export function portfolioOutcomes(db: Database, context: Context, at: number, input?: Input) {
  const transaction = db.transaction((): OutcomeWorkspace | Rejection => {
    if (context.desk.projectEdits !== true) return { error: "invalid" };
    const scope = portfolioScope(context);
    const { goals } = context;
    const current = [...goals].sort();
    const snapshot = () => workspace(db, scope, current);
    if (!input) return snapshot();
    const { requestId } = input;
    const parsed = outcomeRequest.safeParse(input.edit);
    if (!parsed.success || !z.uuid().safeParse(requestId).success || requestId.startsWith("00000000-0000-0000-0000-")) {
      return { error: "invalid" };
    }
    const operation = discoveryHash(parsed.data);
    const prior = db.query<{ operation: string }, [string, string]>(
      "SELECT operation FROM desk_portfolio_outcome_receipts WHERE scope = ? AND request_id = ?",
    ).get(scope, requestId);
    if (prior) {
      if (prior.operation !== operation) return { error: "conflict" };
      return { ...snapshot(), receipt: { requestId, replayed: true } };
    }
    if (workspaceVersion(db, scope, current) !== parsed.data.expectedVersion) return { error: "conflict" };
    const error = append(db, scope, goals, parsed.data.action, at);
    if (error) return error;
    db.run("INSERT INTO desk_portfolio_outcome_receipts(scope, request_id, operation) VALUES (?, ?, ?)", [scope, requestId, operation]);
    return { ...snapshot(), receipt: { requestId, replayed: false } };
  });
  return input ? transaction.immediate() : transaction.deferred();
}
