import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { AttentionRequest, AttentionFrame, AttentionResponse, DeskView, DeskItem } from "../../../desk-api";
import { readClassifications } from "./classify";
import { readSwitches } from "./interrupt-switches";
import { readDeliveries } from "./interrupt";
import { listOpenNotes } from "./notes";

function project(view: DeskView) {
  return {
    generatedAt: view.generatedAt, timeZone: view.timeZone,
    items: view.items.map(({ key, kind, sourceRevision, since, eventKey, dueAt, todoFingerprint, interrupt }) =>
      ({ key, kind, sourceRevision, since, eventKey, dueAt, todoFingerprint, delivery: interrupt?.delivery, code: interrupt?.reason?.code })),
    events: [...view.today, ...view.ahead].map(({ key, kind, at, end, title }) => ({ key, kind, at, end, title })),
    plan: view.myDay?.revision, date: view.myDay?.date,
    tasks: (view.myDay?.items ?? []).map(row => row.task.title),
    shares: (view.myDay?.outline.children ?? []).filter(node => !node.done).map(({ title, weight }) => ({ title, weight })),
    gaps: view.sources.filter(source => !source.ok).map(source => source.id),
  };
}

type Snapshot = ReturnType<typeof project>;
type Item = Snapshot["items"][number];
const identity = (item: Pick<Item, "key" | "sourceRevision" | "since">) => JSON.stringify([item.key, item.sourceRevision, item.since]);

const freshFor = 60_000;
const snapshots = new WeakMap<Database, { view: Snapshot; stamp: string; timer: ReturnType<typeof setTimeout> }>();

function stamp(db: Database, view: Snapshot) {
  const mail = view.items.filter(item => item.kind === "mail").map(item => item.key.slice(5));
  const changes = [
    db.query("SELECT data FROM desk_my_day WHERE id=1").get(),
    db.query("SELECT data FROM desk_balance WHERE id=1").get(),
    db.query("SELECT item_key,state FROM desk_item_defers ORDER BY item_key").all(),
    listOpenNotes(db).filter(note => note.kind === "reminder"),
    [...readClassifications(db, mail)], [...readSwitches(db)], [...readDeliveries(db)],
  ];
  return createHash("sha256").update(JSON.stringify(changes)).digest("hex");
}

export function rememberAttentionDay(db: Database, view: DeskView) {
  const prior = snapshots.get(db);
  if (prior && prior.view.generatedAt > view.generatedAt) return;
  if (prior) clearTimeout(prior.timer);
  const timer = setTimeout(() => snapshots.delete(db), freshFor);
  timer.unref();
  const projected = project(view);
  snapshots.set(db, { view: projected, stamp: stamp(db, projected), timer });
}

type Period = Pick<AttentionRequest, "phase" | "until">;
type Active = Period & { requestId: string; version: string; held: Set<string> };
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

function timeSensitive(item: Item, view: Snapshot, until: number) {
  const code = item.code;
  if (code === "reminder.due") return true;
  if (code === "meeting.soon" && item.since !== undefined && item.since <= until) return true;
  if (item.eventKey && view.events.some(event => event.key === item.eventKey && event.at <= until && event.at >= view.generatedAt)) return true;
  return item.dueAt !== undefined && item.dueAt.includes("T") && Date.parse(item.dueAt) <= until;
}

function frameFor(view: Snapshot, { phase, until }: Period): AttentionFrame {
  const held = view.items.filter(item => (item.delivery === "pending" || item.delivery === "off") && !timeSensitive(item, view, until));
  const scheduled = view.events.filter(event =>
    (event.kind === "meeting" || event.kind === "reminder" || event.kind === "all-day")
    && (event.end ?? event.at) >= view.generatedAt && event.at < until);
  return {
    phase, until, timeZone: view.timeZone,
    held: held.map(item => ({ key: item.key, reason: phase })),
    commitments: [...scheduled.map(event => event.title), ...view.tasks],
    shares: view.shares, gaps: view.gaps,
  };
}

export function applyAttention(db: Database, view: DeskView): DeskView {
  const period = current(db, view.generatedAt);
  if (!period) return view;
  const snapshot = project(view);
  const attention = frameFor(snapshot, period);
  const keys = new Set(attention.held.map(row => row.key));
  const remembered = new Set<string>();
  for (const item of snapshot.items) {
    const id = identity(item);
    if (keys.has(item.key)) remembered.add(id);
    else if (!item.delivery && period.held.has(id) && !timeSensitive(item, snapshot, period.until)) {
      attention.held.push({ key: item.key, reason: period.phase });
      remembered.add(id);
    }
  }
  period.held = remembered;
  const items = view.items.map((item): DeskItem => keys.has(item.key) && interruptible(item)
    ? { ...item, interrupt: { ...item.interrupt, delivery: "held" } } : item);
  return { ...view, items, attention };
}

export function attentionChange(db: Database, edit: AttentionRequest, requestId: string, now: number): AttentionResponse | "invalid" | "stale" {
  const previous = current(db, now);
  const { phase, until } = edit;
  if (until <= now || until - now > 86_400_000) return edit.version ? "stale" : "invalid";
  const snapshot = snapshots.get(db);
  if (!snapshot || now < snapshot.view.generatedAt || now - snapshot.view.generatedAt >= freshFor) return "stale";
  const { view } = snapshot;
  const frame = frameFor(view, edit);
  if (previous?.requestId === requestId) {
    if (previous.version !== edit.version || previous.phase !== phase || previous.until !== until) return "stale";
    return { frame, version: previous.version, confirmed: true };
  }
  if (snapshot.stamp !== stamp(db, view)) return "stale";
  const revision = {
    frame, previous: previous?.requestId, plan: view.plan, date: view.date, stamp: snapshot.stamp,
    items: view.items,
    events: view.events.filter(event => event.kind !== "agent" && event.kind !== "agent-stop").map(event => [event.key, event.at, event.end]),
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
  const held = new Set(frame.held.map(row => row.key));
  active.set(db, { phase, until, requestId, version, held: new Set(view.items.filter(item => held.has(item.key)).map(identity)) });
  return { frame, version, confirmed: true };
}
