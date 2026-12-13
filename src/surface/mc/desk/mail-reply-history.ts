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

export const bareMessageId = (id: string) => id.trim().replace(/^<|>$/g, "");
const key = (account: string, id: string) => JSON.stringify([account, bareMessageId(id)]);

function indexReading(reading: SourceReading) {
  const originals = new Map<string, SourceMail | null>();
  const sent = Symbol("Sent");
  type Participant = string | typeof sent;
  const witnesses = new Map<string, Map<Participant, number>>();
  const witness = (parent: string, address: Participant, date: number) => {
    const senders = witnesses.get(parent) ?? new Map<Participant, number>();
    senders.set(address, Math.max(senders.get(address) ?? -Infinity, date));
    witnesses.set(parent, senders);
  };
  const links = new Map<string, Set<string>>();
  const times = new Map<string, number>();
  const older = new Set<string>();
  const link = (a: string, b: string) => {
    const edges = links.get(a) ?? new Set<string>();
    edges.add(b);
    links.set(a, edges);
  };
  const record = (account: string | undefined, message: string, date: string, parents: string[], address: Participant) => {
    if (!account?.trim()) return;
    const child = key(account, message);
    times.set(child, Math.max(times.get(child) ?? 0, Date.parse(date)));
    for (const parent of parents) {
      const ancestor = key(account, parent);
      if (child === ancestor) continue;
      witness(ancestor, address, Date.parse(date));
      older.add(ancestor);
      link(ancestor, child);
      link(child, ancestor);
    }
  };
  for (const m of reading.mail) {
    if (!m.account) continue;
    const identity = key(m.account, m.id);
    originals.set(identity, originals.has(identity) ? null : m);
    record(m.account, m.id, m.receivedAt, parentsOf(m.headers?.inReplyTo, m.headers?.references), m.from.address);
  }
  for (const m of reading.sent ?? []) {
    if (!m.account) continue;
    originals.delete(key(m.account, m.id));
    record(m.account, m.id, m.sentAt, parentsOf(m.inReplyTo, m.references), sent);
    for (const reply of m.replies ?? []) record(m.account, reply.id, reply.at, [m.id], reply.from.address);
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
  const corroborated = (account: string, id: string, address: string, receivedAt: string) => {
    const identity = key(account, id);
    const direct = witnesses.get(identity);
    const received = Date.parse(receivedAt);
    if (direct?.has(sent) || (direct?.get(address) ?? -Infinity) >= received) return true;
    const original = originals.get(identity);
    if (original?.from.address !== address || Date.parse(original.receivedAt) !== received) return false;
    return parentsOf(original.headers?.inReplyTo, original.headers?.references).some(parent => {
      const replies = witnesses.get(key(account, parent));
      return Math.max(replies?.get(sent) ?? -Infinity, replies?.get(address) ?? -Infinity) > received;
    });
  };
  return { originals, older, corroborated };
}

const snapshots = new WeakMap<SourceReading, ReturnType<typeof indexReading>>();

export function rememberLaterReplies(db: Database, reading: SourceReading): void {
  if (reading.mail.length === 0 && !reading.sent?.length) return;
  const index = indexReading(reading);
  snapshots.set(reading, index);
  if (!index.older.size) return;
  const rows = db.query<{ id: string; account: string; message_id: string; from_address: string; received_at: string }, [string, string]>(
    "SELECT id, account, message_id, from_address, received_at FROM desk_mail_handoffs WHERE source_id = ? AND account IS NOT NULL AND state IN ('working', 'ready', 'failed') AND error IS NOT ?",
  ).all(reading.id, STALE_TARGET);
  for (const row of rows) {
    if (index.corroborated(row.account, row.message_id, row.from_address, row.received_at)) db.query("UPDATE desk_mail_handoffs SET error = ? WHERE id = ?").run(STALE_TARGET, row.id);
  }
}

export function replyHistory(readings: readonly SourceReading[]) {
  const sources = new Map(readings.map(reading => [reading.id, { reading, ...(snapshots.get(reading) ?? indexReading(reading)) }]));
  return (target: ReplyTarget): ReplyHistory => {
    const source = sources.get(target.sourceId);
    const id = bareMessageId(target.id);
    if (!target.account?.trim() || !source || !id || /[\s<>]/.test(id)) return "unknown";
    const { reading, originals, older } = source;
    const identity = key(target.account, id);
    if (older.has(identity)) return source.corroborated(target.account, id, target.from.address, target.receivedAt) ? "superseded" : "unknown";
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
