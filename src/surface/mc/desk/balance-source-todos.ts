import { findNode, findParent, type AppState, type OutlineNode } from "../../../balance";
import { reopenOutlineLeaf } from "./balance-outline";
import { stampCreated } from "./balance-touch";
import type { DeskOptions } from "./compose";
import type { SourceReading, SourceTodo } from "./sources/command";

const rowId = (source: string, item: string): string => `ext:${source}:${item}`;
const groupId = (source: string): string => `ext-group:${source}`;

function ownRows(node: OutlineNode, source: string, found: OutlineNode[] = []): OutlineNode[] {
  if (node.external?.source === source && node.id.startsWith(rowId(source, ""))) found.push(node);
  for (const child of node.children) ownRows(child, source, found);
  return found;
}

function takeTodo(row: OutlineNode, todo: SourceTodo, source: string, syncedAt: string): void {
  row.title = todo.title;
  if (todo.note) row.note = todo.note;
  else delete row.note;
  if (todo.dueDate) row.dueDate = todo.dueDate;
  else delete row.dueDate;
  row.external = { source, ...(todo.url ? { url: todo.url } : {}), syncedAt };
}

function subtreeIds(node: OutlineNode): string[] {
  return [node.id, ...node.children.flatMap(subtreeIds)];
}

function removeRow(state: AppState, row: OutlineNode, removed: Set<string>): void {
  const parent = findParent(state.outline, row.id);
  if (!parent) return;
  parent.children = parent.children.filter(child => child !== row);
  for (const id of subtreeIds(row)) removed.add(id);
}

function sourceGroup(state: AppState, area: OutlineNode, source: string, date: string): OutlineNode {
  const existing = findNode(state.outline, groupId(source));
  if (existing) return existing;
  const group = stampCreated<OutlineNode>({ id: groupId(source), title: "", weight: 50, ordering: "parallel", children: [] }, date);
  area.children.push(group);
  return group;
}

function syncReading(state: AppState, desk: DeskOptions, reading: SourceReading, date: string, removed: Set<string>): void {
  if (reading.error !== null || !reading.todos || !reading.area) return;
  const area = state.outline.children.find(node => node.id === `area:${reading.area}`);
  if (!area) return;
  const group = sourceGroup(state, area, reading.id, date);
  if (group.external && Date.parse(group.external.syncedAt) >= reading.readAt) return;
  const syncedAt = new Date(reading.readAt).toISOString();
  const complete = reading.todosComplete === true;
  group.title = desk.sources.find(source => source.id === reading.id)?.group ?? `From ${reading.id}`;
  group.external = { source: reading.id, syncedAt };
  const listed = new Map(reading.todos.map(todo => [rowId(reading.id, todo.id), todo]));
  for (const row of ownRows(state.outline, reading.id)) {
    const todo = listed.get(row.id);
    listed.delete(row.id);
    if (!todo) {
      if (complete) removeRow(state, row, removed);
      continue;
    }
    takeTodo(row, todo, reading.id, syncedAt);
    if (row.done && complete) reopenOutlineLeaf(state, row);
  }
  for (const [id, todo] of listed) {
    if (findNode(state.outline, id)) continue;
    const row = stampCreated<OutlineNode>({ id, title: todo.title, weight: 50, ordering: "parallel", children: [], effort: 1 }, date);
    takeTodo(row, todo, reading.id, syncedAt);
    group.children.push(row);
  }
  if (group.children.length > 0) delete group.done;
  else group.done = true;
}

/** Keeps each source's `todo` items as Balance rows; a run applies once, and only a complete run removes or reopens rows. Returns the ids of removed rows and their subtasks. */
export function syncSourceTodos(state: AppState, desk: DeskOptions, readings: readonly SourceReading[], date: string): Set<string> {
  const removed = new Set<string>();
  for (const reading of readings) syncReading(state, desk, reading, date, removed);
  return removed;
}
