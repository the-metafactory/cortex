import { isDeepStrictEqual } from "node:util";
import type { Envelope } from "../../../bus/myelin/envelope-validator";
import { stackFromEnvelope } from "../../../bus/myelin/envelope-validator";
import type { MyelinRuntime } from "../../../bus/myelin/runtime";
import { registerLocalSurface, type SurfaceRouter } from "../../../bus/surface-router";
import { DISPATCH_TERMINAL, PROCESS_TYPE } from "../../../bus/run-ledger-funnel";
import { LIVE_WORK_OUTCOMES, type LiveWorkRun } from "../../../desk-api/wire/live-work";
import type { StudioThinking } from "../../../desk-api/wire/studio";
import { MAX_SNAPSHOT_ITEMS, completionDeadline } from "./live-work";
import type { createLiveWorkIdentity } from "./live-work-identity";
import type { createLiveWorkProjection } from "./live-work-projection";

const SOURCE = "cortex";
const LEDGER_TYPE = "execution.run.finished";
const STUDIO_REFRESH_MS = 15_000;
const RUN_LIMIT = 2 * Math.floor(MAX_SNAPSHOT_ITEMS / 5);

type Origin = "dispatch" | "job" | "studio";
type Outcome = Extract<LiveWorkRun, { state: "completed" }>["outcome"];
interface Completion { startedAt?: number; endedAt: number; outcome: Outcome }

interface BackgroundOptions {
  principal: string;
  busPrincipal: string;
  stack: string;
  projection: Pick<ReturnType<typeof createLiveWorkProjection>, "update">;
  identity: ReturnType<typeof createLiveWorkIdentity>;
  runtime: Pick<MyelinRuntime, "enabled" | "subscribe" | "watchConnection">;
  router: Pick<SurfaceRouter, "register">;
  readStudio?: () => Promise<StudioThinking>;
  scheduleStudioRefresh?: (refresh: () => void) => () => void;
  now?: () => number;
  capacity?: number;
  scheduleCapacityCheck?: (at: number, check: () => void) => () => void;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= 1_024 ? value : undefined;
}

function time(value: unknown, now: number): number | undefined {
  if (typeof value !== "string") return undefined;
  const at = Date.parse(value);
  return Number.isFinite(at) && at >= 0 && at <= now ? at : undefined;
}

function terminal(endedAt: number | undefined, outcome: Outcome, startedAt?: number): Completion | undefined {
  if (endedAt === undefined || (startedAt !== undefined && startedAt > endedAt)) return undefined;
  return { endedAt, outcome, ...(startedAt !== undefined && { startedAt }) };
}

function scheduleStudioPoll(refresh: () => void): () => void {
  const timer = setTimeout(refresh, STUDIO_REFRESH_MS);
  timer.unref();
  return () => { clearTimeout(timer); };
}

const TITLES = { dispatch: "Dispatch", job: "Background job", studio: "Studio thinking" } as const;

export function createBackgroundLiveWork({
  principal, busPrincipal, stack, projection, identity, runtime, router, readStudio, scheduleStudioRefresh = scheduleStudioPoll,
  now = Date.now, capacity = RUN_LIMIT,
  scheduleCapacityCheck = (at, check) => {
    const timer = setTimeout(check, Math.max(0, at - now()));
    timer.unref();
    return () => { clearTimeout(timer); };
  },
}: BackgroundOptions) {
  const prefix = `local.${busPrincipal}.${stack}.`;
  const stackId = `${busPrincipal}/${stack}`;
  const busRuns = new Map<string, LiveWorkRun>();
  const terminalSessions = new Set<string>();
  const studioLedger = new Map<string, Completion>();
  let studioRuns = new Map<string, LiveWorkRun>();
  let busOnline = false;
  let studioOnline = false;
  let omittedCompletionUntil = 0;
  let lostUnresolvedAttempt = false;
  let capacityCheck: { at: number; cancel: () => void } | undefined;
  let studioOverflow = false;
  const lifetime = new AbortController();
  const isStopped = () => lifetime.signal.aborted;
  let revision = 0;
  let unregister: (() => void) | null = null;
  let cancelStudioRefresh: (() => void) | undefined;

  const runId = (origin: Origin, upstreamId: string) => identity(SOURCE, "run", JSON.stringify([origin, upstreamId]));
  const sessionId = (origin: Origin, upstreamId: string, dispatchSession?: string) =>
    identity(SOURCE, "session", JSON.stringify(dispatchSession ? [origin, "session", dispatchSession] : [origin, "attempt", upstreamId]));

  function facts(origin: Origin, upstreamId: string, session?: string) {
    return { id: runId(origin, upstreamId), sessionId: sessionId(origin, upstreamId, session), source: SOURCE, title: TITLES[origin] } as const;
  }

  function remember(runs: Map<string, LiveWorkRun>, run: LiveWorkRun) {
    const previous = runs.get(run.id);
    if (previous?.state === "completed") return false;
    if (run.state !== "completed" && previous?.lastEvidenceAt !== undefined &&
        previous.lastEvidenceAt >= (run.lastEvidenceAt ?? -1)) return false;
    if (isDeepStrictEqual(previous, run)) return false;
    runs.set(run.id, run);
    return true;
  }

  function scheduleCapacityRecovery(at: number, runs: readonly LiveWorkRun[]): void {
    let next = omittedCompletionUntil > at ? omittedCompletionUntil : Infinity;
    if (runs.length > capacity) {
      for (const run of runs) if (run.state === "completed") next = Math.min(next, completionDeadline(run.endedAt));
    }
    if (capacityCheck?.at === next) return;
    capacityCheck?.cancel();
    capacityCheck = Number.isFinite(next) && busOnline && !lostUnresolvedAttempt
      ? { at: next, cancel: scheduleCapacityCheck(next, () => {
        capacityCheck = undefined;
        publish();
      }) }
      : undefined;
  }

  function publish() {
    if (isStopped()) return;
    const at = now();
    const runs = [...busRuns.values(), ...studioRuns.values()].filter(run => run.state !== "completed" || at < completionDeadline(run.endedAt));
    for (const [id, run] of busRuns) {
      if (run.state === "completed" && at >= completionDeadline(run.endedAt)) {
        busRuns.delete(id);
        terminalSessions.delete(id);
      }
    }
    for (const [id, completion] of studioLedger) {
      if (at >= completionDeadline(completion.endedAt)) studioLedger.delete(id);
    }
    scheduleCapacityRecovery(at, runs);
    const ready = (runtime.enabled ? busOnline : studioOnline) && !studioOverflow &&
      !lostUnresolvedAttempt && at >= omittedCompletionUntil && runs.length <= capacity;
    const rev = ++revision;
    if (ready) {
      projection.update({ principal, source: SOURCE, state: "ready", revision: rev, observations: runs.map(run => ({ revision: rev, run })) });
    } else {
      const authorizedCompletedRunIds = runs.filter(run => run.state === "completed").map(run => run.id);
      projection.update({ principal, source: SOURCE, state: "unavailable", revision: rev, authorizedCompletedRunIds });
    }
  }

  function complete(origin: Origin, upstreamId: string, completion: Completion, session?: string): boolean {
    if (now() >= completionDeadline(completion.endedAt)) return false;
    const id = runId(origin, upstreamId);
    const previous = busRuns.get(id);
    const row = facts(origin, upstreamId, session);
    if (previous?.state === "completed") {
      if (session && !terminalSessions.has(id) && previous.endedAt === completion.endedAt && previous.outcome === completion.outcome) {
        terminalSessions.add(id);
        if (previous.sessionId !== row.sessionId) {
          busRuns.set(id, { ...previous, sessionId: row.sessionId });
          return true;
        }
      }
      return false;
    }
    if (session) terminalSessions.add(id);
    return remember(busRuns, {
      ...row,
      ...(!session && previous ? { sessionId: previous.sessionId } : {}),
      ...completion, state: "completed", lastEvidenceAt: completion.endedAt,
    });
  }

  function onLedger({ payload, extensions }: Envelope, at: number): boolean {
    const { ran, producer } = payload;
    const id = (producer === "cortex" ? text(extensions?.attempt_id) : undefined) ?? text(payload.run_id);
    const outcome = LIVE_WORK_OUTCOMES.find(value => value === payload.outcome);
    if (!id || !outcome) return false;
    if (typeof ran !== "object" || ran === null || !("kind" in ran)) return false;
    const startedAt = time(payload.started_at, at);
    if (startedAt === undefined) return false;
    const completion = terminal(time(payload.ended_at, at), outcome, startedAt);
    if (!completion || at >= completionDeadline(completion.endedAt)) return false;
    if (producer === "cortex" && (ran.kind === "dispatch" || ran.kind === "job")) {
      return complete(ran.kind, id, completion);
    } else if (producer === "ranger" && ran.kind === "job") {
      const key = runId("studio", id);
      if (studioLedger.has(key)) return false;
      studioLedger.set(key, completion);
      if (studioLedger.size > capacity) studioLedger.delete(studioLedger.keys().next().value ?? key);
      const previous = studioRuns.get(key);
      return previous ? remember(studioRuns, { ...previous, ...completion, state: "completed", lastEvidenceAt: completion.endedAt }) : false;
    }
    return false;
  }

  function onProcess(envelope: Envelope, at: number): boolean {
    const { payload } = envelope;
    const startedAt = time(payload.started_at, at);
    if (startedAt === undefined) return false;
    const id = text(payload.attempt_id);
    const evidenceAt = time(envelope.timestamp, at);
    if (payload.outcome === "started" && payload.spawned !== false && id && evidenceAt !== undefined && evidenceAt >= startedAt) {
      return remember(busRuns, { ...facts("job", id), state: "working", startedAt, lastEvidenceAt: evidenceAt, phase: "Running" });
    }
    if (payload.outcome !== "completed" && payload.outcome !== "failed") return false;
    const completion = terminal(evidenceAt, payload.outcome === "completed" ? "succeeded" : "failed", startedAt);
    return completion ? complete("job", id ?? envelope.id, completion) : false;
  }

  function onDispatch(envelope: Envelope, at: number): boolean {
    const { type, payload } = envelope;
    const explicitAttempt = text(payload.attempt_id);
    const id = explicitAttempt ?? text(payload.task_id);
    if (!id) return false;
    const session = text(payload.cc_session_id);
    const row = facts("dispatch", id, session);
    if (Object.hasOwn(DISPATCH_TERMINAL, type)) {
      const mapping = DISPATCH_TERMINAL[type as keyof typeof DISPATCH_TERMINAL];
      const completion = terminal(time(payload[mapping.endedAt], at), mapping.outcome, time(payload.started_at, at));
      return completion ? complete("dispatch", id, completion, session) : false;
    } else if (type === "dispatch.task.started" && explicitAttempt) {
      const startedAt = time(payload.started_at, at);
      if (startedAt === undefined) return false;
      return remember(busRuns, { ...row, state: "dormant", startedAt, phase: "Starting" });
    } else if (type === "dispatch.task.post" && explicitAttempt) {
      const previous = busRuns.get(row.id);
      const activityAt = time(envelope.timestamp, at);
      if (activityAt !== undefined && (previous?.startedAt ?? 0) <= activityAt) {
        return remember(busRuns, { ...row, ...previous, state: "working", phase: "Running", lastEvidenceAt: activityAt, activity: "Published an update" });
      }
    } else if (explicitAttempt && type === "dispatch.task.dispatched" && !busRuns.has(row.id)) {
      const queuedAt = time(envelope.timestamp, at);
      if (queuedAt !== undefined) return remember(busRuns, { ...row, state: "dormant", phase: "Queued" });
    }
    return false;
  }

  function enforceBusCapacity(): void {
    if (busRuns.size <= capacity) return;
    let evicted: LiveWorkRun | undefined;
    for (const run of busRuns.values()) {
      if (!evicted || (run.state === "completed" && (evicted.state !== "completed" || run.endedAt < evicted.endedAt))) evicted = run;
    }
    if (!evicted) return;
    busRuns.delete(evicted.id);
    terminalSessions.delete(evicted.id);
    if (evicted.state === "completed") {
      omittedCompletionUntil = Math.max(omittedCompletionUntil, completionDeadline(evicted.endedAt));
    } else {
      lostUnresolvedAttempt = true;
    }
  }

  function observe(envelope: Envelope, subject: string): void {
    if (isStopped() || !busOnline || subject !== prefix + envelope.type || envelope.sovereignty.classification !== "local" ||
        stackFromEnvelope(envelope) !== stackId) return;
    const at = now();
    const changed = envelope.type === LEDGER_TYPE ? onLedger(envelope, at) :
      envelope.type === PROCESS_TYPE ? onProcess(envelope, at) :
      envelope.type.startsWith("dispatch.task.") && onDispatch(envelope, at);
    if (!changed) return;
    enforceBusCapacity();
    publish();
  }

  function setStudioFacts(online: boolean, overflow: boolean, runs: Map<string, LiveWorkRun>): void {
    if (studioOnline === online && studioOverflow === overflow && isDeepStrictEqual(studioRuns, runs)) return;
    studioOnline = online;
    studioOverflow = overflow;
    studioRuns = runs;
    publish();
  }

  function updateStudio(reading: StudioThinking): void {
    if (reading.kind === "unavailable") {
      setStudioFacts(false, false, new Map([...studioRuns].filter(([, run]) => run.state === "completed")));
      return;
    }
    const at = now();
    const next = new Map<string, LiveWorkRun>();
    let overflow = false;
    for (const entry of reading.runs) {
      const row = facts("studio", entry.runUuid);
      const startedAt = time(entry.startedAt, at);
      const queuedAt = time(entry.queuedAt, at);
      const completion = studioLedger.get(row.id) ?? (entry.status === "succeeded" || entry.status === "failed"
        ? terminal(time(entry.finishedAt, at), entry.status, startedAt)
        : undefined);
      const previous = studioRuns.get(row.id);
      if (previous?.state === "completed") {
        if (at < completionDeadline(previous.endedAt)) remember(next, previous);
      } else if (completion) {
        if (at < completionDeadline(completion.endedAt)) {
          remember(next, { ...row, ...completion, state: "completed", lastEvidenceAt: completion.endedAt });
        }
      } else if (entry.status === "running" && startedAt !== undefined) {
        remember(next, { ...row, state: "working", startedAt, lastEvidenceAt: startedAt, phase: "Thinking" });
      } else if (entry.status === "queued" && queuedAt !== undefined) {
        remember(next, { ...row, state: "dormant", phase: "Queued" });
      }
      if (next.size > capacity) {
        overflow = true;
        break;
      }
    }
    setStudioFacts(true, overflow, next);
  }

  async function refreshStudio(): Promise<void> {
    if (!readStudio || isStopped()) return;
    try {
      const reading = await readStudio();
      if (!isStopped()) updateStudio(reading);
    } catch (error) {
      if (!isStopped()) {
        console.error("cortex: Live work Studio reader failed", error instanceof Error ? error.name : typeof error);
        updateStudio({ kind: "unavailable", reason: "Studio queue unavailable" });
      }
    }
    if (!isStopped()) {
      cancelStudioRefresh = scheduleStudioRefresh(() => { void refreshStudio(); });
    }
  }

  async function start(): Promise<void> {
    if (readStudio) void refreshStudio();
    unregister = await registerLocalSurface(router, runtime, {
      id: "desk-live-work-background",
      subjects: [`${prefix}dispatch.task.*`, prefix + PROCESS_TYPE, prefix + LEDGER_TYPE],
      render(envelope, _signal, subject) {
        if (subject) observe(envelope, subject);
        return Promise.resolve();
      },
    }, connected => {
      if (isStopped()) return;
      if (!connected) {
        lostUnresolvedAttempt = false;
        omittedCompletionUntil = 0;
        capacityCheck?.cancel();
        capacityCheck = undefined;
        for (const [id, run] of busRuns) if (run.state !== "completed") busRuns.delete(id);
        studioLedger.clear();
      }
      busOnline = connected;
      publish();
    });
    if (isStopped()) unregister?.();
    else if (!unregister) publish();
  }

  return {
    start,
    stop: () => {
      lifetime.abort();
      cancelStudioRefresh?.();
      capacityCheck?.cancel();
      unregister?.();
      return Promise.resolve();
    },
  };
}
