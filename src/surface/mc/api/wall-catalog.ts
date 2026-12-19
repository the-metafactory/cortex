import { healthContext } from "../desk/portfolio-health-view";
import { discoveryView } from "../desk/portfolio-discovery-store";
import type { Database } from "bun:sqlite";
import type { DeskOptions } from "../desk/compose";
import { readStrategicSource } from "../desk/wall-soma";
import { portfolioFrom } from "../desk/portfolio-reader";
import { reviewSchedules } from "../desk/wall-observations";
import { catalogEdit, wallCatalog } from "../desk/wall-catalog";
import { fail, notAllowed, reply } from "./conversations";
import { stackPrincipalOf } from "./desk-connections";
import type { MutationGuardContext } from "./mutation-guard";

export async function catalogPrincipal(req: Request, guard: MutationGuardContext, desk?: DeskOptions) {
  if (req.headers.has("authorization") || req.headers.get("cookie")?.includes("__Host-cortex-wall")) return fail(403, "Use the personal workspace.");
  const principal = await stackPrincipalOf(req, guard, "Only the stack principal can manage the catalog.");
  if (principal instanceof Response) return principal;
  if (guard.principals.size !== 1 || !guard.principals.has(principal.trim().toLowerCase())) return fail(403, "Configure one stack principal.");
  if (!desk?.enabled) return fail(503, "Desk is unavailable.");
  return principal;
}

export async function localDeskAccess(req: Request, guard: MutationGuardContext, desk?: DeskOptions) {
  const principal = await catalogPrincipal(req, guard, desk);
  if (principal instanceof Response) return principal;
  if (!desk?.enabled || !guard.isLoopback) return fail(403, "Use the local personal workspace.");
  return { principal, desk };
}

export async function handleWallCatalog(req: Request, guard: MutationGuardContext, db: Database, desk?: DeskOptions) {
  const principal = await catalogPrincipal(req, guard, desk);
  if (principal instanceof Response) return principal;
  if (!desk) return fail(503, "Desk is unavailable.");
  if (req.method !== "GET" && req.method !== "POST") return notAllowed("GET, POST");
  if (new URL(req.url).search) return fail(400, "Unexpected parameters.");
  let edit;
  if (req.method === "POST") {
    if (req.headers.get("content-type")?.split(";")[0] !== "application/json") return fail(415, "Expected JSON.");
    const parsed = catalogEdit.safeParse(await req.json().catch((error: unknown) => {
      if (error instanceof SyntaxError) return null;
      throw error;
    }));
    if (!parsed.success) return fail(400, "Invalid catalog edit.");
    edit = parsed.data;
  }
  try {
    const includeProjects = req.method === "GET" && req.headers.get("X-Desk-Portfolio") === "1";
    const editing = desk.projectEdits === true;
    const [result, projects] = await Promise.all([
      wallCatalog(db, principal, desk, edit),
      includeProjects ? readStrategicSource(desk) : undefined,
    ]);
    if (result.error) return fail(409, result.error);
    const view = req.headers.get("X-Desk-Wall-Reviews") === "1"
      ? { ...result, reviewSchedules: reviewSchedules(result, Date.now()) } : result;
    if (!includeProjects) return reply(200, view);
    const portfolio = portfolioFrom(projects, result, editing);
    if (req.headers.get("X-Desk-Discovery") === "1" && portfolio.editor) Object.assign(portfolio, discoveryView(db, { principal, desk, projects: portfolio.projects, health: healthContext(req, portfolio.projects, result) }));
    return reply(200, { ...view, portfolio });
  } catch (error) {
    process.stderr.write(error instanceof Error ? "Wall catalog storage failed\n" : "Wall catalog rejected\n");
    return fail(503, "Catalog unavailable.");
  }
}
