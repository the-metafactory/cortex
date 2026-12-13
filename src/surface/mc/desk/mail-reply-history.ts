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

function supersededIds(reading: SourceReading): Set<string> {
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
  for (const m of reading.mail) record(m.account, m.id, m.receivedAt, parentsOf(m.headers?.inReplyTo, m.headers?.references));
  for (const m of reading.sent ?? []) {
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
  return older;
}

export function rememberLaterReplies(db: Database, reading: SourceReading): void {
  if (reading.mail.length === 0 && !reading.sent?.length) return;
  const rows = db.query<{ id: string; account: string; message_id: string }, [string, string]>(
    "SELECT id, account, message_id FROM desk_mail_handoffs WHERE source_id = ? AND account IS NOT NULL AND state IN ('working', 'ready', 'failed') AND error IS NOT ?",
  ).all(reading.id, STALE_TARGET);
  if (!rows.length) return;
  const superseded = supersededIds(reading);
  for (const row of rows) {
    if (superseded.has(key(row.account, row.message_id))) db.query("UPDATE desk_mail_handoffs SET error = ? WHERE id = ?").run(STALE_TARGET, row.id);
  }
}

export function replyHistory(readings: readonly SourceReading[]) {
  const sources = new Map(readings.map(reading => {
    const originals = new Map<string, SourceMail | null>();
    for (const mail of reading.mail) {
      if (!mail.account) continue;
      const identity = key(mail.account, mail.id);
      originals.set(identity, originals.has(identity) ? null : mail);
    }
    for (const mail of reading.sent ?? []) if (mail.account) originals.delete(key(mail.account, mail.id));
    return [reading.id, { reading, originals, older: supersededIds(reading) }] as const;
  }));
  return (target: ReplyTarget): ReplyHistory => {
    const source = sources.get(target.sourceId);
    const id = bareMessageId(target.id);
    if (!target.account?.trim() || !source || !id || /[\s<>]/.test(id)) return "unknown";
    const { reading, originals, older } = source;
    const identity = key(target.account, id);
    if (older.has(identity)) return "superseded";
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
