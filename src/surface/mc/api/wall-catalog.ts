import type { Database } from "bun:sqlite";
import type { DeskOptions } from "../desk/compose";
import { catalogEdit, wallCatalog } from "../desk/wall-catalog";
import { fail, notAllowed, reply } from "./conversations";
import { stackPrincipalOf } from "./desk-connections";
import type { MutationGuardContext } from "./mutation-guard";

export const WALL_CATALOG_PATH = "/api/desk/wall/v1/catalog";

export async function handleWallCatalog(req: Request, guard: MutationGuardContext, db: Database, desk?: DeskOptions) {
  if (req.headers.has("authorization") || req.headers.get("cookie")?.includes("__Host-cortex-wall")) return fail(403, "Use the personal workspace.");
  const principal = await stackPrincipalOf(req, guard, "Only the stack principal can manage the catalog.");
  if (principal instanceof Response) return principal;
  if (guard.principals.size !== 1 || !guard.principals.has(principal.trim().toLowerCase())) return fail(403, "Configure one stack principal.");
  if (!desk?.enabled) return fail(503, "Desk is unavailable.");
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
    const result = await wallCatalog(db, principal, desk.catalogHome, edit);
    return result.error ? fail(409, result.error) : reply(200, result);
  } catch (error) {
    process.stderr.write(error instanceof Error ? "Wall catalog storage failed\n" : "Wall catalog rejected\n");
    return fail(503, "Catalog unavailable.");
  }
}
