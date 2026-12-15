import type { Database } from "bun:sqlite";
import { z } from "zod";
import { isLoopbackSideband } from "../../../common/sideband/loopback";
import type { DeskMailDetailResponse } from "../../../desk-api/wire";
import type { DeskRuntime } from "../desk/compose";
import { deferredItems } from "../desk/item-defer";
import { offDeskIds } from "../desk/links";
import { resolveListedMail, type ListedMail } from "../desk/mail-actions";
import { readMailDetail } from "../desk/mail-detail";
import { movedTarget } from "../desk/mail-move";
import { digestedIds } from "../desk/mail-rules";
import { mailMovedToMyDay } from "../desk/my-day";
import { typedJson } from "../desk/typed-response";
import { stackPrincipalOf } from "./desk-connections";
import type { MutationGuardContext } from "./mutation-guard";

const MailDetailInput = z.strictObject({ key: z.string().startsWith("mail:").min(6).max(1000) });
const FORWARDED = ["forwarded", "x-forwarded-for", "x-forwarded-host", "cf-connecting-ip", "cf-access-jwt-assertion"];
const STATUS: Record<DeskMailDetailResponse["status"], number> = {
  found: 200, unknown: 409, missing: 404, failed: 502, forbidden: 403, unavailable: 409, invalid: 400,
};
const headers = { "Cache-Control": "no-store" };
const answer = (body: DeskMailDetailResponse, status = STATUS[body.status]) => typedJson(body, { status, headers });

function isDirectLoopback(req: Request, guard: MutationGuardContext, url: URL): boolean {
  const origin = req.headers.get("origin");
  return guard.isLoopback && isLoopbackSideband(url.href) &&
    (!origin || isLoopbackSideband(origin)) && !FORWARDED.some(header => req.headers.has(header));
}

async function detailInput(req: Request): Promise<unknown> {
  if (req.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json" || !req.body) return null;
  const reader = req.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return JSON.parse(text + decoder.decode()) as unknown;
      bytes += chunk.value.length;
      if (bytes > 4096) {
        await reader.cancel();
        return null;
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
  } catch (_error) {
    return null;
  } finally {
    reader.releaseLock();
  }
}

function cardMail(db: Database, runtime: DeskRuntime, key: string): { mail: ListedMail; expiresAt: number } | undefined {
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

export async function handleDeskMailDetail(req: Request, db: Database, runtime: DeskRuntime | undefined, guard: MutationGuardContext, url: URL): Promise<Response> {
  if (req.method !== "POST") return new Response(null, { status: 405, headers: { ...headers, Allow: "POST" } });
  const principal = await stackPrincipalOf(req, guard);
  if (principal instanceof Response) return answer({ status: "forbidden" }, principal.status);
  if (!isDirectLoopback(req, guard, url)) return answer({ status: "forbidden" });
  if (url.search) return answer({ status: "invalid" });
  if (!runtime?.options?.enabled) return answer({ status: "unavailable" });
  const parsed = MailDetailInput.safeParse(await detailInput(req));
  if (!parsed.success) return answer({ status: "invalid" });
  const { key } = parsed.data;
  const card = cardMail(db, runtime, key);
  if (!card?.mail.account || (runtime.now ?? Date.now)() > card.expiresAt) return answer({ status: "unknown" });
  const { mail } = card;
  const config = runtime.options.mailActions;
  if (!config?.detail?.length) return answer({ status: "unavailable" });
  const stillVisible = () => {
    const visible = cardMail(db, runtime, key)?.mail;
    return visible?.sourceId === mail.sourceId && visible.account === mail.account &&
      visible.receivedAt === mail.receivedAt && visible.from.address === mail.from.address && runtime.options?.mailActions === config;
  };
  return answer(await readMailDetail(mail, config.detail, config.timeoutSeconds * 1000, req.signal, stillVisible));
}
