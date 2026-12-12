import type { Envelope } from "../../../bus/myelin/envelope-validator";
import { stackFromEnvelope } from "../../../bus/myelin/envelope-validator";
import type { MyelinRuntime } from "../../../bus/myelin/runtime";
import { DISPATCH_TERMINAL, PROCESS_TYPE } from "../../../bus/run-ledger-funnel";
import { LIVE_WORK_OUTCOMES, type LiveWorkRun } from "../../../desk-api/wire/live-work";
import type { StudioThinking } from "../../../desk-api/wire/studio";
import { MAX_SNAPSHOT_ITEMS, WORKING_MS, completionDeadline } from "./live-work";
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
  runtime: Pick<MyelinRuntime, "enabled" | "observeLocal">;
  readStudio?: () => Promise<StudioThinking>;
  scheduleStudioRefresh?: (refresh: () => void) => () => void;
  now?: () => number;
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
  principal, busPrincipal, stack, projection, identity, runtime, readStudio, scheduleStudioRefresh = scheduleStudioPoll, now = Date.now,
}: BackgroundOptions) {
  const prefix = `local.${busPrincipal}.${stack}.`;
  const stackId = `${busPrincipal}/${stack}`;
  const busRuns = new Map<string, LiveWorkRun>();
  const terminalSessions = new Set<string>();
  const studioLedger = new Map<string, Completion>();
  let studioRuns = new Map<string, LiveWorkRun>();
  let busOnline = false;
  let studioOnline = false;
  let busOverflowUntil = 0;
  let studioOverflow = false;
  const lifetime = new AbortController();
  const isStopped = () => lifetime.signal.aborted;
  let revision = 0;
  let observer: { stop(): Promise<void> } | null = null;
  let cancelStudioRefresh: (() => void) | undefined;

  const runId = (origin: Origin, upstreamId: string) => identity(SOURCE, "run", JSON.stringify([origin, upstreamId]));
  const sessionId = (origin: Origin, upstreamId: string, dispatchSession?: string) =>
    identity(SOURCE, "session", JSON.stringify(dispatchSession ? [origin, "session", dispatchSession] : [origin, "attempt", upstreamId]));

  function facts(origin: Origin, upstreamId: string, session?: string) {
    return { id: runId(origin, upstreamId), sessionId: sessionId(origin, upstreamId, session), source: SOURCE, title: TITLES[origin] } as const;
  }

  function remember(runs: Map<string, LiveWorkRun>, run: LiveWorkRun) {
    const previous = runs.get(run.id);
    if (previous?.state === "completed") return;
    if (run.state !== "completed" && previous?.lastEvidenceAt !== undefined &&
        previous.lastEvidenceAt >= (run.lastEvidenceAt ?? -1)) return;
    runs.set(run.id, run);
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
    const ready = (runtime.enabled ? busOnline : studioOnline) && !studioOverflow && at >= busOverflowUntil && runs.length <= RUN_LIMIT;
    const rev = ++revision;
    if (ready) {
      projection.update({ principal, source: SOURCE, state: "ready", revision: rev, observations: runs.map(run => ({ revision: rev, run })) });
    } else {
      const authorizedCompletedRunIds = runs.filter(run => run.state === "completed").map(run => run.id);
      projection.update({ principal, source: SOURCE, state: "unavailable", revision: rev, authorizedCompletedRunIds });
    }
  }

  function complete(origin: Origin, upstreamId: string, completion: Completion, session?: string): void {
    if (now() >= completionDeadline(completion.endedAt)) return;
    const id = runId(origin, upstreamId);
    const previous = busRuns.get(id);
    const row = facts(origin, upstreamId, session);
    if (previous?.state === "completed") {
      if (session && !terminalSessions.has(id) && previous.endedAt === completion.endedAt && previous.outcome === completion.outcome) {
        terminalSessions.add(id);
        busRuns.set(id, { ...previous, sessionId: row.sessionId });
      }
      return;
    }
    if (session) terminalSessions.add(id);
    remember(busRuns, {
      ...row,
      ...(!session && previous ? { sessionId: previous.sessionId } : {}),
      ...completion, state: "completed", lastEvidenceAt: completion.endedAt,
    });
  }

  function onLedger(payload: Envelope["payload"], at: number): void {
    const { ran, producer } = payload;
    const id = text(payload.run_id);
    const outcome = LIVE_WORK_OUTCOMES.find(value => value === payload.outcome);
    if (!id || !outcome) return;
    if (typeof ran !== "object" || ran === null || !("kind" in ran)) return;
    const startedAt = time(payload.started_at, at);
    if (startedAt === undefined) return;
    const completion = terminal(time(payload.ended_at, at), outcome, startedAt);
    if (!completion || at >= completionDeadline(completion.endedAt)) return;
    if (producer === "cortex" && (ran.kind === "dispatch" || ran.kind === "job")) {
      complete(ran.kind, id, completion);
    } else if (producer === "ranger" && ran.kind === "job") {
      const key = runId("studio", id);
      if (!studioLedger.has(key)) studioLedger.set(key, completion);
      const previous = studioRuns.get(key);
      if (previous) remember(studioRuns, { ...previous, ...completion, state: "completed", lastEvidenceAt: completion.endedAt });
      if (studioLedger.size > RUN_LIMIT) studioLedger.delete(studioLedger.keys().next().value ?? key);
    }
  }

  function onProcess(envelope: Envelope, at: number): void {
    const { payload } = envelope;
    const startedAt = time(payload.started_at, at);
    if (startedAt === undefined) return;
    const id = text(payload.run_id);
    const evidenceAt = time(envelope.timestamp, at);
    if (payload.outcome === "started" && payload.spawned !== false && id && evidenceAt !== undefined && evidenceAt >= startedAt) {
      remember(busRuns, { ...facts("job", id), state: "working", startedAt, lastEvidenceAt: evidenceAt, phase: "Running" });
      return;
    }
    if (payload.outcome !== "completed" && payload.outcome !== "failed") return;
    const completion = terminal(evidenceAt, payload.outcome === "completed" ? "succeeded" : "failed", startedAt);
    if (completion) complete("job", id ?? envelope.id, completion);
  }

  function onDispatch(envelope: Envelope, at: number): void {
    const { type, payload } = envelope;
    const explicitAttempt = text(payload.run_id);
    const id = explicitAttempt ?? text(payload.task_id);
    if (!id) return;
    const session = text(payload.cc_session_id);
    const row = facts("dispatch", id, session);
    if (Object.hasOwn(DISPATCH_TERMINAL, type)) {
      const mapping = DISPATCH_TERMINAL[type as keyof typeof DISPATCH_TERMINAL];
      const completion = terminal(time(payload[mapping.endedAt], at), mapping.outcome, time(payload.started_at, at));
      if (completion) complete("dispatch", id, completion, session);
    } else if (type === "dispatch.task.started" && explicitAttempt) {
      const startedAt = time(payload.started_at, at);
      if (startedAt === undefined) return;
      remember(busRuns, { ...row, state: "dormant", startedAt, phase: "Starting" });
    } else if (type === "dispatch.task.post" && explicitAttempt) {
      const previous = busRuns.get(row.id);
      const activityAt = time(envelope.timestamp, at);
      if (activityAt !== undefined && (previous?.startedAt ?? 0) <= activityAt) {
        remember(busRuns, { ...row, ...previous, state: "working", phase: "Running", lastEvidenceAt: activityAt, activity: "Published an update" });
      }
    } else if (explicitAttempt && type === "dispatch.task.dispatched" && !busRuns.has(row.id)) {
      const queuedAt = time(envelope.timestamp, at);
      if (queuedAt !== undefined) remember(busRuns, { ...row, state: "dormant", phase: "Queued" });
    }
  }

  function observe(envelope: Envelope, subject: string): void {
    if (isStopped() || subject !== prefix + envelope.type || envelope.sovereignty.classification !== "local" ||
        stackFromEnvelope(envelope) !== stackId) return;
    const at = now();
    if (envelope.type === LEDGER_TYPE) onLedger(envelope.payload, at);
    else if (envelope.type === PROCESS_TYPE) onProcess(envelope, at);
    else if (envelope.type.startsWith("dispatch.task.")) onDispatch(envelope, at);
    if (busRuns.size > RUN_LIMIT) {
      const oldest = busRuns.values().next().value;
      if (oldest) {
        busRuns.delete(oldest.id);
        terminalSessions.delete(oldest.id);
        const deadline = oldest.state === "completed" ? completionDeadline(oldest.endedAt) :
          (oldest.lastEvidenceAt ?? 0) + WORKING_MS;
        busOverflowUntil = Math.max(busOverflowUntil, deadline);
      }
    }
    publish();
  }

  function updateStudio(reading: StudioThinking): void {
    if (reading.kind === "unavailable") {
      studioOnline = false;
      studioOverflow = false;
      studioRuns = new Map([...studioRuns].filter(([, run]) => run.state === "completed"));
      publish();
      return;
    }
    studioOnline = true;
    const at = now();
    const next = new Map<string, LiveWorkRun>();
    studioOverflow = false;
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
      if (next.size > RUN_LIMIT) {
        studioOverflow = true;
        break;
      }
    }
    studioRuns = next;
    publish();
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
    observer = await runtime.observeLocal?.([`${prefix}dispatch.task.*`, prefix + PROCESS_TYPE, prefix + LEDGER_TYPE], observe, connected => {
      if (isStopped()) return;
      if (!connected) {
        busOverflowUntil = 0;
        for (const [id, run] of busRuns) if (run.state !== "completed") busRuns.delete(id);
        studioLedger.clear();
      }
      busOnline = connected;
      publish();
    }) ?? null;
    if (isStopped()) await observer?.stop();
    else if (!observer) publish();
  }

  return {
    start,
    stop: async () => {
      lifetime.abort();
      cancelStudioRefresh?.();
      await observer?.stop();
    },
  };
}
