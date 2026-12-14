import type { Database } from "bun:sqlite";
import { deskLane, type DeskAction, type DeskItem } from "./types";
import { nodeIn, type OutlineDay } from "./links";

export const CARD_BLOCK_ACTIONS = ["blocks.link", "blocks.unlink"] as const;

export const NOT_A_DEVELOPMENT_CARD = "Only a development card can block a task.";
export const TASK_IS_GONE = "That task no longer exists in My day.";

const actionFor = (linked: boolean): DeskAction => ({ id: CARD_BLOCK_ACTIONS[linked ? 1 : 0], role: "secondary", wired: true });

/** A task the principal may name as blocked: it exists in the outline or the inbox and is not done. */
export function openTaskIn(day: OutlineDay, taskId: string) {
  const node = nodeIn(day, taskId);
  return node && node.done !== true ? node : null;
}

export function linkCardBlock(db: Database, cardKey: string, taskId: string, now: number): void {
  db.query(
    "INSERT INTO desk_card_blocks (card_key, task_id, created_at) VALUES (?, ?, ?) ON CONFLICT(card_key) DO UPDATE SET task_id = excluded.task_id, created_at = excluded.created_at",
  ).run(cardKey, taskId, now);
}

export function unlinkCardBlock(db: Database, cardKey: string): boolean {
  return db.query("DELETE FROM desk_card_blocks WHERE card_key = ?").run(cardKey).changes > 0;
}

export function cardBlocks(db: Database): ReadonlyMap<string, string> {
  return new Map(db.query<{ card_key: string; task_id: string }, []>("SELECT card_key, task_id FROM desk_card_blocks").all().map((row) => [row.card_key, row.task_id]));
}

/**
 * Offers the link or unlink action on a development card, and serves `crossesDay` while the linked task is open and dated.
 * The title and date are read from the task now, never stored with the link.
 */
export function withCardBlock(item: DeskItem, blocks: ReadonlyMap<string, string>, day: OutlineDay): DeskItem {
  if (deskLane(item) !== "development") return item;
  const taskId = blocks.get(item.key);
  const more = [...(item.more ?? []), actionFor(taskId !== undefined)];
  const task = taskId === undefined ? null : openTaskIn(day, taskId);
  return { ...item, more, ...(task?.dueDate ? { crossesDay: { task: { key: task.id, title: task.title, dueDate: task.dueDate } } } : {}) };
}
