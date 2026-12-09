import type { Database } from "bun:sqlite";
import { DEFAULT_SETTINGS, applyRecurrence, collectLeaves, findNode, type AppState, type OutlineNode } from "../../../balance";
import { loadBalanceState, saveBalanceState } from "./balance-store";
import { MyDayMetaSchema, type MyDayMeta } from "./my-day-schema";
import { projectStudio, type StudioProjection } from "./studio-outline";
import { localDay } from "./time";
import type { DeskOptions } from "./compose";
import type { SourceReading } from "./sources/command";
import { syncSourceTodos } from "./balance-source-todos";
import { checkHolds, readSourceChecks, reconcileSourceChecks } from "./source-checks";

const ROOT_ID = "desk:outline";
export function loadMeta(db: Database): MyDayMeta {
  const row = db.query<{ data: string }, []>("SELECT data FROM desk_my_day WHERE id = 1").get();
  return MyDayMetaSchema.parse(row ? JSON.parse(row.data) : {});
}
export function saveMeta(db: Database, meta: MyDayMeta): void {
  db.query("INSERT INTO desk_my_day (id, data) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data").run(JSON.stringify(meta));
}
function areaNode(area: DeskOptions["areas"][number], date?: string): OutlineNode {
  return { id: `area:${area.id}`, title: area.label, weight: 50, ordering: "parallel", children: [], ...(date ? { createdAt: date } : {}) };
}
function initial(desk: DeskOptions, date?: string): AppState {
  return { outline: { id: ROOT_ID, title: "Outline", weight: 100, ordering: "parallel", children: desk.areas.map(area => areaNode(area, date)) }, log: [], settings: { ...DEFAULT_SETTINGS, todayCap: desk.myDay?.cap ?? 5 }, dayState: null, history: { deficits: {}, lastSurfaced: {} } };
}
export function todayCap(meta: MyDayMeta, desk: DeskOptions): number {
  return meta.caps?.cap ?? desk.myDay?.cap ?? 5;
}
export function isPersonDraft(meta: MyDayMeta, date: string): meta is MyDayMeta & { draft: NonNullable<MyDayMeta["draft"]> } {
  return meta.draft?.date === date && meta.draft.origin === "person";
}
export function retireStaleDraft(meta: MyDayMeta, date: string): void {
  if (meta.draft && !isPersonDraft(meta, date)) meta.draft = null;
}
export function loadMyDayState(db: Database, desk: DeskOptions, meta: MyDayMeta, date?: string): AppState {
  const state = loadBalanceState(db) ?? initial(desk, date);
  state.settings.todayCap = todayCap(meta, desk);
  return state;
}
export function configuredState(state: AppState, desk: DeskOptions): AppState {
  const ids = new Set(desk.areas.map(a => `area:${a.id}`));
  return { ...state, outline: { ...state.outline, children: state.outline.children.filter(n => ids.has(n.id)) } };
}
function forgetRemoved(state: AppState, meta: MyDayMeta, removed: ReadonlySet<string>): void {
  if (removed.size === 0) return;
  if (state.dayState) state.dayState.confirmed = state.dayState.confirmed.filter(id => !removed.has(id));
  if (meta.draft) meta.draft.ids = meta.draft.ids.filter(id => !removed.has(id));
}
export function syncBalance(db: Database, desk: DeskOptions, now: number, studio?: StudioProjection, readings?: readonly SourceReading[]): void {
  db.transaction(() => {
    const date = localDay(now);
    const meta = loadMeta(db);
    const saved = loadBalanceState(db);
    const state = saved ?? initial(desk, date);
    const beforeState = JSON.stringify(state);
    const recordingSince = meta.touchTrackingSince === undefined;
    meta.touchTrackingSince ??= date;
    const beforeMeta = JSON.stringify(meta);
    for (const area of desk.areas) {
      const existing = findNode(state.outline, `area:${area.id}`);
      if (existing) existing.title = area.label;
      else state.outline.children.push(areaNode(area, date));
    }
    if (studio) projectStudio(state, meta, studio, date);
    if (readings) {
      reconcileSourceChecks(db, state, desk, now);
      forgetRemoved(state, meta, syncSourceTodos(state, desk, readings, date, checkHolds(readSourceChecks(db))));
      reconcileSourceChecks(db, state, desk, now);
    }
    const completedToday = new Set(state.log.filter(event => event.date === date).map(event => event.taskId));
    for (const task of collectLeaves(state.outline)) if (!completedToday.has(task.id)) applyRecurrence(task, date);
    retireStaleDraft(meta, date);
    state.settings.todayCap = todayCap(meta, desk);
    const stateChanged = JSON.stringify(state) !== beforeState;
    const metaChanged = JSON.stringify(meta) !== beforeMeta;
    if (stateChanged || metaChanged) meta.revision += 1;
    if (!saved || stateChanged) saveBalanceState(db, state);
    if (stateChanged || metaChanged || recordingSince) saveMeta(db, meta);
  }).immediate();
}
