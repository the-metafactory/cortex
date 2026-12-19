import type { Database } from "bun:sqlite";
import { z } from "zod";
import { collectLeaves, currentOccurrence, type OutlineNode } from "../../../balance";
import type { EveningReceipt, EveningRequest, EveningReview } from "../../../desk-api";
import { loadBalanceState } from "../desk/balance-store";
import { configuredState } from "../desk/balance-sync";
import type { DeskOptions, DeskRuntime } from "../desk/compose";
import { discoveryHash } from "../desk/portfolio-discovery";
import { strategyScope } from "../desk/portfolio-outcome-trend";
import { morningTaskIds } from "../desk/prepared";
import { DAY_MS, localDay, startOfDay } from "../desk/time";
import { fail, reply } from "./conversations";
import type { MutationGuardContext } from "./mutation-guard";
import { parseDeskEdit } from "./portfolio-input";
import { localDeskAccess } from "./wall-catalog";

const input = z.strictObject({ taskId: z.string().min(1).max(512), version: z.string().regex(/^[a-f0-9]{64}$/), confirmed: z.literal(true) }) satisfies z.ZodType<EveningRequest>;

export function expireEvening(db: Database, now: number) {
  db.run("DELETE FROM desk_evening WHERE at <= ?", [now - 7 * DAY_MS]);
}

function weekly(db: Database, scope: string, now: number): EveningReview["weekly"] {
  const from = localDay(startOfDay(now, -6));
  const through = localDay(now);
  const stats = db.query<Omit<EveningReview["weekly"], "from" | "through">, [string, string, string, number]>(
    `SELECT COUNT(DISTINCT day) AS daysObserved,
      SUM(score = 'helped') AS helped, SUM(score = 'missed') AS missed, SUM(score = 'unknown') AS unknown,
      CASE WHEN COUNT(upkeep_minutes) = COUNT(*) THEN SUM(upkeep_minutes) END AS upkeepMinutes
      FROM desk_strategy_openings WHERE scope = ? AND day BETWEEN ? AND ? AND at <= ?`,
  ).get(scope, from, through, now);
  if (!stats) throw new Error("Strategy totals unavailable");
  return { from, through, ...stats };
}

function occurrence(task: OutlineNode) {
  const repeat = task.repeat;
  return repeat ? discoveryHash([repeat.mode ?? "completion", currentOccurrence(repeat)]) : "once";
}

function snapshot(db: Database, scope: string, desk: DeskOptions, now: number) {
  const day = localDay(now);
  const morning = desk.preparation ? morningTaskIds(db, day, now) : undefined;
  const saved = loadBalanceState(db);
  const state = saved && configuredState(saved, desk);
  const tasks = new Map((state ? collectLeaves(state.outline) : []).filter(task => !task.external).map(task => [task.id, task]));
  const skipped = new Set<string>();
  for (const row of state?.outcomes ?? []) {
    if (row.status === "skipped" && row.skippedOn && tasks.get(row.taskId)?.completedAt === row.skippedOn) skipped.add(row.taskId);
  }
  const records = db.query<{ taskId: string }, [string, string, number]>(
    "SELECT taskId FROM desk_evening WHERE scope=? AND day=? AND at<=?",
  ).all(scope, day, now);
  const carried = new Set(records.map(row => row.taskId));
  const occurrences = new Map<string, string>();
  const intentions: EveningReview["intentions"] = morning ? [...new Set(morning)].map(taskId => {
    const task = tasks.get(taskId);
    const base = { taskId, carried: carried.has(taskId) };
    if (!task) return { taskId: discoveryHash([scope, day, taskId]), title: null, status: "unknown", carried: false };
    occurrences.set(taskId, occurrence(task));
    if (task.done) {
      return { ...base, title: task.title, status: task.repeat && skipped.has(taskId) ? "skipped" : "handled" };
    }
    return { ...base, title: task.title, status: task.dueDate && task.dueDate < day ? "missed" : "outstanding" };
  }) : null;
  const version = discoveryHash([scope, day, intentions, [...occurrences]]);
  return { day, intentions, version, tasks, occurrences };
}

function review(db: Database, scope: string, desk: DeskOptions, now: number): EveningReview {
  const { day, intentions, version, tasks } = snapshot(db, scope, desk, now);
  const incoming = db.query<{ taskId: string; occurrence: string }, [string, string, number]>(
    "SELECT taskId, occurrence FROM desk_evening WHERE scope=? AND forDay=? AND at<=? ORDER BY at, requestId",
  ).all(scope, day, now);
  const carryOver = incoming.flatMap(row => {
    const task = tasks.get(row.taskId);
    if (!task || task.done || row.occurrence !== occurrence(task)) return [];
    return [{ taskId: row.taskId, title: task.title }];
  });
  return { day, intentions, carryOver, version, weekly: weekly(db, scope, now) };
}

const stale = () => fail(409, "Review the current day again before carrying this task forward.");

function carry(db: Database, scope: string, desk: DeskOptions, now: number, requestId: string, edit: EveningRequest) {
  const prior = db.query<EveningReceipt & { version: string }, [string, string]>(
    "SELECT requestId,taskId,day,forDay,version FROM desk_evening WHERE scope=? AND requestId=?",
  ).get(scope, requestId);
  if (prior) {
    if (edit.version !== prior.version || edit.taskId !== prior.taskId) return stale();
    return reply(200, { requestId, taskId: prior.taskId, day: prior.day, forDay: prior.forDay });
  }
  const view = snapshot(db, scope, desk, now);
  const task = view.intentions?.find(row => row.taskId === edit.taskId);
  const confirmed = view.occurrences.get(edit.taskId);
  if (!confirmed || edit.version !== view.version || !task || task.carried || (task.status !== "outstanding" && task.status !== "missed")) return stale();
  const forDay = localDay(startOfDay(now, 1));
  db.run("INSERT INTO desk_evening(scope,requestId,taskId,version,day,forDay,occurrence,at) VALUES (?,?,?,?,?,?,?,?)",
    [scope, requestId, task.taskId, view.version, view.day, forDay, confirmed, now]);
  return reply(200, { requestId, taskId: task.taskId, day: view.day, forDay });
}

export async function handleEvening(req: Request, guard: MutationGuardContext, db: Database, runtime?: DeskRuntime) {
  const access = await localDeskAccess(req, guard, runtime?.options);
  if (access instanceof Response) return access;
  const { principal, desk } = access;
  if (new URL(req.url).search) return fail(400, "Unexpected parameters.");
  const scope = strategyScope({ principal, desk });
  const clock = runtime?.now ?? Date.now;
  if (req.method === "GET") {
    const now = clock();
    expireEvening(db, now);
    return reply(200, review(db, scope, desk, now));
  }
  const parsed = await parseDeskEdit(req, input, "Confirm one task with a current revision and request ID.");
  if (parsed instanceof Response) return parsed;
  const now = clock();
  expireEvening(db, now);
  return db.transaction(() => carry(db, scope, desk, now, parsed.requestId, parsed.edit)).immediate();
}
