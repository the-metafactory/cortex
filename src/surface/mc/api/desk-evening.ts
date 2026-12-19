import type { Database } from "bun:sqlite";
import { z } from "zod";
import { findNode } from "../../../balance";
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
import { catalogPrincipal } from "./wall-catalog";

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

function snapshot(db: Database, scope: string, desk: DeskOptions, now: number): EveningReview {
  const day = localDay(now);
  const morning = desk.preparation ? morningTaskIds(db, day, now) : undefined;
  const saved = loadBalanceState(db);
  const state = saved && configuredState(saved, desk);
  const lookup = (id: string) => {
    const node = state && findNode(state.outline, id);
    return node && !node.external && !node.children.length ? node : null;
  };
  const records = db.query<EveningReceipt, [string, string, string, number]>(
    "SELECT taskId,day,forDay,requestId FROM desk_evening WHERE scope=? AND (day=? OR forDay=?) AND at<=? ORDER BY at, requestId",
  ).all(scope, day, day, now);
  const carried = new Set(records.filter(row => row.day === day).map(row => row.taskId));
  const intentions: EveningReview["intentions"] = morning ? [...new Set(morning)].map(taskId => {
    const task = lookup(taskId);
    const base = { taskId, carried: carried.has(taskId) };
    if (!task) return { taskId: discoveryHash([scope, day, taskId]), title: null, status: "unknown", carried: false };
    const handled = task.done === true || state?.log.some(row => row.date === day && row.taskId === taskId);
    return { ...base, title: task.title, status: handled ? "handled" : task.dueDate && task.dueDate < day ? "missed" : "outstanding" };
  }) : null;
  const carryOver = records.flatMap(row => {
    const task = row.forDay === day ? lookup(row.taskId) : null;
    if (!task || task.done || state?.log.some(event => event.taskId === row.taskId && event.date >= row.day)) return [];
    return [{ taskId: row.taskId, title: task.title }];
  });
  return { day, intentions, carryOver, version: discoveryHash([scope, day, intentions]), weekly: weekly(db, scope, now) };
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
  if (edit.version !== view.version || !task || task.carried || (task.status !== "outstanding" && task.status !== "missed")) return stale();
  const forDay = localDay(startOfDay(now, 1));
  db.run("INSERT INTO desk_evening(scope,requestId,taskId,version,day,forDay,at) VALUES (?,?,?,?,?,?,?)",
    [scope, requestId, task.taskId, view.version, view.day, forDay, now]);
  return reply(200, { requestId, taskId: task.taskId, day: view.day, forDay });
}

export async function handleEvening(req: Request, guard: MutationGuardContext, db: Database, runtime?: DeskRuntime) {
  const desk = runtime?.options;
  const principal = await catalogPrincipal(req, guard, desk);
  if (principal instanceof Response) return principal;
  if (!desk?.enabled || !guard.isLoopback) return fail(403, "Use the local personal workspace.");
  if (new URL(req.url).search) return fail(400, "Unexpected parameters.");
  const scope = strategyScope({ principal, desk });
  const clock = runtime?.now ?? Date.now;
  if (req.method === "GET") {
    const now = clock();
    expireEvening(db, now);
    return reply(200, snapshot(db, scope, desk, now));
  }
  const parsed = await parseDeskEdit(req, input, "Confirm one task with a current revision and request ID.");
  if (parsed instanceof Response) return parsed;
  const now = clock();
  expireEvening(db, now);
  return db.transaction(() => carry(db, scope, desk, now, parsed.requestId, parsed.edit)).immediate();
}
