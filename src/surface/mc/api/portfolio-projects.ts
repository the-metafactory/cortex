import type { Database } from "bun:sqlite";
import { parsePortfolioEdit } from "./portfolio-input";
import { z } from "zod";
import type { DeskOptions } from "../desk/compose";
import { portfolioFrom, revision, strategicInput } from "../desk/portfolio-reader";
import { wallCatalog } from "../desk/wall-catalog";
import { somaCatalogCommand } from "../desk/wall-soma";
import { fail, notAllowed, reply } from "./conversations";
import type { MutationGuardContext } from "./mutation-guard";
import { catalogPrincipal } from "./wall-catalog";

const change = z.strictObject({
  expectedRevision: revision,
  confirmed: z.literal(true),
  project: strategicInput,
  upgradeFrom: z.literal(1).optional(),
});
const result = z.object({
  version: z.literal(1), status: z.enum(["applied", "replayed"]), revision,
  receipt: z.strictObject({
    requestId: z.uuid(), projectId: strategicInput.shape.id,
    previousRevision: revision, revision, appliedAt: z.iso.datetime(),
  }),
});
const failure = z.strictObject({ version: z.literal(1), status: z.enum(["invalid", "conflict", "unavailable"]) });

export async function approvedPortfolioRequest<T>(req: Request, guard: MutationGuardContext, schema: z.ZodType<T>, desk?: DeskOptions) {
  const principal = await catalogPrincipal(req, guard, desk);
  if (principal instanceof Response) return principal;
  if (desk?.projectEdits !== true) return fail(403, "Project edits disabled.");
  if (req.method !== "POST") return notAllowed("POST");
  if (new URL(req.url).search) return fail(400, "Unexpected parameters.");
  if (req.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") return fail(415, "Expected JSON.");
  const id = z.uuid().safeParse(req.headers.get("X-Request-Id"));
  const edit = await parsePortfolioEdit(req, schema);
  if (!id.success || !edit) return fail(400, "Invalid project request.");
  return { principal, desk, edit, requestId: id.data.toLowerCase() };
}

export async function portfolioRequest<T>(req: Request, guard: MutationGuardContext, schema: z.ZodType<T>, desk?: DeskOptions) {
  if (req.method !== "GET") return approvedPortfolioRequest(req, guard, schema, desk);
  const principal = await catalogPrincipal(req, guard, desk);
  if (principal instanceof Response) return principal;
  if (desk?.projectEdits !== true) return fail(403, "Project edits disabled.");
  if (new URL(req.url).search) return fail(400, "Unexpected parameters.");
  return { principal, desk };
}

export async function handleProjectEdit(req: Request, guard: MutationGuardContext, db: Database, options?: DeskOptions) {
  const approved = await approvedPortfolioRequest(req, guard, change, options);
  if (approved instanceof Response) return approved;
  const { principal, desk, edit, requestId } = approved;
  const input = JSON.stringify({ version: 1, requestId, ...edit });
  if (Buffer.byteLength(input) > 256 * 1024) return fail(413, "Project request too large.");
  const unavailable = () => fail(503, "Check project status before retrying.");
  try {
    const [catalog, snapshot] = await Promise.all([
      wallCatalog(db, principal, desk),
      somaCatalogCommand(desk, { input: JSON.stringify({ version: 1, op: "read" }) }),
    ]);
    if (catalog.error || !portfolioFrom(snapshot, catalog, true).editor) return unavailable();
    if (catalog.records.some(row => row.id === edit.project.id)) return fail(409, "Project ID already in use.");
    const response = await somaCatalogCommand(desk, { input });
    const refused = failure.safeParse(response);
    if (refused.success && refused.data.status === "invalid") return fail(400, "Invalid project.");
    if (refused.success && refused.data.status === "conflict") return fail(409, "Reload before editing.");
    const saved = result.safeParse(response);
    if (!saved.success) return unavailable();
    const { status, receipt } = saved.data;
    if (receipt.requestId !== requestId || receipt.projectId !== edit.project.id ||
        receipt.previousRevision !== edit.expectedRevision ||
        (status === "applied" && receipt.revision !== saved.data.revision)) return unavailable();
    return reply(200, { status, receipt });
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return unavailable();
  }
}
