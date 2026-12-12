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
type Desk = Pick<DeskView, "today" | "ahead" | "sources" | "calendarAvailability"> & {
  items: Pick<DeskItem, "kind" | "key" | "title" | "score">[];
};
interface Studio { waits: { slug: string; question: string }[]; partial: boolean }
type Attention = WallOperational["needsYou"][number];
interface Grant { kind: "attention" | "task" | "meeting" | "evidence"; key: string; href: string }

export interface WallOperationalSources {
  desk?: (now: number, signal: AbortSignal) => Promise<Desk>;
  myDay?: (now: number, signal: AbortSignal) => Promise<Day>;
  studio?: (signal: AbortSignal) => Promise<Studio>;
  live?: (signal: AbortSignal) => Promise<LiveWorkSnapshot | null>;
  placement?: (signal: AbortSignal) => Promise<PlacementSnapshot | undefined>;
  grants?: readonly Grant[];
  principalEvidence?: true;
  workProjects?: readonly { kind: WallWorkFact["kind"]; id: string; project: string }[];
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

function project(now: number, target: WallAudience, sources: WallOperationalSources, desk?: Desk, day?: Day, studio?: Studio,
  live?: LiveWorkSnapshot, placement?: PlacementSnapshot) {
  const { grants = [], principalEvidence, workProjects = [] } = sources;
  const missing = target === "personal" ? "unavailable" : "withheld";
  const calendars = desk?.calendarAvailability?.sources.filter(source => source.kind !== "attention") ?? [];
  const operational: WallOperational = {
    coverage: {
      desk: desk ? desk.sources.some(row => !row.ok) ? "partial" : "ready" : missing,
      calendar: !calendars.some(row => row.kind === "calendar") ? missing : calendars.some(row => row.kind === "unknown") ? "partial" : "ready",
      myDay: day ? day.partial || day.selection.kind === "unavailable" ? "partial" : "ready" : missing,
      studio: studio ? studio.partial ? "partial" : "ready" : missing,
      live: !live?.sources.some(row => row.state === "ready") ? missing : live.sources.some(row => row.state !== "ready") ? "partial" : "ready",
      placement: placement?.coverage ?? missing,
    },
    now: null, needsYou: [], comingUp: [], liveWork: live ?? null, placement: placement ?? null,
  };
  const work: WallWorkFact[] = [];
  const publishedTo: WallAudience[] = ["personal"];
  function projects(kind: WallWorkFact["kind"], id: string | undefined) {
    const links = workProjects.filter(row => row.kind === kind && row.id === id).map(row => ({ id: row.project, publishedTo }));
    return links.length ? { projects: links } : {};
  }
  const keys = new Set<string>();
  function add(kind: Attention["kind"], key: string, title: string, run?: string) {
    const released = text(title);
    if (!released || keys.has(key)) return;
    keys.add(key);
    operational.needsYou.push({ id: run ?? opaque("attention", key), kind, title: released, ...review(grants, "attention", key) });
  }
  for (const item of desk?.items.toSorted((a, b) => b.score - a.score) ?? []) {
    const kind = decision.safeParse(item.kind).data;
    if (!kind || !item.key) continue;
    add(kind, item.key, item.title);
    if (keys.has(item.key)) keys.add("i:" + item.key);
  }
  for (const thread of studio?.waits ?? []) add("thread", "t:" + thread.slug, thread.question);

  const seen = new Set<string>();
  for (const event of [...desk?.today ?? [], ...desk?.ahead ?? []].sort((a, b) => a.at - b.at)) {
    const { at: start, end, key } = event;
    const title = text(event.title);
    if (!key || !title || event.kind !== "meeting" || end === undefined || end <= now || end <= start ||
        !instant.safeParse(start).success || !instant.safeParse(end).success || seen.has(key)) continue;
    seen.add(key);
    const id = opaque("meeting", key);
    operational.comingUp.push({ kind: "meeting", title, start, end, id, ...review(grants, "meeting", key) });
    work.push({ id, kind: "meeting", title, publishedTo, ...projects("meeting", key), start: new Date(start).toISOString(), end: new Date(end).toISOString() });
  }

  if (day) {
    const { selection, suggested } = day;
    const chosen = selection.kind === "manual" ? selection.id : selection.kind === "automatic" ? suggested?.id : undefined;
    const tasks = new Set<string>();
    for (const { task, areaTitle, path } of day.items) {
      const title = text(task.title);
      if (!title || !task.id || task.done || tasks.has(task.id)) continue;
      tasks.add(task.id);
      const id = opaque("task", task.id);
      const context = [areaTitle, ...path].flatMap(label => text(label) ?? []);
      const dueDate = z.iso.date().safeParse(task.dueDate).data;
      const todo = { id, title, context, ...(dueDate && { dueDate }), ...review(grants, "task", task.id) };
      const active = chosen === task.id;
      if (active) operational.now = { ...todo, selection: selection.kind === "manual" ? "manual" : suggested?.unverified ? "unverified" : "suggested" };
      operational.comingUp.push({ ...todo, kind: "todo" });
      work.push({ id, kind: "task", title, publishedTo, active, ...projects("task", task.id),
        ...(dueDate && { due: new Date(dueDate + "T23:59:59.999").toISOString() }) });
    }
  }

  for (const run of live?.runs ?? []) {
    delete run.openSession;
    for (const criterion of run.criteria ?? []) {
      const evidence = criterion.evidence;
      if (!evidence?.href) continue;
      const destination = principalEvidence ? safeReview(evidence.href) : review(grants, "evidence", run.id, evidence.href);
      if (!destination.review) delete evidence.href;
    }
    const title = run.title ?? run.worker ?? run.source;
    const waits = run.state === "waiting" && run.waitingOn === "principal";
    const attentionKey = waits ? run.attentionKey : undefined;
    if (attentionKey) add("run", attentionKey, title, run.id);
    else if (waits) operational.needsYou.push({ id: run.id, kind: "run", title });
    work.push({ id: run.id, kind: "run", title, publishedTo, active: run.state === "working" || run.state === "waiting",
      ...projects("run", run.projectId),
      ...(attentionKey && { wait: { principal: true, attentionKey, publishedTo } }) });
  }
  return { operational, work };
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
  const [desk, day, studio, live, placement] = await Promise.all([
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
  return project(now, target, sources, desk, day, studio, live, placement);
}
