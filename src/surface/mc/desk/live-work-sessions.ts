import type { Database } from "bun:sqlite";
import type { LiveWorkRun } from "../../../desk-api/wire/live-work";
import { createLiveWorkIdentity } from "./live-work-identity";
import { MAX_SNAPSHOT_ITEMS } from "./live-work";
import type { LiveWorkProgress } from "./live-work-progress";
import type { createLiveWorkProjection } from "./live-work-projection";

const SESSION_SOURCES = ["codex", "claude", "soma"] as const;
type SessionSource = typeof SESSION_SOURCES[number];
type Projection = ReturnType<typeof createLiveWorkProjection>;
interface SessionReference {
  source: SessionSource;
  runId: string;
}
type ReleasedStateFields<T extends LiveWorkRun> = T extends LiveWorkRun
  ? Pick<T, Extract<keyof T, "state" | "lastEvidenceAt" | "interacting" | "waitingOn" | "attentionKey" | "endedAt" | "outcome">>
  : never;

type Observation = {
  revision: number;
  runId: string;
  sessionId: string;
  parent?: SessionReference;
  projectId?: string;
  projectSource?: SessionSource;
  project?: string;
  worker?: string;
  title?: string;
  phase?: string;
  activity?: string;
  progress?: LiveWorkProgress;
  startedAt?: number;
} & ReleasedStateFields<LiveWorkRun>;

type Reading =
  | { state: "ready"; observations: readonly Observation[] }
  | { state: "unavailable"; authorizedCompletedRunIds?: readonly string[] };

export interface LiveWorkSessionProvider {
  principal: string;
  source: SessionSource;
  subscribe(publish: (reading: Reading) => void): () => void;
}

type Identify = ReturnType<typeof createLiveWorkIdentity>;

function nativeId(value: unknown): value is string {
  return typeof value === "string" && value.length <= 512 && value.trim().length > 0;
}

function validReference(value: unknown): value is SessionReference {
  if (typeof value !== "object" || value === null || !("source" in value) || !("runId" in value)) return false;
  return SESSION_SOURCES.some(source => source === value.source) && nativeId(value.runId);
}

function releaseRun(source: SessionSource, observed: Observation, identify: Identify): LiveWorkRun | undefined {
  const { runId, sessionId, projectId, projectSource = source, project, worker, title, phase, activity, startedAt, lastEvidenceAt } = observed;
  const { parent } = observed;
  if (!nativeId(runId) || !nativeId(sessionId)) return;
  if (parent !== undefined && !validReference(parent)) return;
  if (projectId !== undefined && (!SESSION_SOURCES.includes(projectSource) || !nativeId(projectId))) return;

  const released = {
    id: identify(source, "run", runId),
    source,
    sessionId: identify(source, "session", sessionId),
    ...(parent && { parentRunId: identify(parent.source, "run", parent.runId) }),
    ...(projectId && { projectId: identify(projectSource, "project", projectId), project }),
    worker,
    title,
    phase,
    activity,
    startedAt,
    lastEvidenceAt,
  };
  switch (observed.state) {
    case "working": return { ...released, state: observed.state, lastEvidenceAt: observed.lastEvidenceAt, interacting: observed.interacting };
    case "waiting": return { ...released, state: observed.state, waitingOn: observed.waitingOn, attentionKey: observed.attentionKey };
    case "completed": return { ...released, state: observed.state, endedAt: observed.endedAt, outcome: observed.outcome };
    case "dormant": return { ...released, state: observed.state };
  }
}

function releasedCompletionIds(input: unknown): string[] | undefined {
  if (!Array.isArray(input) || input.length > MAX_SNAPSHOT_ITEMS) return;
  const ids: unknown[] = Array.from(input);
  if (ids.every(nativeId) && new Set(ids).size === ids.length) return ids;
}

function bindProvider(
  provider: LiveWorkSessionProvider,
  principal: string,
  projection: Projection,
  identify: Identify,
): () => void {
  const { source } = provider;
  let revision = 0;
  let stopped = false;
  const unavailable = (authorizedCompletedRunIds?: readonly string[]) => {
    projection.update({ principal, source, state: "unavailable", revision, authorizedCompletedRunIds });
  };
  let dispose: (() => void) | undefined;
  try {
    dispose = provider.subscribe((reading: Reading | null | undefined) => {
      if (stopped) return;
      revision++;
      if (reading?.state === "unavailable") {
        const ids = "observations" in reading ? undefined : releasedCompletionIds(reading.authorizedCompletedRunIds);
        unavailable(ids?.map(id => identify(source, "run", id)));
        return;
      }
      if (reading?.state !== "ready") {
        unavailable();
        return;
      }
      const input: readonly (Observation | null | undefined)[] = reading.observations;
      if (!Array.isArray(reading.observations) || input.length > MAX_SNAPSHOT_ITEMS) {
        unavailable();
        return;
      }
      const observations: { revision: number; run: LiveWorkRun; progress?: LiveWorkProgress }[] = [];
      for (const observed of input) {
        const run = observed && releaseRun(source, observed, identify);
        if (!observed || !run) {
          unavailable();
          return;
        }
        observations.push({ revision: observed.revision, run, progress: observed.progress });
      }
      projection.update({ principal, source, state: "ready", revision, observations, strictReleaseRevisions: true });
    });
  } catch (error) {
    logProviderFailure(source, error);
    stopped = true;
    revision++;
    unavailable();
  }
  return () => {
    stopped = true;
    dispose?.();
  };
}

function logProviderFailure(source: SessionSource, error: unknown): void {
  const reason = error instanceof Error ? "provider failed" : "provider threw without an Error";
  process.stderr.write(`[desk-live-work-sessions] ${source}: ${reason}\n`);
}

export function startLiveWorkSessionProviders(
  db: Database,
  providers: readonly LiveWorkSessionProvider[],
  lookup: (principal: string) => Projection | undefined,
): () => void {
  const bindings = new Map<string, Map<SessionSource, LiveWorkSessionProvider | null>>();
  for (const provider of providers) {
    const principal = provider.principal.trim().toLowerCase();
    if (!SESSION_SOURCES.includes(provider.source) || !lookup(principal)) continue;
    const sources = bindings.get(principal) ?? new Map<SessionSource, LiveWorkSessionProvider | null>();
    sources.set(provider.source, sources.has(provider.source) ? null : provider);
    bindings.set(principal, sources);
  }
  const stops: (() => void)[] = [];
  for (const [principal, sources] of bindings) {
    const projection = lookup(principal);
    if (!projection) continue;
    if (!Array.from(sources.values()).some(provider => provider !== null)) continue;
    let identify: Identify;
    try {
      identify = createLiveWorkIdentity(db, principal);
    } catch (error) {
      const reason = error instanceof Error ? "identity key unavailable" : "identity setup rejected without an Error";
      process.stderr.write(`[desk-live-work-sessions] ${reason}\n`);
      continue;
    }
    for (const [source, provider] of sources) {
      if (!provider) continue;
      const dispose = bindProvider(provider, principal, projection, identify);
      stops.push(() => {
        try {
          dispose();
        } catch (error) {
          logProviderFailure(source, error);
        }
      });
    }
  }
  return () => {
    for (const stop of stops.splice(0).reverse()) stop();
  };
}
