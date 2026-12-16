import { outcomeTrend, outcomeTrendRequest } from "../desk/portfolio-outcome-trend";
import type { Database } from "bun:sqlite";
import type { DeskOptions } from "../desk/compose";
import { outcomeRequest, portfolioOutcomes } from "../desk/portfolio-outcomes";
import { readWallSoma } from "../desk/wall-soma";
import { fail, reply } from "./conversations";
import type { MutationGuardContext } from "./mutation-guard";
import { approvedPortfolioRequest, portfolioRequest } from "./portfolio-projects";
import { catalogPrincipal } from "./wall-catalog";

export async function handlePortfolioOutcomes(req: Request, guard: MutationGuardContext, db: Database, options?: DeskOptions) {
  const request = await portfolioRequest(req, guard, outcomeRequest, options);
  if (request instanceof Response) return request;
  const { principal, desk } = request;
  const unavailable = () => fail(503, "Outcome trials unavailable.");
  try {
    const source = await readWallSoma(desk);
    if (source.coverage.goals !== "ready") return unavailable();
    const goals = new Set(source.records.filter(row => row.kind === "goal").map(row => row.id));
    const result = portfolioOutcomes(db, { principal, desk, goals }, Date.now(), "edit" in request ? request : undefined);
    if (!("error" in result)) return reply(200, result);
    return result.error === "invalid" ? fail(400, "Invalid outcome request.") : fail(409, "Reload before saving.");
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return unavailable();
  }
}

export async function handleOutcomeTrend(req: Request, guard: MutationGuardContext, db: Database, options?: DeskOptions) {
  const request = req.method === "GET"
    ? await outcomeTrendPrincipal(req, guard, options)
    : await approvedPortfolioRequest(req, guard, outcomeTrendRequest, options);
  if (request instanceof Response) return request;
  const { principal, desk } = request;
  try {
    const result = outcomeTrend(db, { principal, desk }, Date.now(), request.edit === undefined ? undefined : request);
    if (!("error" in result)) return reply(200, result);
    return result.error === "invalid" ? fail(400, "Invalid trend request.") : fail(409, "Reload before saving.");
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return fail(503, "Outcome trend unavailable.");
  }
}

async function outcomeTrendPrincipal(req: Request, guard: MutationGuardContext, desk?: DeskOptions) {
  const principal = await catalogPrincipal(req, guard, desk);
  if (principal instanceof Response) return principal;
  if (!desk) return fail(503, "Desk is unavailable.");
  if (new URL(req.url).search) return fail(400, "Unexpected parameters.");
  return { principal, desk, edit: undefined };
}
