import { z } from "zod";
import { answer, failResponse } from "../desk/act-result";
import { BLOCKS_LINK, BLOCKS_UNLINK, linkCardBlock, NOT_A_DEVELOPMENT_CARD, TASK_IS_DONE, TASK_IS_GONE, unlinkCardBlock } from "../desk/card-blocks";
import { outlineTaskIn } from "../desk/links";
import { composeCurrentDay, type DeskRuntime, type DeskVigilSource } from "../desk/compose";
import { readMyDay } from "../desk/my-day";
import { deskLane } from "../desk/types";
import type { Database } from "bun:sqlite";

const key = z.string().min(1).max(1000);

const CardBlocksRequestSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal(BLOCKS_LINK), key, taskId: z.string().min(1).max(300) }).strict(),
  z.object({ action: z.literal(BLOCKS_UNLINK), key }).strict(),
]);

/**
 * POST {action: "blocks.link", key, taskId} says the development card blocks one My day task, so the card crosses into Day
 * while that task has a date; {action: "blocks.unlink", key} removes the link. Only the principal's request makes a link.
 */
export async function handleDeskCardBlocks(req: Request, db: Database, runtime: DeskRuntime | undefined, vigil?: DeskVigilSource): Promise<Response> {
  if (req.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
  const desk = runtime?.options;
  if (!runtime || !desk?.enabled) return failResponse(409, "The Desk is turned off on this stack.");
  const parsed = CardBlocksRequestSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return failResponse(400, "A blocks action, a card key and, to link, a task id are required.");
  const body = parsed.data;
  if (body.action === BLOCKS_UNLINK) {
    return unlinkCardBlock(db, body.key) ? answer({ ok: true, message: "The card no longer blocks a task." }) : failResponse(404, "This card blocks no task.");
  }
  const now = (runtime.now ?? Date.now)();
  const card = (await composeCurrentDay(db, runtime, desk, vigil, now)).items.find((item) => item.key === body.key);
  if (!card) return failResponse(404, "The Desk does not list a card with this key.");
  if (deskLane(card) !== "development") return failResponse(400, NOT_A_DEVELOPMENT_CARD);
  const task = outlineTaskIn(readMyDay(db, desk, now), body.taskId);
  if (!task) return failResponse(404, TASK_IS_GONE);
  if (task.done === true) return failResponse(409, TASK_IS_DONE);
  linkCardBlock(db, card, task.id, now);
  return answer({ ok: true, message: `“${card.title}” now blocks “${task.title}”.` });
}
