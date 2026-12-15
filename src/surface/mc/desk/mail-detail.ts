import type { Database } from "bun:sqlite";
import type { z } from "zod";
import type { DeskMailDetailMessage, DeskMailDetailPrior, DeskMailDetailResponse } from "../../../desk-api/wire";
import { MailDetailCommandRequestSchema, MailDetailCommandResultSchema } from "../../../desk-sdk/mail-command-contract";
import { runCommand } from "../common/spawn";
import type { DeskRuntime } from "./compose";
import { deferredItems } from "./item-defer";
import { offDeskIds } from "./links";
import { resolveListedMail, type ListedMail } from "./mail-actions";
import { movedTarget } from "./mail-move";
import { digestedIds } from "./mail-rules";
import { mailMovedToMyDay } from "./my-day";
import { bareMessageId, parentsOf, sameMailReceivedAt } from "./mail-reply-history";

const PRIOR_LIMIT = 4;
const MAX_COMMAND_OUTPUT = 3_300_000;
const MAX_TOTAL_OUTPUT = 8_000_000;
const MAX_READ_MS = 12_000;

type CommandAnswer = z.output<typeof MailDetailCommandResultSchema>;
type Found = Extract<CommandAnswer, { status: "found" }>;
type DetailTarget = Pick<Found, "account" | "messageId">;

export function detailCardMail(db: Database, runtime: DeskRuntime, key: string): { mail: ListedMail; expiresAt: number } | undefined {
  const options = runtime.options;
  if (!options?.enabled || !runtime.mailDetailCards?.has(key)) return undefined;
  const readings = runtime.sourceCache?.cached() ?? [];
  const sources = new Map(options.sources.map(source => [source.id, source]));
  const listed = resolveListedMail(readings.filter(reading => sources.has(reading.id)), key);
  if (!listed.ok) return undefined;
  const { mail } = listed;
  const reading = readings.find(candidate => candidate.id === mail.sourceId);
  const source = sources.get(mail.sourceId);
  if (reading?.error !== null || !source) return undefined;
  const now = (runtime.now ?? Date.now)();
  if (offDeskIds(db).has(mail.id) || digestedIds(db, [mail.id]).has(mail.id) || movedTarget(runtime.ledger, mail.id)) return undefined;
  if (mailMovedToMyDay(db, key) || deferredItems(db, now).some(item => item.key === key)) return undefined;
  return { mail, expiresAt: reading.readAt + source.everySeconds * 1000 };
}

function detailReader(argv: string[], timeoutMs: number, signal: AbortSignal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(MAX_READ_MS)]);
  let remaining = MAX_TOTAL_OUTPUT;
  return async (target: DetailTarget): Promise<CommandAnswer> => {
    if (remaining <= 0 || deadline.aborted) return { ...target, status: "failed" };
    const request = MailDetailCommandRequestSchema.safeParse({ action: "detail", ...target });
    if (!request.success) return { ...target, status: "unknown" };
    try {
      const result = await runCommand(argv, Math.min(timeoutMs, MAX_READ_MS), JSON.stringify(request.data), undefined, true, {
        signal: deadline, maxOutputBytes: Math.min(MAX_COMMAND_OUTPUT, remaining),
      });
      remaining -= Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr);
      if (remaining < 0 || result.code !== 0) return { ...target, status: "failed" };
      const parsed = MailDetailCommandResultSchema.safeParse(result.stdout);
      if (!parsed.success) return { ...target, status: "failed" };
      if (parsed.data.account !== target.account || parsed.data.messageId !== target.messageId) return { ...target, status: "unknown" };
      return parsed.data;
    } catch (_error) {
      remaining = 0;
      return { ...target, status: "failed" };
    }
  };
}

const address = (value: string): string => value.trim().toLowerCase();

function priorReferences(mail: ListedMail, current: Found): string[] {
  const candidates = parentsOf(mail.headers?.inReplyTo, [...(mail.headers?.references ?? [])].reverse());
  return [...new Set([...candidates, ...current.references.toReversed()])].filter(id => id !== current.messageId);
}

function messageOf({ messageId, place, from, receivedAt, text, quoted, truncated }: Found): DeskMailDetailMessage {
  return { messageId, place, from, receivedAt, text, ...(quoted === undefined ? {} : { quoted }), truncated };
}

function priorMessage(answer: CommandAnswer, sender: string, currentAt: number): DeskMailDetailPrior {
  const { status, messageId } = answer;
  if (status !== "found") return { status, messageId };
  const related = answer.place === "sent" ? answer.to?.some(to => address(to) === sender) : address(answer.from) === sender;
  if (!related || Date.parse(answer.receivedAt) >= currentAt) return { status: "forbidden", messageId };
  return { status, ...messageOf(answer) };
}

export async function readMailDetail(mail: ListedMail, argv: string[], timeoutMs: number, signal: AbortSignal, stillVisible: () => boolean): Promise<DeskMailDetailResponse> {
  const account = mail.account;
  if (!account) return { status: "unknown" };
  const lookup = detailReader(argv, timeoutMs, signal);
  const current = await lookup({ account, messageId: bareMessageId(mail.id) });
  if (!stillVisible()) return { status: "unknown" };
  if (current.status !== "found") return { status: current.status };
  const sender = address(mail.from.address);
  const currentAt = Date.parse(mail.receivedAt);
  if (current.place === "sent" || address(current.from) !== sender || !sameMailReceivedAt(current.receivedAt, mail.receivedAt)) return { status: "unknown" };

  const references = priorReferences(mail, current);
  const prior: DeskMailDetailPrior[] = [];
  for (const messageId of references.slice(0, PRIOR_LIMIT)) {
    const answer = await lookup({ account, messageId });
    if (!stillVisible()) return { status: "unknown" };
    prior.push(priorMessage(answer, sender, currentAt));
  }
  return { status: "found", current: messageOf(current), prior, historyLimited: references.length > PRIOR_LIMIT };
}
