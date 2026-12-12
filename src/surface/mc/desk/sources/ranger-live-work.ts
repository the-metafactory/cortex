import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  LIVE_WORK_SOURCES,
  LIVE_WORK_VERSION,
  LIVE_WORK_WAIT_TARGETS,
  type LiveWorkRun,
} from "../../../../desk-api/wire/live-work";
import type { createLiveWorkIdentity } from "../live-work-identity";
import type { createLiveWorkProjection } from "../live-work-projection";
import { MAX_SNAPSHOT_ITEMS, WORKING_MS, isRangerAttentionKey } from "../live-work";
import { createRangerPlacement } from "./ranger-placement";
import { rangerItemKey, readRangerState, type RangerCurrent, type RangerNeedsYou, type RangerState } from "./ranger";

const Identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
const Phase = z.enum(["implement", "review", "awaiting-review", "awaiting-merge", "close"]);
const WaitTarget = z.enum(LIVE_WORK_WAIT_TARGETS);
const PullRequest = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

type Identity = ReturnType<typeof createLiveWorkIdentity>;
type Projection = ReturnType<typeof createLiveWorkProjection>;
type RangerEntry = RangerCurrent | RangerNeedsYou;
const MAX_ENTRIES = MAX_SNAPSHOT_ITEMS - LIVE_WORK_SOURCES.length;
const RANGER_LIVE_WORK_TIMEOUT_MS = 500;

function timestamp(value: unknown): number | undefined {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value)) return undefined;
  const at = Date.parse(value);
  if (!Number.isFinite(at) || at < 0) return undefined;
  const canonical = new Date(at).toISOString();
  return canonical === value || canonical.replace(".000Z", "Z") === value ? at : undefined;
}

function attentionKey(entry: RangerEntry): string | undefined {
  if (typeof entry.repo !== "string" || typeof entry.nodeId !== "string") return undefined;
  const key = rangerItemKey(`${entry.repo}#${entry.nodeId}`);
  return isRangerAttentionKey(key) ? key : undefined;
}

function toRun(entry: RangerEntry, identify: Identity, fromAttention: boolean, generatedAt: number): LiveWorkRun | undefined {
  const attemptId = Identifier.safeParse(entry.attemptId).data;
  const sessionId = Identifier.safeParse(entry.sessionId).data;
  if (!attemptId || !sessionId ||
      ("stale" in entry && entry.stale !== undefined && typeof entry.stale !== "boolean")) return undefined;
  const lastEvidenceAt = timestamp(entry.lastEvidenceAt);
  const startedAt = "startedAt" in entry ? timestamp(entry.startedAt) : undefined;
  if ((startedAt !== undefined && startedAt > generatedAt) ||
      (lastEvidenceAt !== undefined && (lastEvidenceAt > generatedAt || lastEvidenceAt < (startedAt ?? 0)))) return undefined;

  const phase = Phase.safeParse(entry.phase).data;
  const pr = PullRequest.safeParse(entry.prNumber).data;
  const details = {
    id: identify("ranger", "run", attemptId),
    source: "ranger" as const,
    sessionId: identify("ranger", "session", sessionId),
    worker: "Ranger",
    ...(startedAt !== undefined && { startedAt }),
    ...(lastEvidenceAt !== undefined && { lastEvidenceAt }),
    ...(phase && { phase }),
    ...(pr !== undefined && entry.prLabel === `PR #${pr}` && { pullRequest: pr }),
  };
  if (fromAttention && (entry.waitingOn !== "principal" ||
      (entry.status !== "parked" && entry.status !== "failed" && entry.status !== "awaiting-merge"))) return undefined;
  if (entry.waitingOn !== undefined) {
    const waitingOn = WaitTarget.safeParse(entry.waitingOn).data;
    if (!waitingOn) return undefined;
    const key = fromAttention && waitingOn === "principal" ? attentionKey(entry) : undefined;
    return { ...details, state: "waiting", waitingOn, ...(key && { attentionKey: key }) };
  }
  if (fromAttention || (entry.status !== "running" && entry.status !== "claimed") || lastEvidenceAt === undefined) return undefined;
  if ("stale" in entry && entry.stale === true) return { ...details, state: "dormant" };
  return { ...details, state: "working", lastEvidenceAt };
}

function readRuns(state: RangerState, identify: Identity, generatedAt: number): LiveWorkRun[] | undefined {
  if (state.liveWorkVersion !== LIVE_WORK_VERSION || state.refreshError !== null) return undefined;

  const runs = new Map<string, { run: LiveWorkRun; entry: RangerEntry }>();
  const unpairedPrincipalWaits = new Set<string>();
  for (const entry of state.current) {
    const run = toRun(entry, identify, false, generatedAt);
    if (!run || runs.has(run.id)) return undefined;
    if (run.state === "waiting" && run.waitingOn === "principal") unpairedPrincipalWaits.add(run.id);
    runs.set(run.id, { run, entry });
  }
  const attentionIds = new Set<string>();
  const attentionSubjects = new Set<string>();
  for (const entry of state.needsYou) {
    const run = toRun(entry, identify, true, generatedAt);
    if (!run || typeof entry.repo !== "string" || typeof entry.nodeId !== "string") return undefined;
    const subject = JSON.stringify([entry.repo, entry.nodeId]);
    if (attentionIds.has(run.id) || attentionSubjects.has(subject)) return undefined;
    attentionIds.add(run.id);
    attentionSubjects.add(subject);
    const current = runs.get(run.id);
    if (current && (current.run.sessionId !== run.sessionId || current.run.state !== "waiting" ||
        run.state !== "waiting" || current.run.waitingOn !== "principal" || run.waitingOn !== "principal" ||
        current.entry.status !== "awaiting-merge" || entry.status !== "awaiting-merge" ||
        current.entry.repo !== entry.repo || current.entry.nodeId !== entry.nodeId)) return undefined;
    unpairedPrincipalWaits.delete(run.id);
    runs.set(run.id, { run: { ...current?.run, ...run }, entry });
  }
  if (unpairedPrincipalWaits.size > 0) return undefined;
  return Array.from(runs.values(), ({ run }) => run).sort((left, right) => left.id.localeCompare(right.id));
}

export function createRangerLiveWork(
  url: string,
  principal: string,
  identify: Identity,
  projection: Projection,
  onPlacementChange: (principal: string) => void,
) {
  const placement = createRangerPlacement(principal, identify);
  const lifetime = new AbortController();
  let reading: Promise<void> | undefined;
  let lastGeneratedAt = -1;
  let lastRuns: LiveWorkRun[] | undefined;
  let revision = 0;

  async function refresh(): Promise<void> {
    const nextRevision = ++revision;
    let generatedAt: number | undefined;
    let runs: LiveWorkRun[] | undefined;
    let rawPlacement: unknown;
    try {
      const state = await readRangerState(url, (input, init) => fetch(input, {
        ...init,
        redirect: "error",
        signal: init.signal ? AbortSignal.any([init.signal, lifetime.signal]) : lifetime.signal,
      }), { liveWorkMaxEntries: MAX_ENTRIES, timeoutMs: RANGER_LIVE_WORK_TIMEOUT_MS });
      const reportedAt = timestamp(state.generatedAt);
      const now = Date.now();
      if (reportedAt !== undefined && reportedAt <= now && now - reportedAt < WORKING_MS) {
        generatedAt = reportedAt;
        runs = readRuns(state, identify, generatedAt);
        if (state.refreshError === null && (runs || state.liveWorkVersion === undefined)) {
          rawPlacement = state.placement;
        }
      }
    } catch {
      runs = undefined;
    }
    if (lifetime.signal.aborted) return;
    const repeated = runs && generatedAt === lastGeneratedAt && lastRuns && isDeepStrictEqual(runs, lastRuns);
    const conflicting = generatedAt === lastGeneratedAt && lastRuns && !repeated;
    const changed = placement.update(generatedAt === undefined || conflicting ? undefined : {
      generatedAt, placement: rawPlacement, runs,
    });
    if (changed) onPlacementChange(principal);
    if (repeated) return;
    if (generatedAt !== undefined && generatedAt > lastGeneratedAt) {
      lastGeneratedAt = generatedAt;
      if (runs) {
        lastRuns = runs;
        projection.update({
          principal, source: "ranger", state: "ready", revision: nextRevision,
          observations: runs.map(run => ({ revision: nextRevision, run })),
        });
        return;
      }
    }
    lastRuns = undefined;
    projection.update({ principal, source: "ranger", state: "unavailable", revision: nextRevision });
  }

  return {
    placement: (identity: string) => placement.snapshot(identity),
    refresh(): Promise<void> | undefined {
      if (lifetime.signal.aborted) return undefined;
      reading ??= refresh().finally(() => { reading = undefined; });
      return reading;
    },
    stop() {
      lifetime.abort();
      lastRuns = undefined;
    },
  };
}
