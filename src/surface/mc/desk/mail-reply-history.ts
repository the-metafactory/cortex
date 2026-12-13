import { createHash } from "node:crypto";
import { DAY_MS } from "./time";
import type { Database } from "bun:sqlite";
import type { DeskSourceConfig, SourceCache, SourceMail, SourceReading } from "./sources/command";

type ReplyTarget = Pick<SourceMail, "account" | "id" | "from" | "receivedAt"> & { sourceId: string };

export const HISTORY_NOTICE = {
  superseded: "This conversation has later correspondence. Check the latest message in Mail. This reply target is out of date.",
  unknown: "The Desk cannot verify the original message in this account. Check the conversation in Mail.",
  incomplete: "Conversation history may be incomplete. Check the original, later replies and Sent in Mail before saving.",
};
export type ReplyHistory = keyof typeof HISTORY_NOTICE;

export interface ReplySources {
  sources: readonly DeskSourceConfig[];
  cache: SourceCache | undefined;
}

const MESSAGE_ID = /<([^<>\s]{1,512})>/g;
export const parentsOf = (inReplyTo: string | undefined, references: readonly string[] | undefined): string[] => {
  const fromHeader = inReplyTo ? [...inReplyTo.matchAll(MESSAGE_ID)].flatMap((m) => (m[1] ? [m[1]] : [])) : [];
  const bare = inReplyTo && fromHeader.length === 0 && /^[^\s<>]+$/.test(inReplyTo) ? [inReplyTo] : [];
  return [...new Set([...fromHeader, ...bare, ...(references ?? [])])];
};

export const STALE_TARGET = "reply-target-superseded";

// glossary-ignore: message
export const bareMessageId = (id: string) => id.trim().replace(/^<|>$/g, "");
const key = (account: string, id: string) => JSON.stringify([account, bareMessageId(id)]);

function indexReading(reading: SourceReading) {
  const originals = new Map<string, SourceMail | null>();
  const confirmed = new Set<string>();
  const links = new Map<string, Set<string>>();
  const times = new Map<string, number>();
  const older = new Set<string>();
  const link = (a: string, b: string) => {
    const edges = links.get(a) ?? new Set<string>();
    edges.add(b);
    links.set(a, edges);
  };
  const record = (account: string | undefined, message: string, date: string, parents: string[]) => {
    if (!account?.trim()) return;
    const child = key(account, message);
    times.set(child, Math.max(times.get(child) ?? 0, Date.parse(date)));
    for (const parent of parents) {
      const ancestor = key(account, parent);
      if (child === ancestor) continue;
      older.add(ancestor);
      link(ancestor, child);
      link(child, ancestor);
    }
  };
  for (const m of reading.mail) {
    if (!m.account) continue;
    const identity = key(m.account, m.id);
    originals.set(identity, originals.has(identity) ? null : m);
    record(m.account, m.id, m.receivedAt, parentsOf(m.headers?.inReplyTo, m.headers?.references));
  }
  for (const m of reading.sent ?? []) {
    if (!m.account) continue;
    originals.delete(key(m.account, m.id));
    record(m.account, m.id, m.sentAt, parentsOf(m.inReplyTo, m.references));
    for (const reply of m.replies ?? []) record(m.account, reply.id, reply.at, [m.id]);
  }
  for (const sent of reading.sent ?? []) {
    if (!sent.account) continue;
    const parent = sent.inReplyTo ?? sent.references?.at(-1);
    if (!parent || parent === sent.id) continue;
    const replyTo = key(sent.account, parent);
    const middle = originals.get(replyTo);
    const sentAt = Date.parse(sent.sentAt);
    if (middle === null || (middle && Date.parse(middle.receivedAt) > sentAt)) continue;
    confirmed.add(replyTo);
    if (!middle || !sent.to.some(to => to.address.toLowerCase() === middle.from.address.toLowerCase())) continue;
    const ancestors = parentsOf(middle.headers?.inReplyTo, undefined);
    const [ancestor] = ancestors;
    if (ancestors.length !== 1 || !ancestor || ancestor === parent || ancestor === sent.id) continue;
    const originalId = key(sent.account, ancestor);
    const original = originals.get(originalId);
    if (original && Date.parse(original.receivedAt) < Date.parse(middle.receivedAt)) confirmed.add(originalId);
  }
  for (const id of links.keys()) {
    const thread = new Set([id]);
    let latest = 0;
    for (const member of thread) {
      latest = Math.max(latest, times.get(member) ?? 0);
      for (const neighbour of links.get(member) ?? []) thread.add(neighbour);
      links.delete(member);
    }
    for (const member of thread) if ((times.get(member) ?? 0) < latest) older.add(member);
  }
  return { originals, older, confirmed };
}

const snapshots = new WeakMap<SourceReading, ReturnType<typeof indexReading>>();
const MAX_TARGETS = 5000;
const KEEP_MS = 180 * DAY_MS;
const digest = (source: string, identity: string) => createHash("sha256").update(JSON.stringify([source, identity])).digest("hex");

export function rememberLaterReplies(db: Database, reading: SourceReading, previous?: SourceReading): void {
  if (reading.error !== null) return;
  const index = indexReading(reading);
  snapshots.set(reading, index);
  db.transaction(() => {
    db.query("DELETE FROM desk_mail_superseded WHERE observed_at < ?").run(reading.readAt - KEEP_MS);
    if (!index.confirmed.size) return;
    const remember = db.query("INSERT INTO desk_mail_superseded (target_hash, observed_at) VALUES (?, ?) ON CONFLICT(target_hash) DO UPDATE SET observed_at = excluded.observed_at WHERE excluded.observed_at > observed_at");
    const prior = previous?.id === reading.id ? snapshots.get(previous)?.originals : undefined;
    for (const identity of index.confirmed) {
      if (index.originals.get(identity) || prior?.get(identity)) remember.run(digest(reading.id, identity), reading.readAt);
    }
    db.query("DELETE FROM desk_mail_superseded WHERE target_hash IN (SELECT target_hash FROM desk_mail_superseded ORDER BY observed_at DESC, target_hash DESC LIMIT -1 OFFSET ?)").run(MAX_TARGETS);
    const rows = db.query<{ id: string; account: string; message_id: string }, [string, string]>(
      "SELECT id, account, message_id FROM desk_mail_handoffs WHERE source_id = ? AND account IS NOT NULL AND state IN ('working', 'ready', 'failed') AND error IS NOT ?",
    ).all(reading.id, STALE_TARGET);
    for (const row of rows) {
      if (index.confirmed.has(key(row.account, row.message_id))) db.query("UPDATE desk_mail_handoffs SET error = ? WHERE id = ?").run(STALE_TARGET, row.id);
    }
  })();
}

export function wasSuperseded(db: Database, target: ReplyTarget): boolean {
  if (!target.account) return false;
  const id = bareMessageId(target.id);
  const hash = digest(target.sourceId, key(target.account, id));
  return db.query(`SELECT 1 FROM desk_mail_superseded WHERE target_hash = ?
    UNION ALL SELECT 1 FROM desk_mail_handoffs WHERE message_id IN (?, ?) AND source_id = ? AND account = ? AND error = ? LIMIT 1`)
    .get(hash, id, `<${id}>`, target.sourceId, target.account, STALE_TARGET) !== null;
}

export function replyHistory(readings: readonly SourceReading[]) {
  const sources = new Map(readings.map(reading => [reading.id, { reading, ...(snapshots.get(reading) ?? indexReading(reading)) }]));
  return (target: ReplyTarget): ReplyHistory => {
    const source = sources.get(target.sourceId);
    const id = bareMessageId(target.id);
    if (!target.account?.trim() || !source || !id || /[\s<>]/.test(id)) return "unknown";
    const { reading, originals, older } = source;
    const identity = key(target.account, id);
    if (source.confirmed.has(identity)) return "superseded";
    if (older.has(identity)) return "unknown";
    const match = originals.get(identity);
    if (reading.error !== null || reading.dropped || reading.problems.length ||
        match?.from.address !== target.from.address || Date.parse(match.receivedAt) !== Date.parse(target.receivedAt)) return "unknown";
    return "incomplete";
  };
}

export async function refreshReplyHistory(target: ReplyTarget, context: ReplySources | undefined, now: number): Promise<ReplyHistory> {
  const sources = context?.sources.filter(s => s.id === target.sourceId);
  const [source] = sources ?? [];
  if (!context?.cache || sources?.length !== 1 || !source) return "unknown";
  const cached = context.cache.cached().filter(r => r.id === target.sourceId);
  if (replyHistory(cached)(target) === "superseded") return "superseded";
  const { previous, fresh } = await context.cache.refreshAfterPoll(source, now);
  if (previous && replyHistory([previous])(target) === "superseded") return "superseded";
  return replyHistory([fresh])(target);
}
