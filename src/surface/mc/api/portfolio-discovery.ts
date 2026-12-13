import { healthContext } from "../desk/portfolio-health-view";
import type { Database } from "bun:sqlite";
import type { DeskOptions } from "../desk/compose";
import { discoveryRequest } from "../desk/portfolio-discovery";
import { submitDiscovery } from "../desk/portfolio-discovery-store";
import { portfolioFrom } from "../desk/portfolio-reader";
import { wallCatalog } from "../desk/wall-catalog";
import { fail, reply } from "./conversations";
import type { MutationGuardContext } from "./mutation-guard";
import { readStrategicSource } from "../desk/wall-soma";
import { approvedPortfolioRequest } from "./portfolio-projects";

export async function editablePortfolio(db: Database, principal: string, desk: DeskOptions) {
  const [catalog, projects] = await Promise.all([wallCatalog(db, principal, desk), readStrategicSource(desk)]);
  if (catalog.error) return null;
  const portfolio = portfolioFrom(projects, catalog, true);
  return portfolio.editor ? { portfolio, catalog } : null;
}

export async function handleDiscovery(req: Request, guard: MutationGuardContext, db: Database, options?: DeskOptions) {
  const approved = await approvedPortfolioRequest(req, guard, discoveryRequest, options);
  if (approved instanceof Response) return approved;
  const { principal, desk, edit, requestId } = approved;
  const unavailable = () => fail(503, "Discovery unavailable. Reload before retrying.");
  try {
    const source = await editablePortfolio(db, principal, desk);
    if (!source) return unavailable();
    const { portfolio, catalog } = source;
    const result = await submitDiscovery(db, { principal, desk, projects: portfolio.projects, projection: portfolio.projects, health: healthContext(req, portfolio.projects, catalog) }, edit, requestId, Date.now());
    if (!("error" in result)) return reply(200, result);
    switch (result.error) {
      case "invalid": return fail(400, "Invalid discovery change.");
      case "conflict": return fail(409, "Reload before changing discovery.");
      case "forbidden": return fail(403, "Source is outside the configured scope.");
      case "unavailable": return unavailable();
    }
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return unavailable();
  }
}
