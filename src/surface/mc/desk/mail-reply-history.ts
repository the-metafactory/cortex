import { createHash } from "node:crypto";
import { DAY_MS } from "./time";
import type { Database } from "bun:sqlite";
import type { HistoryLookup } from "./mail-history-lookup";
import type { DeskSourceConfig, SourceCache, SourceMail, SourceReading, SourceSent } from "./sources/command";

type ReplyTarget = Pick<SourceMail, "account" | "id" | "from" | "receivedAt"> & { sourceId: string };

export const HISTORY_NOTICE = {
  superseded: "This conversation has later correspondence. Check the latest message in Mail. This reply target is out of date.",
  indirect: "A Sent reply may be related through another message. Check the conversation in Mail and discard this hand-off before starting again.",
  unknown: "The Desk cannot verify the original message in this account. Check the conversation in Mail.",
  gone: "The original message is no longer in this account. Check the conversation in Mail.",
  removed: "The original message was deleted or moved to Junk in Mail, so the Desk will not hand it over. Restore it in Mail to try again.",
  lookupFailed: "The Desk could not look up the original message in this account. Try again later, or check the conversation in Mail.",
  incomplete: "Conversation history may be incomplete. Check the original, later replies and Sent in Mail before saving.",
};
export type ReplyHistory = keyof typeof HISTORY_NOTICE;

export interface ReplySources {
  sources: readonly DeskSourceConfig[];
  cache: SourceCache | undefined;
  lookup?: HistoryLookup | undefined;
}

export const isUnverified = (history: ReplyHistory): boolean => history === "unknown" || history === "gone" || history === "removed" || history === "lookupFailed";

const MESSAGE_ID = /<([^<>\s]{1,512})>/g;
export const parentsOf = (inReplyTo: string | undefined, references: readonly string[] | undefined): string[] => {
  const fromHeader = inReplyTo ? [...inReplyTo.matchAll(MESSAGE_ID)].flatMap((m) => (m[1] ? [m[1]] : [])) : [];
  const bare = inReplyTo && fromHeader.length === 0 && /^[^\s<>]+$/.test(inReplyTo) ? [inReplyTo] : [];
  return [...new Set([...fromHeader, ...bare, ...(references ?? [])])];
};

export const INDIRECT_REPLY = "handoff-reply-uncertain";
export const STALE_TARGET = "reply-target-superseded";

// glossary-ignore: message
export const bareMessageId = (id: string) => id.trim().replace(/^<|>$/g, "");
const key = (account: string, id: string) => JSON.stringify([account, bareMessageId(id)]);

export const replyTargetKey = (target: Pick<ReplyTarget, "sourceId" | "account" | "id">) =>
  JSON.stringify([target.sourceId, target.account ?? null, bareMessageId(target.id)]);

const laterThan = (timestamp: number | undefined, receivedAt: string) => timestamp !== undefined && timestamp > Date.parse(receivedAt);

function sentEvidence(messages: readonly SourceSent[], originals: ReadonlyMap<string, SourceMail | null>) {
  const directAt = new Map<string, number>();
  const indirect = new Map<string, number>();
  for (const sent of messages) {
    if (!sent.account || !sent.inReplyTo) continue;
    const sentId = key(sent.account, sent.id);
    const parent = key(sent.account, sent.inReplyTo);
    const middle = originals.get(parent);
    const sentAt = Date.parse(sent.sentAt);
    if (parent === sentId || middle === null || (middle && !laterThan(sentAt, middle.receivedAt))) continue;
    directAt.set(parent, Math.max(directAt.get(parent) ?? -Infinity, sentAt));
    if (!middle || !sent.to.some(to => to.address.toLowerCase() === middle.from.address.toLowerCase())) continue;
    const ancestors = parentsOf(middle.headers?.inReplyTo, undefined);
    const [ancestor] = ancestors;
    if (ancestors.length !== 1 || !ancestor) continue;
    const original = key(sent.account, ancestor);
    if (original === parent || original === sentId || originals.get(original) === null) continue;
    indirect.set(original, Math.max(indirect.get(original) ?? -Infinity, Date.parse(middle.receivedAt)));
  }
  return { directAt, indirect };
}

function indexReading(reading: SourceReading) {
  const originals = new Map<string, SourceMail | null>();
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
  return { originals, older, ...sentEvidence(reading.sent ?? [], originals) };
}

const snapshots = new WeakMap<SourceReading, ReturnType<typeof indexReading>>();
const MAX_TARGETS = 5000;
const KEEP_MS = 180 * DAY_MS;
const digest = (source: string, identity: string) => createHash("sha256").update(JSON.stringify([source, identity])).digest("hex");

export function rememberLaterReplies(db: Database, reading: SourceReading, previous?: SourceReading): void {
  if (reading.error !== null) return;
  const index = indexReading(reading);
  db.transaction(() => {
    db.query("DELETE FROM desk_mail_superseded WHERE observed_at < ?").run(reading.readAt - KEEP_MS);
    if (!index.directAt.size) return;
    const rows = db.query<{ id: string; account: string; message_id: string; received_at: string }, [string, string]>(
      "SELECT id, account, message_id, received_at FROM desk_mail_handoffs WHERE source_id = ? AND account IS NOT NULL AND state IN ('working', 'ready', 'failed') AND error IS NOT ?",
    ).all(reading.id, STALE_TARGET);
    for (const row of rows) {
      const identity = key(row.account, row.message_id);
      if (!laterThan(index.directAt.get(identity), row.received_at)) index.directAt.delete(identity);
    }
    const remember = db.query("INSERT INTO desk_mail_superseded (target_hash, observed_at) VALUES (?, ?) ON CONFLICT(target_hash) DO UPDATE SET observed_at = excluded.observed_at WHERE excluded.observed_at > observed_at");
    const prior = previous?.id === reading.id ? snapshots.get(previous)?.originals : undefined;
    for (const [identity, sentAt] of index.directAt) {
      const previousOriginal = prior?.get(identity);
      if (previousOriginal && !laterThan(sentAt, previousOriginal.receivedAt)) {
        index.directAt.delete(identity);
        continue;
      }
      if (index.originals.get(identity) || previousOriginal) remember.run(digest(reading.id, identity), reading.readAt);
    }
    db.query("DELETE FROM desk_mail_superseded WHERE target_hash IN (SELECT target_hash FROM desk_mail_superseded ORDER BY observed_at DESC, target_hash DESC LIMIT -1 OFFSET ?)").run(MAX_TARGETS);
    for (const row of rows) {
      const identity = key(row.account, row.message_id);
      const direct = laterThan(index.directAt.get(identity), row.received_at);
      if (!direct && !laterThan(index.indirect.get(identity), row.received_at)) continue;
      db.query("UPDATE desk_mail_handoffs SET error = ? WHERE id = ?").run(direct ? STALE_TARGET : INDIRECT_REPLY, row.id);
    }
  })();
  snapshots.set(reading, index);
}

export function supersededLookup(db: Database, targets: readonly ReplyTarget[]) {
  const wanted = new Map<string, string[]>();
  for (const target of targets) {
    if (!target.account) continue;
    const identity = replyTargetKey(target);
    if (wanted.has(identity)) continue;
    const hash = digest(target.sourceId, key(target.account, target.id));
    wanted.set(identity, [target.sourceId, target.account, bareMessageId(target.id), hash]);
  }
  const identities = [...wanted.keys()];
  const matches = wanted.size ? db.query<{ pos: number }, [string, string]>(`
    WITH targets AS (
      SELECT key AS pos, json_extract(value, '$[0]') AS src, json_extract(value, '$[1]') AS acct,
        json_extract(value, '$[2]') AS msg, json_extract(value, '$[3]') AS digest FROM json_each(?)
    )
    SELECT pos FROM targets t
    WHERE EXISTS (SELECT 1 FROM desk_mail_superseded WHERE target_hash = t.digest)
       OR EXISTS (SELECT 1 FROM desk_mail_handoffs WHERE message_id IN (t.msg, '<' || t.msg || '>')
         AND source_id = t.src AND account = t.acct AND error = ?)`).all(JSON.stringify([...wanted.values()]), STALE_TARGET) : [];
  const blocked = new Set(matches.map(row => identities[row.pos]));
  return (target: ReplyTarget) => blocked.has(replyTargetKey(target));
}

export function wasSuperseded(db: Database, target: ReplyTarget): boolean {
  return supersededLookup(db, [target])(target);
}

export function replyHistory(readings: readonly SourceReading[]) {
  const sources = new Map(readings.map(reading => [reading.id, { reading, ...(snapshots.get(reading) ?? indexReading(reading)) }]));
  return (target: ReplyTarget): ReplyHistory => {
    const source = sources.get(target.sourceId);
    const id = bareMessageId(target.id);
    if (!target.account?.trim() || !source || !id || /[\s<>]/.test(id)) return "unknown";
    const { reading, originals, older } = source;
    const identity = key(target.account, id);
    if (laterThan(source.directAt.get(identity), target.receivedAt)) return "superseded";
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
  const read = replyHistory([fresh])(target);
  if (read !== "unknown" || !context.lookup || !target.account?.trim()) return read;
  const identity = key(target.account, target.id);
  if (indexReading(fresh).originals.has(identity)) return read;
  return judgeLookup(await context.lookup({ account: target.account, id: bareMessageId(target.id) }), target);
}

const RECEIVED_TOLERANCE_MS = 2 * 60_000;

export function sameMailReceivedAt(readAt: string | undefined, listedAt: string): boolean {
  const delta = readAt ? Math.abs(Date.parse(readAt) - Date.parse(listedAt)) : NaN;
  return Number.isFinite(delta) && delta <= RECEIVED_TOLERANCE_MS;
}

function judgeLookup(found: Awaited<ReturnType<HistoryLookup>>, target: ReplyTarget): ReplyHistory {
  if (found.kind === "gone") return "gone";
  if (found.kind === "removed") return "removed";
  if (found.kind === "failed") return "lookupFailed";
  if (found.from?.toLowerCase() !== target.from.address.toLowerCase() || !sameMailReceivedAt(found.receivedAt, target.receivedAt)) return "unknown";
  return laterThan(found.laterAt ? Date.parse(found.laterAt) : undefined, target.receivedAt) ? "superseded" : "incomplete";
}
