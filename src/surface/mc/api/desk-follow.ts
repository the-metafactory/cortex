import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import { z } from "zod";
import { findNode } from "../../../balance";
import type { FollowPreview, FollowReceipt, FollowRequest } from "../../../desk-api";
import { configuredState, loadMyDayState } from "../desk/balance-sync";
import { reminderItems, type DeskOptions, type DeskRuntime } from "../desk/compose";
import { readItemDefer } from "../desk/item-defer";
import { changeMyDay, loadMeta, sourceIdentity } from "../desk/my-day";
import { openReminder } from "../desk/notes";
import { DAY_MS, deskTimeZone, localDay } from "../desk/time";
import { fail, reply, type ConversationAccess } from "./conversations";
import type { MutationGuardContext } from "./mutation-guard";
import { parseDeskEdit } from "./portfolio-input";
import { catalogPrincipal } from "./wall-catalog";

const input = z.strictObject({ conversationId: z.uuid(), checkAt: z.int().positive(), version: z.string().regex(/^[a-f0-9]{64}$/).optional() }) satisfies z.ZodType<FollowRequest>;
const digest = (...values: unknown[]) => createHash("sha256").update(JSON.stringify(values)).digest("hex");

interface Intention {
  requestId: string;
  conversationId: string;
  checkAt: number;
  fingerprint: string;
  version: string;
  existing: number;
}

function readBack(db: Database, desk: DeskOptions) {
  try {
    const meta = loadMeta(db);
    const tasks = new Map(meta.receipts.map(receipt => [receipt.id, receipt.outlineId]));
    const sources = new Map(meta.sources.map(source => [source.taskId, source.fingerprint]));
    const inbox = new Set(meta.inbox.map(task => task.id));
    const outline = configuredState(loadMyDayState(db, desk, meta), desk).outline;
    return { tasks, sources, inbox, outline };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return null;
  }
}

function verify(state: ReturnType<typeof readBack>, row: Intention, now: number): FollowReceipt {
  const { requestId, conversationId, checkAt, fingerprint } = row;
  const base = { requestId, conversationId, checkAt };
  const taskId = state?.tasks.get(requestId);
  if (state && !taskId) return { ...base, status: "pending", due: now >= checkAt };
  if (taskId && state?.sources.get(taskId) === fingerprint && (state.inbox.has(taskId) || findNode(state.outline, taskId))) {
    return { ...base, status: row.existing ? "existing" : "created", verifiedAt: now, taskId, due: false };
  }
  return { ...base, status: "unknown", due: now >= checkAt };
}

const stale = () => fail(409, "This preview is no longer current. Check Day before trying again.");

function follow(db: Database, desk: DeskOptions, principalId: string, key: string, requestId: string, edit: FollowRequest, now: number) {
  const { checkAt, conversationId } = edit;
  const previous = db.query<Intention & { createdAt: number }, [string, string]>("SELECT * FROM desk_follow WHERE principalId = ? AND requestId = ?").get(principalId, requestId);
  if (previous) {
    if (previous.version !== edit.version || previous.conversationId !== conversationId || previous.checkAt !== checkAt) return stale();
    const state = readBack(db, desk);
    if (!state || state.tasks.has(requestId)) return reply(200, { receipt: verify(state, previous, now) });
  }
  if ((!previous && checkAt <= now) || checkAt > now + DAY_MS) return fail(400, "Choose a check-back within the next 24 hours.");
  const note = openReminder(db, Number(key.slice("reminder:".length)));
  const source = note && reminderItems([note], now)[0];
  if (source?.since === undefined || source.key !== key || readItemDefer(db, key)?.state === "snoozed") return stale();
  const fingerprint = sourceIdentity(source);
  const meta = loadMeta(db);
  if (meta.receipts.some(r => r.id === requestId)) return stale();
  const existing = meta.sources.some(s => s.fingerprint === fingerprint);
  const date = localDay(now);
  const timeZone = deskTimeZone();
  const previewDate = previous ? localDay(previous.createdAt) : date;
  const version = digest(principalId, conversationId, checkAt, previewDate, timeZone, fingerprint, existing);
  if (!edit.version) {
    const preview: FollowPreview = { version, title: source.title, dueDate: localDay(source.since), checkAt, timeZone, destination: "inbox", authority: "my-day", existing };
    return reply(200, { preview });
  }
  if (edit.version !== version || (previous && previous.fingerprint !== fingerprint)) return stale();
  const row = { requestId, conversationId, checkAt, fingerprint, version, existing: Number(existing) };
  if (!previous) db.query("INSERT INTO desk_follow (requestId, principalId, conversationId, fingerprint, version, checkAt, createdAt, existing) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(requestId, principalId, conversationId, fingerprint, version, checkAt, now, row.existing);
  try {
    changeMyDay({ db, desk, now, date, requestId, source, command: { op: "todo", key, fingerprint } });
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    const receipt = verify(readBack(db, desk), row, now);
    if (receipt.status === "pending") return fail(503, "The task was not saved. Retry the same request.");
    return reply(200, { receipt });
  }
  return reply(200, { receipt: verify(readBack(db, desk), row, now) });
}

export function expireFollow(db: Database, now: number) {
  db.query("DELETE FROM desk_follow WHERE createdAt <= ?").run(now - 7 * DAY_MS);
}

export async function handleFollow(req: Request, guard: MutationGuardContext, db: Database, runtime?: DeskRuntime, conversations?: ConversationAccess): Promise<Response> {
  const desk = runtime?.options;
  const principal = await catalogPrincipal(req, guard, desk);
  if (principal instanceof Response) return principal;
  if (!desk?.enabled || !guard.isLoopback) return fail(403, "Use the local personal workspace.");
  const principalId = digest(principal.toLowerCase());
  const clock = runtime?.now ?? Date.now;
  if (req.method === "GET") {
    expireFollow(db, clock());
    const rows = db.query<Intention, [string]>("SELECT * FROM desk_follow WHERE principalId = ? ORDER BY checkAt").all(principalId);
    const state = rows.length ? readBack(db, desk) : null;
    return reply(200, { receipts: rows.map(row => verify(state, row, clock())) });
  }
  const parsed = await parseDeskEdit(req, input, "Provide a conversation, check-back time and request ID.");
  if (parsed instanceof Response) return parsed;
  const { edit, requestId } = parsed;
  const status = conversations?.();
  if (status?.state !== "ready") return fail(503, "Conversations are unavailable.");
  const asks = await status.host.keyed("desk-ask:");
  if (![...asks.values()].includes(edit.conversationId)) return fail(403, "Select a conversation started from Day.");
  if ((await status.host.principalOf(edit.conversationId)).toLowerCase() !== principal.toLowerCase()) return fail(403, "Use your own reminder conversation.");
  const conversation = await status.host.meta(edit.conversationId);
  const key = conversation.origin.ref?.match(/^desk-card:(reminder:\d+)$/)?.[1];
  if (!key || conversation.origin.kind !== "web" || conversation.policy !== "local" || conversation.state !== "current") return fail(403, "Use a current local reminder conversation.");
  if (edit.version) expireFollow(db, clock());
  return follow(db, desk, principalId, key, requestId, edit, clock());
}
