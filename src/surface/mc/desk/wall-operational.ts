import { createHash } from "node:crypto";
import { z } from "zod";
import type { DeskItem, DeskView } from "../../../desk-api/wire/types";
import type { MyDayView } from "../../../desk-api/wire/my-day";
import type { LiveWorkSnapshot } from "../../../desk-api/wire/live-work";
import type { PlacementSnapshot } from "../../../desk-api/wire/placement";
import type { WallOperational } from "../../../desk-api/wire/wall-operational";
import type { WallAudience } from "../../../desk-api/wire/wall";
import { EvidenceHref, ReleasedText, readLiveWork } from "./live-work";
import { projectPlacement } from "./wall-operational-placement";
import type { WallWorkFact } from "./wall-work";

interface Day {
  items: { task: { id: string; title: string; done?: boolean; dueDate?: string }; areaTitle: string; path: string[] }[];
  selection: MyDayView["work"]["selection"];
  suggested: { id: string; unverified: boolean } | null;
  partial?: boolean;
}
type Calendar = Pick<DeskView, "today" | "ahead" | "calendarAvailability">;
type Desk = Pick<DeskView, "sources"> & {
  items: Pick<DeskItem, "kind" | "key" | "title" | "score">[];
};
interface Studio { waits: { slug: string; question: string }[]; partial: boolean }
type Attention = WallOperational["needsYou"][number];
interface Grant { kind: "attention" | "task" | "meeting" | "evidence"; key: string; href: string }

export interface WallOperationalSources {
  calendar?: (now: number) => Promise<Calendar>;
  desk?: (now: number, signal: AbortSignal) => Promise<Desk>;
  myDay?: (now: number, signal: AbortSignal) => Promise<Day>;
  studio?: (signal: AbortSignal) => Promise<Studio>;
  live?: (signal: AbortSignal) => Promise<LiveWorkSnapshot | null>;
  placement?: (signal: AbortSignal) => Promise<PlacementSnapshot | undefined>;
  grants?: readonly Grant[];
  principalEvidence?: true;
  workProjects?: ReturnType<typeof indexWorkProjects>;
}

interface Readings {
  calendar?: Calendar;
  desk?: Desk;
  day?: Day;
  studio?: Studio;
  live?: LiveWorkSnapshot;
  placement?: PlacementSnapshot;
}

const publishedTo: WallAudience[] = ["personal"];

export function indexWorkProjects(rows: readonly { kind: WallWorkFact["kind"]; id: string; project: string }[] = []) {
  return Map.groupBy(rows, row => row.kind + "/" + row.id);
}

function projects(sources: WallOperationalSources, kind: WallWorkFact["kind"], id?: string) {
  const links = id && sources.workProjects?.get(kind + "/" + id);
  return links ? { projects: links.map(row => ({ id: row.project, publishedTo })) } : {};
}

function opaque(kind: string, key: string) {
  return createHash("sha256").update(JSON.stringify([kind, key])).digest("hex");
}

function review(grants: readonly Grant[], kind: Grant["kind"], key: string, match?: string) {
  const grant = grants.find(row => row.kind === kind && row.key === key && (!match || row.href === match));
  return safeReview(grant?.href);
}

function safeReview(href?: string) {
  if (!href?.startsWith("https://github.com/") || !EvidenceHref.safeParse(href).success || new URL(href).href !== href) return {};
  return { review: href };
}

const decision = z.enum(["decision", "grilling", "agent-failed", "agent-blocked", "escalation", "mail-handoff", "task-handoff"]);
const text = (value: string) => ReleasedText.safeParse(value).data;
const instant = z.int().min(0).max(253402300799999);

function coverage(target: WallAudience, { calendar, desk, day, studio, live, placement }: Readings): WallOperational["coverage"] {
  const missing = target === "personal" ? "unavailable" : "withheld";
  const calendars = calendar?.calendarAvailability?.sources.filter(source => source.kind !== "attention") ?? [];
  return {
    desk: desk ? desk.sources.some(row => !row.ok) ? "partial" : "ready" : missing,
    calendar: !calendars.some(row => row.kind === "calendar") ? missing : calendars.some(row => row.kind === "unknown") ? "partial" : "ready",
    myDay: day ? day.partial || day.selection.kind === "unavailable" ? "partial" : "ready" : missing,
    studio: studio ? studio.partial ? "partial" : "ready" : missing,
    live: !live?.sources.some(row => row.state === "ready") ? missing : live.sources.some(row => row.state !== "ready") ? "partial" : "ready",
    placement: placement?.coverage ?? missing,
  };
}

function attention({ desk, studio, live }: Readings, grants: readonly Grant[]) {
  const entries: Attention[] = [];
  const keys = new Set<string>();
  function add(kind: Attention["kind"], key: string, title: string, run?: string) {
    const released = text(title);
    if (!released || keys.has(key)) return;
    keys.add(key);
    entries.push({ id: run ?? opaque("attention", key), kind, title: released, ...review(grants, "attention", key) });
  }
  for (const item of desk?.items.toSorted((a, b) => b.score - a.score) ?? []) {
    const kind = decision.safeParse(item.kind).data;
    if (!kind || !item.key) continue;
    add(kind, item.key, item.title);
    if (keys.has(item.key)) keys.add("i:" + item.key);
  }
  for (const thread of studio?.waits ?? []) add("thread", "t:" + thread.slug, thread.question);

  for (const run of live?.runs ?? []) {
    if (run.state !== "waiting" || run.waitingOn !== "principal") continue;
    const title = run.title ?? run.worker ?? run.source;
    if (run.attentionKey) add("run", run.attentionKey, title, run.id);
    else entries.push({ id: run.id, kind: "run", title });
  }
  return entries;
}

function meetings(now: number, calendar: Calendar | undefined, sources: WallOperationalSources) {
  const entries: WallOperational["comingUp"] = [];
  const work: WallWorkFact[] = [];
  const seen = new Set<string>();
  for (const event of [...calendar?.today ?? [], ...calendar?.ahead ?? []].sort((a, b) => a.at - b.at)) {
    const { at: start, end, key } = event;
    const title = text(event.title);
    if (!key || !title || event.kind !== "meeting" || end === undefined || end <= now || end <= start ||
        !instant.safeParse(start).success || !instant.safeParse(end).success || seen.has(key)) continue;
    seen.add(key);
    const id = opaque("meeting", key);
    entries.push({ kind: "meeting", title, start, end, id, ...review(sources.grants ?? [], "meeting", key) });
    work.push({ id, kind: "meeting", title, publishedTo, ...projects(sources, "meeting", key), start: new Date(start).toISOString(), end: new Date(end).toISOString() });
  }

  return { entries, work };
}

function tasks(day: Day | undefined, sources: WallOperationalSources) {
  const entries: WallOperational["comingUp"] = [];
  const work: WallWorkFact[] = [];
  let current: WallOperational["now"] = null;
  if (day) {
    const { selection, suggested } = day;
    const chosen = selection.kind === "manual" ? selection.id : selection.kind === "automatic" ? suggested?.id : undefined;
    const seen = new Set<string>();
    for (const { task, areaTitle, path } of day.items) {
      const title = text(task.title);
      if (!title || !task.id || task.done || seen.has(task.id)) continue;
      seen.add(task.id);
      const id = opaque("task", task.id);
      const context = [areaTitle, ...path].flatMap(label => text(label) ?? []);
      const dueDate = z.iso.date().safeParse(task.dueDate).data;
      const todo = { id, title, context, ...(dueDate && { dueDate }), ...review(sources.grants ?? [], "task", task.id) };
      const active = chosen === task.id;
      if (active) current = { ...todo, selection: selection.kind === "manual" ? "manual" : suggested?.unverified ? "unverified" : "suggested" };
      entries.push({ ...todo, kind: "todo" });
      work.push({ id, kind: "task", title, publishedTo, active, ...projects(sources, "task", task.id),
        ...(dueDate && { due: new Date(dueDate + "T23:59:59.999").toISOString() }) });
    }
  }

  return { entries, work, current };
}

function runs(live: LiveWorkSnapshot | undefined, sources: WallOperationalSources) {
  const { grants = [], principalEvidence } = sources;
  const work: WallWorkFact[] = [];
  for (const run of live?.runs ?? []) {
    delete run.openSession;
    for (const criterion of run.criteria ?? []) {
      const evidence = criterion.evidence;
      if (!evidence?.href) continue;
      const destination = principalEvidence ? safeReview(evidence.href) : review(grants, "evidence", run.id, evidence.href);
      if (!destination.review) delete evidence.href;
    }
    const title = run.title ?? run.worker ?? run.source;
    const attentionKey = run.state === "waiting" && run.waitingOn === "principal" ? run.attentionKey : undefined;
    work.push({ id: run.id, kind: "run", title, publishedTo, active: run.state === "working" || run.state === "waiting",
      ...projects(sources, "run", run.projectId),
      ...(attentionKey && { wait: { principal: true, attentionKey, publishedTo } }) });
  }
  return { liveWork: live ?? null, work };
}

function project(now: number, target: WallAudience, sources: WallOperationalSources, readings: Readings = {}) {
  const schedule = meetings(now, readings.calendar, sources);
  const plan = tasks(readings.day, sources);
  const activity = runs(readings.live, sources);
  const operational: WallOperational = {
    coverage: coverage(target, readings),
    now: plan.current,
    needsYou: attention(readings, sources.grants ?? []),
    comingUp: [...schedule.entries, ...plan.entries],
    liveWork: activity.liveWork,
    placement: readings.placement ?? null,
  };
  return { operational, work: [...schedule.work, ...plan.work, ...activity.work] };
}

async function isolated<T>(signal: AbortSignal, read: () => Promise<T> | undefined) {
  if (signal.aborted) return;
  const { promise, resolve } = Promise.withResolvers<undefined>();
  const cancel = () => { resolve(undefined); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    return await Promise.race([read(), promise]) ?? undefined;
  } catch (_error) {
    return undefined;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

export async function readWallOperational(target: WallAudience, now: number, parent: AbortSignal, sources: WallOperationalSources = {}) {
  if (target !== "personal") return project(now, target, {});
  const signal = AbortSignal.any([parent, AbortSignal.timeout(5000)]);
  const [calendar, desk, day, studio, live, placement] = await Promise.all([
    isolated(signal, () => sources.calendar?.(now)),
    isolated(signal, () => sources.desk?.(now, signal)),
    isolated(signal, () => sources.myDay?.(now, signal)),
    isolated(signal, () => sources.studio?.(signal)),
    isolated(signal, async () => {
      const input = await sources.live?.(signal);
      return input && readLiveWork("", signal, () => input);
    }),
    isolated(signal, async () => projectPlacement(await sources.placement?.(signal), now)),
  ]);
  if (parent.aborted) return project(now, target, {});
  return project(now, target, sources, { calendar, desk, day, studio, live, placement });
}
