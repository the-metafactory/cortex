import type { Database } from "bun:sqlite";
import { z } from "zod";
import { attentionChange } from "../desk/attention-period";
import { composeDesk, type DeskRuntime, type DeskVigilSource } from "../desk/compose";
import { catalogPrincipal } from "./wall-catalog";
import { parseDeskEdit } from "./portfolio-input";
import type { MutationGuardContext } from "./mutation-guard";
import { fail, reply } from "./conversations";

const input = z.strictObject({
  phase: z.enum(["personal", "work"]),
  until: z.number().int().positive(),
  version: z.string().regex(/^[0-9a-f]{64}$/).optional(),
});

export async function handleAttention(req: Request, guard: MutationGuardContext, db: Database, desk: DeskRuntime | undefined, vigil: DeskVigilSource | undefined) {
  const principal = await catalogPrincipal(req, guard, desk?.options);
  if (principal instanceof Response) return principal;
  if (!desk?.options?.enabled) return fail(503, "Desk is unavailable.");
  const parsed = await parseDeskEdit(req, input, "Invalid attention request.");
  if (parsed instanceof Response) return parsed;
  const now = desk.now ?? Date.now;
  const snapshot = await composeDesk(db, desk.options, vigil, {
    previewAttention: true, now: now(), handled: desk.ledger, sourceCache: desk.sourceCache,
    adapterDay: desk.adapterDay, adapterAttention: desk.adapterAttention, waitingTasks: desk.waitingTasks,
  });
  const result = attentionChange(db, snapshot, parsed.edit, parsed.requestId, now());
  if (result === "invalid") return fail(400, "Choose an end within the next 24 hours.");
  if (result === "stale") return fail(409, "Preview this period again.");
  return reply(200, result);
}
