import type { Database } from "bun:sqlite";
import { DESK_ITEM_KINDS, deskLane, type DeskAction, type DeskItem, type DeskItemKind } from "./types";
import { outlineTaskIn, type OutlineDay } from "./links";

export const BLOCKS_LINK = "blocks.link";
export const BLOCKS_UNLINK = "blocks.unlink";
export const CARD_BLOCK_ACTIONS = [BLOCKS_LINK, BLOCKS_UNLINK] as const;

export const NOT_A_DEVELOPMENT_CARD = "Only a development card can block a task.";
export const TASK_IS_GONE = "That task no longer exists in My day.";

const actionFor = (linked: boolean): DeskAction => ({ id: linked ? BLOCKS_UNLINK : BLOCKS_LINK, role: "secondary", wired: true });

/** A task the principal may name as blocked: it exists in the outline or the inbox and is not done. */
export function openTaskIn(day: OutlineDay, taskId: string) {
  const task = outlineTaskIn(day, taskId);
  return task && task.done !== true ? task : null;
}

export function linkCardBlock(db: Database, card: { key: string; kind: DeskItemKind }, taskId: string, now: number): void {
  db.query(
    "INSERT INTO desk_card_blocks (card_key, card_kind, task_id, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(card_key) DO UPDATE SET card_kind = excluded.card_kind, task_id = excluded.task_id, created_at = excluded.created_at",
  ).run(card.key, card.kind, taskId, now);
}

export function unlinkCardBlock(db: Database, cardKey: string): boolean {
  return db.query("DELETE FROM desk_card_blocks WHERE card_key = ?").run(cardKey).changes > 0;
}

export function cardBlocks(db: Database): ReadonlyMap<string, string> {
  return new Map(db.query<{ card_key: string; task_id: string }, []>("SELECT card_key, task_id FROM desk_card_blocks").all().map((row) => [row.card_key, row.task_id]));
}

const RANGER_DEVELOPMENT_KINDS = DESK_ITEM_KINDS.filter((kind) => kind !== "escalation" && deskLane({ kind }) === "development");

/** The card kinds whose source answered this time: Ranger's development kinds when Ranger read cleanly, escalations when Vigil was read. */
export const readKinds = (ranger: { error: unknown } | null | undefined, vigilRead: boolean): ReadonlySet<DeskItemKind> =>
  new Set<DeskItemKind>([...(ranger?.error === null ? RANGER_DEVELOPMENT_KINDS : []), ...(vigilRead ? (["escalation"] as const) : [])]);

/** Ends the links of cards that are gone, so a later card with the same key does not inherit one. Only a kind whose source was read this time can lose a link. */
export function pruneCardBlocks(db: Database, listed: ReadonlySet<string>, readKinds: ReadonlySet<DeskItemKind>): void {
  for (const row of db.query<{ card_key: string; card_kind: DeskItemKind }, []>("SELECT card_key, card_kind FROM desk_card_blocks").all()) {
    if (readKinds.has(row.card_kind) && !listed.has(row.card_key)) unlinkCardBlock(db, row.card_key);
  }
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
