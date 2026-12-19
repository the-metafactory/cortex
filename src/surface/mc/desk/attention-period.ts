import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { AttentionRequest, AttentionFrame, AttentionResponse, DeskView, DeskItem } from "../../../desk-api";

type Period = Pick<AttentionRequest, "phase" | "until">;
type Active = Period & { requestId: string; version: string };
const pending = new WeakMap<Database, { digest: string; version: string; expires: number }>();
const active = new WeakMap<Database, Active>();

function current(db: Database, now: number) {
  const value = active.get(db);
  if (value && value.until <= now) {
    active.delete(db);
    return;
  }
  return value;
}

function interruptible(item: DeskItem) {
  return item.interrupt?.delivery === "pending" || item.interrupt?.delivery === "off";
}

function timeSensitive(item: DeskItem, view: DeskView, until: number) {
  const code = item.interrupt?.reason?.code;
  if (code === "reminder.due") return true;
  if (code === "meeting.soon" && item.since !== undefined && item.since <= until) return true;
  if (item.eventKey && view.today.some(event => event.key === item.eventKey && event.at <= until && event.at >= view.generatedAt)) return true;
  return item.dueAt !== undefined && item.dueAt.includes("T") && Date.parse(item.dueAt) <= until;
}

function frameFor(view: DeskView, { phase, until }: Period): AttentionFrame {
  const held = view.items.filter(item => interruptible(item) && !timeSensitive(item, view, until));
  const scheduled = [...view.today, ...view.ahead].filter(event =>
    (event.kind === "meeting" || event.kind === "reminder" || event.kind === "all-day")
    && (event.end ?? event.at) >= view.generatedAt && event.at < until);
  return {
    phase, until, timeZone: view.timeZone,
    held: held.map(item => ({ key: item.key, reason: phase })),
    commitments: [...scheduled.map(event => event.title), ...(view.myDay?.items ?? []).map(row => row.task.title)],
    shares: (view.myDay?.outline.children ?? []).filter(node => !node.done).map(({ title, weight }) => ({ title, weight })),
    gaps: view.sources.filter(source => !source.ok).map(source => source.id),
  };
}

export function applyAttention(db: Database, view: DeskView): DeskView {
  const period = current(db, view.generatedAt);
  if (!period) return view;
  const attention = frameFor(view, period);
  const keys = new Set(attention.held.map(row => row.key));
  const items = view.items.map((item): DeskItem => keys.has(item.key) && interruptible(item)
    ? { ...item, interrupt: { ...item.interrupt, delivery: "held" } } : item);
  return { ...view, items, attention };
}

export function attentionChange(db: Database, view: DeskView, edit: AttentionRequest, requestId: string, now: number): AttentionResponse | "invalid" | "stale" {
  const previous = current(db, now);
  const { phase, until } = edit;
  if (until <= now || until - now > 86_400_000) return edit.version ? "stale" : "invalid";
  const frame = frameFor(view, edit);
  if (previous?.requestId === requestId) {
    if (previous.version !== edit.version || previous.phase !== phase || previous.until !== until) return "stale";
    return { frame, version: previous.version, confirmed: true };
  }
  const revision = {
    frame, previous: previous?.requestId, plan: view.myDay?.revision, date: view.myDay?.date,
    items: view.items.map(item => [item.key, item.sourceRevision, item.todoFingerprint, item.dueAt, item.interrupt?.delivery, item.interrupt?.reason?.code]),
    events: [...view.today, ...view.ahead].filter(event => event.kind !== "agent" && event.kind !== "agent-stop").map(event => [event.key, event.at, event.end]),
  };
  const digest = createHash("sha256").update(JSON.stringify(revision)).digest("hex");
  if (!edit.version) {
    const version = createHash("sha256").update(crypto.randomUUID()).digest("hex");
    pending.set(db, { version, digest, expires: now + 300_000 });
    return { frame, version, confirmed: false };
  }
  const preview = pending.get(db);
  const version = edit.version;
  if (preview?.version !== version || preview.digest !== digest || preview.expires <= now) return "stale";
  pending.delete(db);
  active.set(db, { phase, until, requestId, version });
  return { frame, version, confirmed: true };
}
