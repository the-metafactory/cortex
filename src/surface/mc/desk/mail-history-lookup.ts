import { MailHistoryCommandResultSchema } from "../../../desk-sdk/mail-command-contract";
import type { DeskSourceConfig, SourceCache } from "./sources/command";
import { spawnWithStdin, type WriterRunner } from "./create";
import type { MailActionsConfig } from "./mail-actions";
import type { ReplySources } from "./mail-reply-history";

export type HistoryLookupOutcome =
  | { kind: "found"; from?: string; receivedAt?: string; laterAt?: string }
  | { kind: "removed" }
  | { kind: "gone" }
  | { kind: "failed" };

export type HistoryLookup = (target: { account: string; id: string }) => Promise<HistoryLookupOutcome>;

const parses = (iso: string): boolean => Number.isFinite(Date.parse(iso));

/**
 * Looks one message up by Message-ID, read-only, through `mc.desk.mail.actions.history` or, without it, the move command:
 * `{ action: "history", account, messageId }` answers whether the message is in INBOX or Archive, its sender and date, and the time
 * of the latest message that answers it. A message only in Trash or Junk is `removed`. No command gives no lookup. An answer that
 * cannot be read, including a date that does not parse, is a failed lookup, never a message with no later reply. A found answer
 * without a sender or date is passed on as found and judged "unknown" (the message exists but cannot be verified), which gives the
 * "cannot verify the original" notice and not the less accurate "could not look it up".
 */
export function historyLookup(config: MailActionsConfig | undefined, run: WriterRunner): HistoryLookup | undefined {
  const argv = config?.history ?? config?.move;
  if (!config || !argv?.length) return undefined;
  const timeoutMs = config.timeoutSeconds * 1000;
  return async (target) => {
    try {
      const result = await run(argv, JSON.stringify({ action: "history", account: target.account, messageId: target.id }), timeoutMs);
      if (result.code !== 0) return { kind: "failed" };
      const answer = MailHistoryCommandResultSchema.safeParse(result.stdout);
      if (!answer.success) return { kind: "failed" };
      const { found, place, from, receivedAt, laterAt } = answer.data;
      if (!found) return place === "trash" || place === "junk" ? { kind: "removed" } : { kind: "gone" };
      if ((receivedAt && !parses(receivedAt)) || (laterAt && !parses(laterAt))) return { kind: "failed" };
      return { kind: "found", ...(from ? { from } : {}), ...(receivedAt ? { receivedAt } : {}), ...(laterAt ? { laterAt } : {}) };
    } catch (error) {
      if (error instanceof Error) return { kind: "failed" };
      throw error;
    }
  };
}

/** The sources a reply-history check reads: the configured sources, their cache, and the history lookup run by one runner. */
export function replySourcesFor(desk: { sources: readonly DeskSourceConfig[]; mailActions?: MailActionsConfig | undefined }, cache: SourceCache | undefined, run: WriterRunner = spawnWithStdin): ReplySources {
  return { sources: desk.sources, cache, lookup: historyLookup(desk.mailActions, run) };
}
