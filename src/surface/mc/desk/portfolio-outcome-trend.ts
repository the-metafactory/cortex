import type { Database } from "bun:sqlite";
import { z } from "zod";
import type { OutcomeCounterevidence, OutcomeMaturity, OutcomeOpening, OutcomeTrendRequest, OutcomeTrendWorkspace } from "../../../desk-api";
import type { DeskOptions } from "./compose";
import { discoveryHash } from "./portfolio-discovery";
import { portfolioScope } from "./portfolio-discovery-store";
import { revision } from "./portfolio-reader";
import { localDay, startOfDay } from "./time";

const outcome = "situational-awareness";
const uuid = z.uuid().refine(value => !value.startsWith("00000000-0000-0000-0000-")).transform(value => value.toLowerCase());
const day = z.iso.date();
const repository = z.string().max(140).regex(/^[a-z\d](?:[a-z\d-]{0,38})\/[a-z\d_.-]{1,100}$/i)
  .refine(value => ![".", ".."].includes(value.slice(value.indexOf("/") + 1))).transform(value => value.toLowerCase());
export const outcomeTrendRequest = z.strictObject({
  approved: z.literal(true), expectedVersion: revision,
  action: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("open"), openingId: uuid }),
    z.strictObject({ kind: z.literal("score"), openingId: uuid, score: z.enum(["helped", "missed", "unknown"]),
      upkeepMinutes: z.int().min(0).max(1440).nullable(), unsupportedClaim: z.boolean() }),
    z.strictObject({ kind: z.literal("counterevidence"), repository, number: z.int().positive(), day }),
    z.strictObject({ kind: z.literal("confirm"), proposalId: revision }),
  ]),
});

interface ErrorResult { error: "invalid" | "conflict" }
interface Context { principal: string; desk: DeskOptions }
interface Mutation { edit: OutcomeTrendRequest; requestId: string }
interface Maturity { maturity: OutcomeMaturity; confirmed: number }

function proposedTarget(db: Database, scope: string, state: Maturity): OutcomeMaturity | null {
  if (state.maturity === "advanced") {
    const missed = db.query("SELECT 1 FROM desk_strategy_openings WHERE scope = ? AND scored > ? AND score = 'missed' LIMIT 1")
      .get(scope, state.confirmed);
    return missed ? "provisional" : null;
  }
  const results = db.query<{ helped: number }, [string, number, string, number]>(
    `SELECT count(*) AS helped FROM desk_strategy_openings WHERE scope = ? AND score = 'helped'
       AND opened > (SELECT coalesce(max(opened), ?) FROM desk_strategy_openings
         WHERE scope = ? AND opened > ? AND (score = 'missed' OR unsupported = 1))`,
  ).get(scope, state.confirmed, scope, state.confirmed);
  return results && results.helped >= 3 ? "advanced" : null;
}

function snapshot(db: Database, scope: string, now: number, sequence: number, canRecord: boolean): OutcomeTrendWorkspace {
  const today = localDay(now);
  const dayStartedAt = startOfDay(now);
  const version = discoveryHash([scope, today, dayStartedAt, sequence]);
  const state = db.query<Maturity, [string]>("SELECT maturity, confirmed FROM desk_strategy_maturity WHERE scope = ?")
    .get(scope) ?? { maturity: "provisional", confirmed: 0 };
  const target = proposedTarget(db, scope, state);
  const proposal = target ? { id: discoveryHash([version, target]), target } : null;
  const openings = db.query<Omit<OutcomeOpening, "unsupportedClaim"> & { unsupported: number }, [string, string]>(
    `SELECT id, at, score, upkeep_minutes AS upkeepMinutes, unsupported FROM desk_strategy_openings
     WHERE scope = ? AND day = ? ORDER BY opened`,
  ).all(scope, today).map(({ unsupported, ...opening }) => ({ ...opening, unsupportedClaim: unsupported === 1 }));
  const counterevidence = db.query<OutcomeCounterevidence, [string, string]>(
    "SELECT repository, number, day, at FROM desk_strategy_counterevidence WHERE scope = ? AND day = ? ORDER BY at, repository, number",
  ).all(scope, today);
  const count = (score: OutcomeOpening["score"]) => openings.length ? openings.filter(row => row.score === score).length : null;
  const upkeepMinutes = openings.length && openings.every(row => row.upkeepMinutes !== null)
    ? openings.reduce((sum, row) => sum + (row.upkeepMinutes ?? 0), 0) : null;
  return { version, day: today, dayStartedAt, canRecord, trend: {
    outcome, goal: "G11", maturity: state.maturity, openings, counterevidence,
    helped: count("helped"), missed: count("missed"), unknown: count("unknown"), upkeepMinutes, proposal,
  } };
}

function append(db: Database, scope: string, current: OutcomeTrendWorkspace, action: OutcomeTrendRequest["action"], now: number, next: number): number | ErrorResult {
  switch (action.kind) {
    case "open":
      return db.run(`INSERT INTO desk_strategy_openings(scope, id, day, at, opened)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT(scope, id) DO NOTHING`, [scope, action.openingId, current.day, now, next]).changes;
    case "score": {
      const changes = db.run(`UPDATE desk_strategy_openings
        SET score = ?1, upkeep_minutes = ?2, unsupported = ?3,
            scored = CASE WHEN score <> ?1 THEN ?4 ELSE scored END
        WHERE scope = ?5 AND id = ?6 AND day = ?7`,
      [action.score, action.upkeepMinutes, Number(action.unsupportedClaim), next, scope, action.openingId, current.day]).changes;
      return changes || { error: "invalid" };
    }
    case "counterevidence": {
      if (action.day !== current.day) return { error: "invalid" };
      const prior = db.query<{ day: string }, [string, string, number]>(
        "SELECT day FROM desk_strategy_counterevidence WHERE scope = ? AND repository = ? AND number = ?",
      ).get(scope, action.repository, action.number);
      if (prior) return prior.day === action.day ? 0 : { error: "conflict" };
      return db.run(`INSERT INTO desk_strategy_counterevidence(scope, repository, number, day, at)
        VALUES (?, ?, ?, ?, ?)`, [scope, action.repository, action.number, action.day, now]).changes;
    }
    case "confirm": {
      const proposal = current.trend.proposal;
      if (action.proposalId !== proposal?.id) return { error: "conflict" };
      return db.run(`INSERT INTO desk_strategy_maturity(scope, maturity, confirmed) VALUES (?, ?, ?)
        ON CONFLICT(scope) DO UPDATE SET maturity = excluded.maturity, confirmed = excluded.confirmed`,
      [scope, proposal.target, next]).changes;
    }
  }
}

export function strategyScope(context: Context) {
  const principalScope = context.desk.catalogHome ? portfolioScope(context) : context.principal.trim().toLowerCase();
  return discoveryHash([outcome, principalScope]);
}

export function outcomeTrend(db: Database, context: Context, now: number, input?: Mutation) {
  const run = db.transaction((): OutcomeTrendWorkspace | ErrorResult => {
    const scope = strategyScope(context);
    const sequence = db.query<{ revision: number }, [string]>(
      "SELECT revision FROM desk_strategy_receipts WHERE scope = ? ORDER BY revision DESC LIMIT 1",
    ).get(scope)?.revision ?? 0;
    const canRecord = context.desk.projectEdits === true;
    const current = snapshot(db, scope, now, sequence, canRecord);
    if (!input) return current;
    if (!canRecord) return { error: "invalid" };
    const parsed = outcomeTrendRequest.safeParse(input.edit);
    const id = uuid.safeParse(input.requestId);
    if (!parsed.success || !id.success) return { error: "invalid" };
    const { action, expectedVersion } = parsed.data;
    const requestId = id.data;
    const operation = discoveryHash(parsed.data);
    const prior = db.query<{ operation: string }, [string, string]>(
      "SELECT operation FROM desk_strategy_receipts WHERE scope = ? AND request_id = ?",
    ).get(scope, requestId);
    if (prior) return prior.operation === operation ? { ...current, receipt: { requestId, replayed: true } } : { error: "conflict" };
    if (expectedVersion !== current.version) return { error: "conflict" };
    const changed = append(db, scope, current, action, now, sequence + 1);
    if (typeof changed !== "number") return changed;
    const next = changed ? sequence + 1 : sequence;
    db.run("INSERT INTO desk_strategy_receipts(scope, request_id, operation, revision) VALUES (?, ?, ?, ?)", [scope, requestId, operation, next]);
    return { ...snapshot(db, scope, now, next, canRecord), receipt: { requestId, replayed: false } };
  });
  return input ? run.immediate() : run.deferred();
}
