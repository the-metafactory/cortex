import type { Database } from "bun:sqlite";
import type { DeskOptions } from "../desk/compose";
import { planRequest } from "../desk/portfolio-plan";
import { portfolioPlanning } from "../desk/portfolio-plan-store";
import { fail, reply } from "./conversations";
import type { MutationGuardContext } from "./mutation-guard";
import { editablePortfolio } from "./portfolio-discovery";
import { approvedPortfolioRequest } from "./portfolio-projects";
import { catalogPrincipal } from "./wall-catalog";

async function access(req: Request, guard: MutationGuardContext, desk?: DeskOptions) {
  if (req.method !== "GET") return approvedPortfolioRequest(req, guard, planRequest, desk);
  const principal = await catalogPrincipal(req, guard, desk);
  if (principal instanceof Response) return principal;
  if (desk?.projectEdits !== true) return fail(403, "Project edits disabled.");
  if (new URL(req.url).search) return fail(400, "Unexpected parameters.");
  return { principal, desk };
}

export async function handlePortfolioPlan(req: Request, guard: MutationGuardContext, db: Database, options?: DeskOptions) {
  const request = await access(req, guard, options);
  if (request instanceof Response) return request;
  const { principal, desk } = request;
  const unavailable = () => fail(503, "Portfolio planning unavailable.");
  try {
    const source = await editablePortfolio(db, principal, desk);
    if (!source) return unavailable();
    const context = { principal, desk, projects: source.portfolio.projects };
    const result = portfolioPlanning(db, context, Date.now(), "edit" in request ? request : undefined);
    if (!("error" in result)) return reply(200, result);
    return result.error === "invalid" ? fail(400, "Invalid plan request.") : fail(409, "Reload before planning.");
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return unavailable();
  }
}
