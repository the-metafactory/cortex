import { MailHistoryCommandResultSchema } from "../../../desk-sdk/mail-command-contract";
import type { WriterRunner } from "./create";
import type { MailActionsConfig } from "./mail-actions";

export type HistoryLookupOutcome =
  | { kind: "found"; from: string; receivedAt: string; laterAt?: string }
  | { kind: "gone" }
  | { kind: "failed" };

export type HistoryLookup = (target: { account: string; id: string }) => Promise<HistoryLookupOutcome>;

/**
 * Looks one message up by Message-ID through the mail move command (`mc.desk.mail.actions.move`), read-only:
 * `{ action: "history", account, messageId }` answers whether the message exists and the time of the latest
 * correspondence that answers it (a reply in the account's mail or its Sent). A command that is not configured gives no lookup.
 */
export function historyLookup(config: MailActionsConfig | undefined, run: WriterRunner): HistoryLookup | undefined {
  if (!config?.move?.length) return undefined;
  const argv = config.move;
  const timeoutMs = config.timeoutSeconds * 1000;
  return async (target) => {
    try {
      const result = await run(argv, JSON.stringify({ action: "history", account: target.account, messageId: target.id }), timeoutMs);
      if (result.code !== 0) return { kind: "failed" };
      const answer = MailHistoryCommandResultSchema.safeParse(result.stdout);
      if (!answer.success) return { kind: "failed" };
      const { found, from, receivedAt, laterAt } = answer.data;
      if (!found) return { kind: "gone" };
      if (!from || !receivedAt || !Number.isFinite(Date.parse(receivedAt))) return { kind: "failed" };
      return { kind: "found", from, receivedAt, ...(laterAt && Number.isFinite(Date.parse(laterAt)) ? { laterAt } : {}) };
    } catch (error) {
      if (error instanceof Error) return { kind: "failed" };
      throw error;
    }
  };
}
