import { z } from "zod";
import type { DeskItem, EvidenceAvailability } from "../../../desk-api";
import { EVIDENCE_AVAILABILITIES } from "../../../desk-api/wire/ask-reference";
import { MailDetailCommandRequestSchema } from "../../../desk-sdk/mail-command-contract";
import { runCommand } from "../common/spawn";
import { classificationScope, type MailClassification } from "./classify";
import { scopeId } from "./ask-reference";
import { bareMessageId } from "./mail-reply-history";
import type { DeskSourceConfig, SourceReading } from "./sources/command";

const target = MailDetailCommandRequestSchema.omit({ action: true });
const answer = target.extend({ status: z.enum(EVIDENCE_AVAILABILITIES) });

async function check(argv: string[], timeout: number, request: z.infer<typeof target>, signal: AbortSignal): Promise<EvidenceAvailability> {
  try {
    const input = JSON.stringify({ action: "availability", ...request });
    const result = await runCommand(argv, timeout, input, undefined, true, { signal, maxOutputBytes: 8192 });
    if (result.code !== 0) return "unverified";
    const parsed = answer.safeParse(JSON.parse(result.stdout));
    if (!parsed.success || parsed.data.account !== request.account || parsed.data.messageId !== request.messageId) return "unverified";
    return parsed.data.status;
  } catch (error) {
    if (error instanceof Error) return "unverified";
    throw error;
  }
}

export async function verifyDeadlineMail(items: DeskItem[], sources: DeskSourceConfig[], readings: SourceReading[], now: number, classified?: Map<string, MailClassification>): Promise<void> {
  const pending = items.filter(item => item.kind === "mail" && item.dueFrom !== undefined && item.deadlineEvidence?.length === 1);
  if (!pending.length) return;
  const deadline = AbortSignal.timeout(5000);
  async function worker() {
    while (!deadline.aborted) {
      const item = pending.shift();
      if (!item) return;
      const link = item.deadlineEvidence?.[0];
      const owners = sources.filter(source => source.id === item.source);
      const source = owners[0];
      if (!link || owners.length !== 1 || !source?.availability) continue;
      const hits = readings.flatMap(reading => reading.mail.filter(mail => "mail:" + mail.id === item.key).map(mail => ({ mail, reading })));
      if (hits.length !== 1 || !hits[0]) continue;
      const { mail, reading } = hits[0];
      if (reading.id !== source.id || reading.area !== item.area || reading.error !== null || now < reading.readAt || now - reading.readAt >= source.everySeconds * 1000) continue;
      if (mail.receivedAt !== item.sourceRevision || link.kind !== "mail") continue;
      const messageId = bareMessageId(mail.id);
      if (mail.id !== messageId && mail.id !== "<" + messageId + ">") continue;
      if (item.dueFrom === "source") {
        if (mail.dueAt !== item.dueAt) continue;
      } else {
        const row = classified?.get(mail.id);
        if (row?.deadline !== item.dueAt || row?.evidenceScope !== classificationScope({ ...mail, sourceId: source.id })) continue;
        const [ref] = row.evidence ?? [];
        if (ref?.kind !== "mail" || (ref.ref !== messageId && ref.ref !== "<" + messageId + ">")) continue;
      }
      const request = target.safeParse({ account: mail.account, messageId });
      if (!request.success) continue;
      link.id = scopeId([item.key, item.dueAt, item.dueFrom, item.area, item.sourceRevision, source.id, source.command, source.availability, request.data.account, request.data.messageId]);
      link.availability = await check(source.availability, source.timeoutSeconds * 1000, request.data, deadline);
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, pending.length) }, worker));
}
