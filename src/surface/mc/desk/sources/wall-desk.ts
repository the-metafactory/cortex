import type { Database } from "bun:sqlite";
import { listVigilSubjects } from "../../../../vigil/subjects-view";
import type { PlacementAccess } from "../../api/desk-live-work";
import { withoutHandled } from "../actions";
import { assistantNameOf } from "../assistant-name";
import { readDone } from "../autonomy";
import { calendarAvailability, currentGap } from "../calendar-availability";
import { calendarEvents } from "../calendar-events";
import { listCalendars } from "../calendars";
import type { DeskOptions, DeskRuntime, DeskVigilSource } from "../compose";
import { applyCorrections, readCorrections } from "../corrections";
import { deferredItems } from "../item-defer";
import type { LiveWorkAccess } from "../live-work";
import { replyHistory, replyTargetKey } from "../mail-reply-history";
import { handoffItems, checkedHandoffs } from "../mail-handoff";
import { AHEAD_DAYS } from "../mail-triage";
import { movedKeys, readMyDay, sourceIdentity } from "../my-day";
import { rankItems } from "../rank";
import { readStudioFiles } from "../studio/read";
import { waitsOnYou } from "../studio/thread-facts";
import { buildStudioView } from "../studio/view";
import { taskHandoffItems } from "../task-handoff";
import { openTaskHandoffs } from "../task-handoff-store";
import { startOfDay } from "../time";
import { nextTask } from "../time-first";
import { indexWorkProjects, type WallOperationalSources } from "../wall-operational";
import { readRangerState } from "./ranger";

function cachedReadings(runtime: DeskRuntime, desk: DeskOptions, now: number) {
  const cached = new Map(runtime.sourceCache?.cached().map(row => [row.id, row]));
  return desk.sources.flatMap(source => {
    const row = cached.get(source.id);
    return row?.error === null && now >= row.readAt && now - row.readAt < source.everySeconds * 1000 ? [row] : [];
  });
}

function calendar(db: Database, runtime: DeskRuntime, desk: DeskOptions, now: number) {
  const readings = cachedReadings(runtime, desk, now);
  const availability = calendarAvailability({ sources: desk.sources, readings, calendars: listCalendars(db), now });
  return { readings, availability };
}

async function readAttention(db: Database, runtime: DeskRuntime, desk: DeskOptions, vigil: DeskVigilSource | undefined, now: number) {
  const [ranger, vigilRows] = await Promise.allSettled([
    desk.rangerUrl ? readRangerState(desk.rangerUrl) : null,
    vigil?.enabled ? listVigilSubjects(db, undefined, vigil.cadence) : [],
  ]);
  const done = new Set(readDone(db, now).filter(row => row.status === "done").map(row => row.attemptKey));
  const filtered = ranger.status === "fulfilled" && ranger.value
    ? withoutHandled(ranger.value, { has: key => done.has(key) || runtime.ledger.has(key) }) : null;
  const subjects = vigilRows.status === "fulfilled" ? vigilRows.value : [];
  const ranked = rankItems({ now, subjects, areas: desk.areas, ranger: filtered?.state ?? null, hidden: filtered?.hidden });
  if (desk.mailHandoff) {
    const readings = cachedReadings(runtime, desk, now);
    const listed = new Set(readings.flatMap(row => row.mail.map(mail => replyTargetKey({ ...mail, sourceId: row.id }))));
    ranked.push(...handoffItems(checkedHandoffs(db, replyHistory(readings)).rows, listed, now, assistantNameOf(desk)).filter(item => item.attention === "action"));
  }
  if (desk.dispatch) ranked.push(...taskHandoffItems(openTaskHandoffs(db), desk.dispatch, now));
  const deferred = new Set(deferredItems(db, now).map(row => row.key));
  const moved = movedKeys(db);
  const corrections = readCorrections(db);
  const items = applyCorrections(ranked, corrections.ok ? corrections.corrections : [])
    .filter(row => !deferred.has(row.key) && !moved.has(sourceIdentity(row)));
  const sources = [
    { id: "ranger", ok: ranger.status === "fulfilled" },
    { id: "vigil", ok: vigilRows.status === "fulfilled" },
    { id: "corrections", ok: corrections.ok },
  ];
  return { items, sources };
}

export function wallDeskSources(db: Database, runtime: DeskRuntime | undefined, vigil: DeskVigilSource | undefined,
  principal: string, access?: LiveWorkAccess, placement?: PlacementAccess,
  workProjects?: Parameters<typeof indexWorkProjects>[0]): WallOperationalSources {
  if (!principal) return {};
  const sources: WallOperationalSources = { workProjects: indexWorkProjects(workProjects) };
  if (access) {
    sources.live = async signal => await access(principal, signal) ?? null;
    sources.principalEvidence = true;
  }
  if (placement) sources.placement = signal => placement(principal, signal);
  const desk = runtime?.options;
  if (!runtime || !desk?.enabled) return sources;
  sources.calendar = now => {
    const { readings, availability } = calendar(db, runtime, desk, now);
    const visible = new Set(availability.events.map(row => row.key));
    const events = readings.flatMap(row => row.events.map(event => ({ ...event, sourceId: row.id, area: row.area })));
    const today = calendarEvents(events, now, startOfDay(now, AHEAD_DAYS)).filter(row => visible.has(row.key));
    return Promise.resolve({ today, ahead: [], calendarAvailability: availability });
  };
  sources.desk = now => readAttention(db, runtime, desk, vigil, now);
  const studio = desk.studio;
  if (studio) sources.studio = async () => {
    const { files, problems } = await readStudioFiles(studio.dir);
    const view = buildStudioView(files, studio, desk.areas, problems);
    return { partial: !!view.problems.length, waits: view.active.filter(waitsOnYou).map(({ slug, question }) => ({ slug, question })) };
  };
  sources.myDay = now => {
    const day = readMyDay(db, desk, now);
    const next = nextTask(day, currentGap(calendar(db, runtime, desk, now).availability, now));
    return Promise.resolve({
      items: day.items, selection: day.work.selection,
      partial: !!runtime.adapterDay,
      suggested: next.kind === "none" ? null : { id: next.item.task.id, unverified: next.kind === "unverified" },
    });
  };
  return sources;
}
