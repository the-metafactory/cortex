import type { Database } from "bun:sqlite";
import { composeCurrentDay, type DeskRuntime, type DeskVigilSource } from "../desk/compose";
import { changeMyDay } from "../desk/my-day";
import { readObservedMyDay, withSyncedBalance } from "../desk/studio-my-day";
import { MyDayRequestSchema } from "../desk/my-day-schema";
import { findListedMail } from "../desk/mail-actions";
import { logMailTodo } from "../desk/mail-log";
import { calendarAvailability, currentGap } from "../desk/calendar-availability";
import { listCalendars } from "../desk/calendars";
import { nextTask } from "../desk/time-first";
import type { MyDayResponse } from "../../../desk-api/wire/my-day";

export async function handleDeskMyDay(req: Request, db: Database, runtime: DeskRuntime | undefined, vigil?: DeskVigilSource, now = runtime?.now?.() ?? Date.now()): Promise<Response> {
  const desk = runtime?.options;
  if (!desk?.enabled || !runtime) return Response.json({ error: "The Desk is turned off." }, { status: 409 });
  if (req.method === "GET") {
    const refresh = new URL(req.url).searchParams.get("observation") === "refresh";
    const day = runtime.adapterDay;
    const observe = day ? () => day()?.projection(refresh) ?? Promise.resolve(null) : undefined;
    const view = await readObservedMyDay(db, desk, now, observe);
    const configuredSources = new Set(desk.sources.map(source => source.id));
    const readings = (runtime.sourceCache?.cached() ?? []).filter(reading => configuredSources.has(reading.id));
    const availability = calendarAvailability({ sources: desk.sources, readings, calendars: listCalendars(db), now });
    const gap = currentGap(availability, now);
    const response: MyDayResponse = { ...view, now: { at: now, gap, next: nextTask(view, gap) } };
    return Response.json(response, { headers: { "Cache-Control": "no-store" } });
  }
  if (req.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "GET, POST" } });
  const parsed = MyDayRequestSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Provide a valid My day change, date and request id." }, { status: 400 });
  const input = parsed.data;
  const key = (input.command.op === "todo" || input.command.op === "source-plan") ? input.command.key : null;
  const source = key ? (await composeCurrentDay(db, runtime, desk, vigil, now)).items.find(i => i.key === key) : undefined;
  try {
    const changed = await withSyncedBalance(db, desk, now, studio => changeMyDay({ db, desk, now, ...input, studio, ...(source ? { source } : {}) }));
    const mail = key && source?.kind === "mail" ? findListedMail(runtime.sourceCache?.cached() ?? [], key) : null;
    if (mail) logMailTodo(db, mail, "desk", now);
    if (runtime.sourceChecks) void runtime.sourceChecks.kick(db, desk).catch((err: unknown) => { console.error("[desk] source complete commands failed to run:", err); });
    return Response.json(changed, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return Response.json({ error: err instanceof Error ? err.message : "Could not change My day." }, { status: 409 });
  }
}
