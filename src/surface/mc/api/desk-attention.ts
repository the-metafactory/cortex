import type { Database } from "bun:sqlite";
import { z } from "zod";
import { attentionChange } from "../desk/attention-period";
import { composeDesk, type DeskRuntime, type DeskVigilSource } from "../desk/compose";
import { catalogPrincipal } from "./wall-catalog";
import { parsePortfolioEdit } from "./portfolio-input";
import type { MutationGuardContext } from "./mutation-guard";
import { fail, reply, notAllowed } from "./conversations";

const input = z.strictObject({
  phase: z.enum(["personal", "work"]),
  until: z.number().int().positive(),
  version: z.string().regex(/^[0-9a-f]{64}$/).optional(),
});

export async function handleAttention(req: Request, guard: MutationGuardContext, db: Database, desk: DeskRuntime | undefined, vigil: DeskVigilSource | undefined) {
  const principal = await catalogPrincipal(req, guard, desk?.options);
  if (principal instanceof Response) return principal;
  if (!desk?.options?.enabled) return fail(503, "Desk is unavailable.");
  if (req.method !== "POST") return notAllowed("POST");
  if (new URL(req.url).search) return fail(400, "Unexpected parameters.");
  if (req.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") return fail(415, "Expected JSON.");
  const id = z.uuid().safeParse(req.headers.get("X-Request-Id"));
  const edit = await parsePortfolioEdit(req, input);
  if (!id.success || !edit) return fail(400, "Invalid attention request.");
  const now = desk.now ?? Date.now;
  const snapshot = await composeDesk(db, desk.options, vigil, {
    previewAttention: true, now: now(), handled: desk.ledger, sourceCache: desk.sourceCache,
    adapterDay: desk.adapterDay, adapterAttention: desk.adapterAttention, waitingTasks: desk.waitingTasks,
  });
  const result = attentionChange(db, snapshot, edit, id.data.toLowerCase(), now());
  if (result === "invalid") return fail(400, "Choose an end within the next 24 hours.");
  if (result === "stale") return fail(409, "Preview this period again.");
  return reply(200, result);
}
