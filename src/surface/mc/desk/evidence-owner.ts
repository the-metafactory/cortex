import type { z } from "zod";
import type { DeskItem, EvidenceAvailability } from "../../../desk-api";
import { MailAvailabilityCommandRequestSchema, MailAvailabilityCommandResultSchema } from "../../../desk-sdk/mail-command-contract";
import { runCommand } from "../common/spawn";
import { classificationScope, type MailClassification } from "./classify";
import { scopeId } from "./ask-reference";
import { bareMessageId } from "./mail-reply-history";
import type { DeskSourceConfig, SourceReading } from "./sources/command";

async function check(argv: string[], timeout: number, request: z.infer<typeof MailAvailabilityCommandRequestSchema>, signal: AbortSignal): Promise<EvidenceAvailability> {
  try {
    const input = JSON.stringify(request);
    const result = await runCommand(argv, timeout, input, undefined, true, { signal, maxOutputBytes: 8192 });
    if (result.code !== 0) return "unverified";
    const parsed = MailAvailabilityCommandResultSchema.safeParse(result.stdout);
    if (!parsed.success || parsed.data.account !== request.account || parsed.data.messageId !== request.messageId) return "unverified";
    return parsed.data.status;
  } catch (error) {
    if (error instanceof Error) return "unverified";
    throw error;
  }
}

interface Hit {
  mail: SourceReading["mail"][number];
  reading: SourceReading;
}

function indexMail(readings: SourceReading[]) {
  const index = new Map<string, Hit | null>();
  for (const reading of readings) {
    for (const mail of reading.mail) {
      const key = "mail:" + mail.id;
      index.set(key, index.has(key) ? null : { mail, reading });
    }
  }
  return index;
}

const matches = (value: string, id: string) => value === id || value === "<" + id + ">";

function resolveTarget(item: DeskItem, sources: DeskSourceConfig[], hit: Hit | null | undefined, now: number, classified?: Map<string, MailClassification>) {
  const link = item.deadlineEvidence?.[0];
  const owners = sources.filter(source => source.id === item.source);
  const source = owners[0];
  if (!link || owners.length !== 1 || !source?.availability || !hit) return;
  const { mail, reading } = hit;
  if (reading.id !== source.id || reading.area !== item.area || reading.error !== null || now < reading.readAt || now - reading.readAt >= source.everySeconds * 1000) return;
  if (mail.receivedAt !== item.sourceRevision || link.kind !== "mail") return;
  const messageId = bareMessageId(mail.id);
  if (!matches(mail.id, messageId)) return;
  if (item.dueFrom === "source") {
    if (mail.dueAt !== item.dueAt) return;
  } else {
    const row = classified?.get(mail.id);
    if (row?.deadline !== item.dueAt || row?.evidenceScope !== classificationScope({ ...mail, sourceId: source.id })) return;
    const [ref] = row.evidence ?? [];
    if (ref?.kind !== "mail" || !matches(ref.ref, messageId)) return;
  }
  const request = MailAvailabilityCommandRequestSchema.safeParse({ action: "availability", account: mail.account, messageId });
  if (!request.success) return;
  link.id = scopeId([item.key, item.dueAt, item.dueFrom, item.area, item.sourceRevision, source.id, source.command, source.availability, request.data.account, request.data.messageId]);
  return { link, argv: source.availability, timeout: source.timeoutSeconds * 1000, request: request.data };
}

export async function verifyDeadlineMail(items: DeskItem[], sources: DeskSourceConfig[], readings: SourceReading[], now: number, classified?: Map<string, MailClassification>, deadline = AbortSignal.timeout(5000)): Promise<void> {
  const candidates = items.filter(item => item.kind === "mail" && item.dueFrom !== undefined && item.deadlineEvidence?.length === 1);
  if (!candidates.length || !sources.some(source => source.availability?.length)) return;
  const index = indexMail(readings);
  const pending = candidates.map(item => resolveTarget(item, sources, index.get(item.key), now, classified)).filter(target => target !== undefined);
  const tasks = pending.values();
  async function worker() {
    for (const { link, argv, timeout, request } of tasks) {
      if (deadline.aborted) return;
      link.availability = await check(argv, timeout, request, deadline);
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, pending.length) }, worker));
}
