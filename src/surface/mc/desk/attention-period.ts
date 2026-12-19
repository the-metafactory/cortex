import { loadMeta } from "./balance-sync";
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { AttentionRequest, AttentionFrame, AttentionResponse, DeskView, DeskItem } from "../../../desk-api";
import { readClassifications, type MailClassification } from "./classify";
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
const snapshots = new WeakMap<Database, { view: Snapshot; revision: string; deadlines?: string; timer: ReturnType<typeof setTimeout> }>();

function deadlines(view: Snapshot, classified?: Map<string, MailClassification>) {
  const mail = view.items.filter(item => item.kind === "mail");
  return JSON.stringify(mail.map(item => classified?.get(item.key.slice(5))?.deadline));
}

const tracking = new WeakSet<Database>();

export function attentionRevision(db: Database) {
  if (!tracking.has(db)) {
    db.run("CREATE TEMP TABLE IF NOT EXISTS attention_revision (revision INTEGER DEFAULT 0)");
    db.run("INSERT INTO attention_revision DEFAULT VALUES");
    for (const table of ["desk_item_defers", "desk_notes", "desk_mail_snoozes", "desk_interrupt_switches", "desk_deliveries", "desk_my_day", "desk_balance", "desk_mail_classes"]) {
      for (const event of ["INSERT", "UPDATE", "DELETE"]) {
        db.run(`CREATE TEMP TRIGGER IF NOT EXISTS attention_${table}_${event} AFTER ${event} ON main.${table}
          BEGIN UPDATE attention_revision SET revision=revision+1; END`);
      }
    }
    tracking.add(db);
  }
  return JSON.stringify([db.query("SELECT revision FROM attention_revision").get(), db.query("PRAGMA data_version").get()]);
}

export function rememberAttentionDay(db: Database, view: DeskView, revision: string, classified?: Map<string, MailClassification>) {
  const prior = snapshots.get(db);
  if (prior && prior.view.generatedAt > view.generatedAt) return;
  if (prior) clearTimeout(prior.timer);
  const timer = setTimeout(() => snapshots.delete(db), freshFor);
  timer.unref();
  const projected = project(view);
  snapshots.set(db, { view: projected, revision, deadlines: classified && deadlines(projected, classified), timer });
}

type Period = Pick<AttentionRequest, "phase" | "until">;
type Active = Period & { timeZone: string; requestId: string; version: string; held: Set<string> };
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

function interruptible(delivery: Item["delivery"]) {
  return delivery === "pending" || delivery === "off";
}

function timeSensitive(item: Item, view: Snapshot, until: number) {
  const code = item.code;
  if (code === "reminder.due") return true;
  if (code === "meeting.soon" && item.since !== undefined && item.since >= view.generatedAt && item.since <= until) return true;
  if (item.eventKey && view.events.some(event => event.key === item.eventKey && event.at <= until && event.at >= view.generatedAt)) return true;
  const due = item.dueAt?.includes("T") ? Date.parse(item.dueAt) : NaN;
  return due >= view.generatedAt && due <= until;
}

function frameFor(view: Snapshot, { phase, until }: Period): AttentionFrame {
  const held = view.items.filter(item => interruptible(item.delivery) && !timeSensitive(item, view, until));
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
  const items = view.items.map((item): DeskItem => keys.has(item.key) && interruptible(item.interrupt?.delivery)
    ? { ...item, interrupt: { ...item.interrupt, delivery: "held" } } : item);
  return { ...view, items, attention };
}

export function attentionChange(db: Database, edit: AttentionRequest, requestId: string, now: number): AttentionResponse | "invalid" | "stale" {
  const previous = current(db, now);
  const { phase, until } = edit;
  if (until <= now || until - now > 86_400_000) return edit.version ? "stale" : "invalid";
  if (previous) {
    if (previous.requestId !== requestId || previous.version !== edit.version || previous.phase !== phase || previous.until !== until) return "stale";
    const frame = { phase, until, timeZone: previous.timeZone, commitments: [], shares: [], held: [], gaps: [] };
    return { frame, version: previous.version, confirmed: true };
  }
  const snapshot = snapshots.get(db);
  if (!snapshot || now < snapshot.view.generatedAt || now - snapshot.view.generatedAt >= freshFor) return "stale";
  const { view } = snapshot;
  if (snapshot.revision !== attentionRevision(db)) return "stale";
  if (view.plan !== undefined && view.plan !== loadMeta(db).revision) return "stale";
  const ids = view.items.filter(item => item.kind === "mail").map(item => item.key.slice(5));
  const classified = readClassifications(db, ids);
  if (snapshot.deadlines !== undefined && deadlines(view, classified) !== snapshot.deadlines) return "stale";

  const frame = frameFor(view, edit);
  const revision = {
    frame, plan: view.plan, date: view.date, stamp: snapshot.revision,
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
  active.set(db, { phase, until, requestId, version, timeZone: view.timeZone, held: new Set(view.items.filter(item => held.has(item.key)).map(identity)) });
  return { frame, version, confirmed: true };
}
