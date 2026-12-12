import { Database, SQLiteError } from "bun:sqlite";
import { isDeepStrictEqual } from "node:util";
import {
  LIVE_WORK_SOURCES,
  LIVE_WORK_VERSION,
  type LiveWorkRun,
  type LiveWorkSnapshot,
  type LiveWorkSource,
  type LiveWorkSourceReading,
} from "../../../desk-api/wire/live-work";
import {
  MAX_SNAPSHOT_ITEMS,
  Run,
  WORKING_MS,
  completionDeadline,
  invalidParentIds,
  runItemCount,
  sourcesWithCoverage,
  validRunFacts,
  withinRunBudget,
  type LiveWorkAccess,
} from "./live-work";

import { omitRunProgress, readProgressReferences, releaseRunProgress, type LiveWorkProgress, type LiveWorkProgressRelease } from "./live-work-progress";

interface Observation {
  revision: number;
  run: LiveWorkRun;
  progress?: LiveWorkProgress;
}

type SourceUpdate = {
  principal: string;
  source: LiveWorkSource;
  revision: number;
} & (
  | { state: "ready"; observations?: readonly Observation[]; strictReleaseRevisions?: never }
  | { state: "ready"; observations: readonly Observation[]; strictReleaseRevisions: true }
  | { state: "unavailable"; authorizedCompletedRunIds?: readonly string[] }
);

export const MAX_ATTEMPT_HISTORIES = 2 * MAX_SNAPSHOT_ITEMS;
const MAX_ARCHIVED_ATTEMPTS = 100_000;

type Terminal = Pick<Extract<LiveWorkRun, { state: "completed" }>, "endedAt" | "outcome">;

interface AttemptHistory {
  source: LiveWorkSource;
  ownerOutageOrder: number;
  revision: number;
  sessionId: string;
  ownerReportedSession: boolean;
  terminal?: Terminal;
}

interface StoredObservation extends Observation {
  order: number;
  confirmationOnly?: true;
}

interface ReportedObservation extends StoredObservation {
  reporter: LiveWorkSource;
}

interface SourceReading {
  revision: number;
  state: LiveWorkSourceReading["state"];
  observations: ReadonlyMap<string, StoredObservation>;
}

interface Clock {
  now(): number;
  schedule(at: number, callback: () => void): () => void;
}

interface ProjectionOptions {
  principal: string;
  clock?: Clock;
  archiveCapacity?: number;
  onChange?: (principal: string) => void;
  releaseProgress?: LiveWorkProgressRelease;
}

function openAttemptHistory(capacity: number) {
  const db = new Database(":memory:");
  try {
    db.run(`
      PRAGMA temp_store = FILE;
      PRAGMA temp.cache_size = -1024;
      PRAGMA temp.cache_spill = 256;
      CREATE TEMP TABLE attempt_history (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        ownerOutageOrder INTEGER NOT NULL,
        revision INTEGER NOT NULL,
        sessionId TEXT NOT NULL,
        ownerReportedSession INTEGER NOT NULL,
        endedAt INTEGER,
        outcome TEXT
      ) WITHOUT ROWID;
    `);
  } catch (error) {
    db.close();
    if (error instanceof SQLiteError && error.code === "SQLITE_FULL") return undefined;
    throw error;
  }
  const select = db.query<{
    id: string;
    source: LiveWorkSource;
    ownerOutageOrder: number;
    revision: number;
    sessionId: string;
    ownerReportedSession: number;
    endedAt: Terminal["endedAt"] | null;
    outcome: Terminal["outcome"] | null;
  }, [string]>(`
    SELECT id, source, ownerOutageOrder, revision, sessionId, ownerReportedSession, endedAt, outcome
    FROM attempt_history
    WHERE id IN (SELECT value FROM json_each(?))
  `);
  const upsert = db.query(`
    INSERT OR REPLACE INTO attempt_history (id, source, ownerOutageOrder, revision, sessionId, ownerReportedSession, endedAt, outcome)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const countExisting = db.query<{ count: number }, [string]>(`
    SELECT count(*) AS count FROM attempt_history WHERE id IN (SELECT value FROM json_each(?))
  `);
  let rowCount = 0;
  const write = db.transaction((histories: ReadonlyMap<string, AttemptHistory>) => {
    for (const [id, { source, ownerOutageOrder, revision, sessionId, ownerReportedSession, terminal }] of histories) {
      upsert.run(id, source, ownerOutageOrder, revision, sessionId, Number(ownerReportedSession), terminal?.endedAt ?? null, terminal?.outcome ?? null);
    }
  });

  return {
    readMissing(ids: Iterable<string>, cached: ReadonlyMap<string, AttemptHistory>): ReadonlyMap<string, AttemptHistory> | undefined {
      const found = new Map<string, AttemptHistory>();
      if (rowCount === 0) return found;
      const missing = Array.from(ids).filter(id => !cached.has(id));
      if (missing.length === 0) return found;
      try {
        for (const { id, source, ownerOutageOrder, revision, sessionId, ownerReportedSession, endedAt, outcome } of select.all(JSON.stringify(missing))) {
          const terminal = endedAt !== null && outcome !== null ? { endedAt, outcome } : undefined;
          found.set(id, { source, ownerOutageOrder, revision, sessionId, ownerReportedSession: ownerReportedSession === 1, terminal });
        }
      } catch (error) {
        if (error instanceof SQLiteError && error.code === "SQLITE_FULL") return undefined;
        throw error;
      }
      return found;
    },
    write(histories: ReadonlyMap<string, AttemptHistory>): boolean {
      try {
        const existing = rowCount === 0 ? 0 : countExisting.get(JSON.stringify([...histories.keys()]))?.count ?? 0;
        const nextCount = rowCount + histories.size - existing;
        if (nextCount > capacity) return false;
        write(histories);
        rowCount = nextCount;
        return true;
      } catch (error) {
        if (error instanceof SQLiteError && error.code === "SQLITE_FULL") return false;
        throw error;
      }
    },
    close() {
      db.close();
    },
  };
}

const systemClock: Clock = {
  now: Date.now,
  schedule(at, callback) {
    const timer = setTimeout(callback, Math.max(0, at - Date.now()));
    timer.unref();
    return () => { clearTimeout(timer); };
  },
};

function validRevision(revision: number): boolean {
  return Number.isSafeInteger(revision) && revision >= 0;
}

function applyTerminal(run: ReturnType<typeof Run.parse>, terminal: Terminal): LiveWorkRun {
  const {
    state: _state, endedAt: _endedAt, outcome: _outcome, waitingOn: _waitingOn, attentionKey: _attentionKey,
    interacting: _interacting, startedAt, lastEvidenceAt, ...details
  } = run;
  return {
    ...details,
    state: "completed",
    ...terminal,
    ...(startedAt !== undefined && startedAt <= terminal.endedAt && { startedAt }),
    ...(lastEvidenceAt !== undefined && lastEvidenceAt <= terminal.endedAt && { lastEvidenceAt }),
  };
}

function preserveFact(previous: StoredObservation | undefined, next: StoredObservation): StoredObservation {
  if (previous?.run.source !== next.run.source ||
      (next.run.state === "completed" && previous.run.state !== "completed")) return next;
  if (previous.revision >= next.revision || (previous.run.state === "completed" && next.run.state !== "completed")) {
    return previous;
  }
  return next;
}

function readObservations(
  input: readonly Observation[],
  previous: ReadonlyMap<string, StoredObservation>,
  now: number,
  order: number,
  reporter: LiveWorkSource,
  strictReleaseRevisions: boolean,
): ReadonlyMap<string, StoredObservation> | null {
  const observations: readonly (Observation | null | undefined)[] = input;
  if (!Array.isArray(input) || observations.length > MAX_SNAPSHOT_ITEMS) return null;
  if (!withinRunBudget(observations.map(observation => observation?.run)) ||
      !withinRunBudget(observations.map(observation => observation?.progress ?? {}))) return null;
  const accepted = new Map<string, StoredObservation>();
  for (const observation of observations) {
    if (!observation) return null;
    const { revision, run, progress } = observation;
    if (!validRevision(revision)) return null;
    const parsed = Run.safeParse(progress === undefined ? run : omitRunProgress(run));
    if (!parsed.success || !validRunFacts(parsed.data, now) || accepted.has(parsed.data.id)) return null;
    const prior = previous.get(parsed.data.id);
    const references = progress !== undefined && reporter === parsed.data.source ? readProgressReferences(progress) : undefined;
    const next = { revision, run: parsed.data, order, progress: references };
    const fact = strictReleaseRevisions ? next : preserveFact(prior, next);
    accepted.set(fact.run.id, fact);
  }
  return accepted;
}

function exactLinks(observations: readonly Observation[], field: "projectId" | "parentRunId"): string | undefined {
  const values = new Set(observations.map(({ run }) => run[field]).filter(value => value !== undefined));
  if (values.size === 1) return values.values().next().value;
  return undefined;
}

function compareFacts(left: ReportedObservation, right: ReportedObservation): number {
  const originOrder = Number(right.reporter === right.run.source) - Number(left.reporter === left.run.source);
  return right.revision - left.revision || originOrder || left.order - right.order;
}

type Release = (run: LiveWorkRun, progress: LiveWorkProgress) => LiveWorkRun;

function foldAttempt(
  observations: ReportedObservation[], now: number, history: AttemptHistory | undefined, release?: Release,
): LiveWorkRun | undefined {
  if (!history) return undefined;
  observations.sort(compareFacts);
  const current = observations.filter(fact => matchesCanonicalFact(fact, history));
  const latest = current[0];
  let released: LiveWorkRun;
  if (history.terminal) {
    const completed = observations.find(({ run }) => run.state === "completed");
    if (!completed || now >= completionDeadline(history.terminal.endedAt)) return undefined;
    if (!latest) {
      return {
        id: completed.run.id, source: history.source, sessionId: history.sessionId,
        state: "completed", ...history.terminal,
      };
    }
    released = applyTerminal(latest.run, history.terminal);
  } else {
    if (!latest) return undefined;
    released = latest.run;
  }

  if (latest.progress && release) released = release(released, latest.progress);
  const { project: _project, projectId: _projectId, parentRunId: _parentRunId, ...details } = released;
  const parentRunId = exactLinks(current, "parentRunId");
  const projectId = exactLinks(current, "projectId");
  const project = projectId && current.find(({ run }) => run.projectId === projectId && run.project)?.run.project;
  const linked = { ...details, ...(parentRunId && { parentRunId }), ...(projectId && { projectId }), ...(project && { project }) };
  if (linked.state !== "working" || now - linked.lastEvidenceAt < WORKING_MS) return linked;
  const { interacting: _interacting, ...dormant } = linked;
  return { ...dormant, state: "dormant" };
}

function withValidParents(runs: ReadonlyMap<string, LiveWorkRun>): LiveWorkRun[] {
  const invalidEdges = invalidParentIds(runs);
  return Array.from(runs.values(), run => {
    if (!invalidEdges.has(run.id)) return run;
    const { parentRunId: _parentRunId, ...independent } = run;
    return independent;
  });
}

const stateOrder: Readonly<Record<LiveWorkRun["state"], number>> = { working: 0, waiting: 1, dormant: 2, completed: 3 };

function compareRuns(left: LiveWorkRun, right: LiveWorkRun): number {
  const state = stateOrder[left.state] - stateOrder[right.state];
  const interacting = Number(right.state === "working" && right.interacting === true) -
    Number(left.state === "working" && left.interacting === true);
  const activity = (right.lastEvidenceAt ?? -1) - (left.lastEvidenceAt ?? -1);
  return state || interacting || activity || (left.id < right.id ? -1 : Number(left.id > right.id));
}

function project(
  readings: ReadonlyMap<LiveWorkSource, SourceReading>,
  histories: ReadonlyMap<string, AttemptHistory>,
  now: number,
  release?: Release,
) {
  const attempts = new Map<string, ReportedObservation[]>();
  for (const source of LIVE_WORK_SOURCES) {
    for (const fact of readings.get(source)?.observations.values() ?? []) {
      const group = attempts.get(fact.run.id);
      const observation = { ...fact, reporter: source };
      if (group) group.push(observation);
      else attempts.set(fact.run.id, [observation]);
    }
  }
  const availableRuns = new Map<string, LiveWorkRun>();
  for (const [id, observations] of attempts) {
    const run = foldAttempt(observations, now, histories.get(id), release);
    if (!run) continue;
    const owner = readings.get(run.source);
    if (owner?.state === "ready" || (run.state === "completed" && owner?.observations.has(id))) {
      availableRuns.set(id, run);
    }
  }
  const runs = withValidParents(availableRuns).sort(compareRuns);
  const spotlightRunId = runs[0]?.state === "working" ? runs[0].id : null;
  const sources = sourcesWithCoverage(new Map(Array.from(readings, ([source, reading]) => [source, reading.state])));
  return { sources, runs, spotlightRunId };
}

function discardExpiredCompletions(
  readings: Map<LiveWorkSource, SourceReading>,
  historyFor: (id: string) => AttemptHistory | undefined,
  now: number,
): void {
  for (const [source, reading] of readings) {
    const retained = new Map(reading.observations);
    for (const [id, { run }] of retained) {
      if (run.state !== "completed") continue;
      const endedAt = historyFor(id)?.terminal?.endedAt ?? run.endedAt;
      if (now >= completionDeadline(endedAt)) retained.delete(id);
    }
    if (retained.size < reading.observations.size) readings.set(source, { ...reading, observations: retained });
  }
}

function nextTransition(runs: readonly LiveWorkRun[]): number {
  let at = Infinity;
  for (const run of runs) {
    if (run.state === "working") at = Math.min(at, run.lastEvidenceAt + WORKING_MS);
    if (run.state === "completed") at = Math.min(at, completionDeadline(run.endedAt));
  }
  return at;
}

function minimalCompletion(run: Extract<LiveWorkRun, { state: "completed" }>): LiveWorkRun {
  const { id, source, sessionId, endedAt, outcome } = run;
  return { id, source, sessionId, state: "completed", endedAt, outcome };
}

function purgeSource(
  readings: Map<LiveWorkSource, SourceReading>,
  source: LiveWorkSource,
  revision: number,
  completions: ReadonlyMap<string, StoredObservation> = new Map(),
): void {
  readings.set(source, { revision, state: "unavailable", observations: completions });
  for (const [reporter, reading] of readings) {
    if (reporter === source) continue;
    const retained = new Map(Array.from(reading.observations).filter(([, { run }]) => run.source !== source));
    if (retained.size < reading.observations.size) readings.set(reporter, { ...reading, observations: retained });
  }
}

function authorizedCompletions(
  source: LiveWorkSource,
  previous: SourceReading | undefined,
  merged: readonly LiveWorkRun[],
  histories: ReadonlyMap<string, AttemptHistory>,
  authorizedIds: readonly string[] | undefined,
  order: number,
): ReadonlyMap<string, StoredObservation> {
  const authorized = new Set(authorizedIds?.slice(0, MAX_SNAPSHOT_ITEMS));
  const completions = new Map<string, StoredObservation>();
  for (const [id, fact] of previous?.observations ?? []) {
    if (fact.run.source === source && fact.run.state === "completed" && authorized.has(id)) {
      completions.set(id, { ...fact, run: minimalCompletion(fact.run), progress: undefined });
    }
  }
  for (const run of merged) {
    const history = histories.get(run.id);
    if (run.source === source && run.state === "completed" && history && authorized.has(run.id)) {
      completions.set(run.id, { revision: history.revision, order, run: minimalCompletion(run) });
    }
  }
  return completions;
}

function observedAttemptIds(readings: ReadonlyMap<LiveWorkSource, SourceReading>): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const { observations } of readings.values()) {
    for (const id of observations.keys()) ids.add(id);
  }
  return ids;
}

function matchesCanonicalFact(fact: StoredObservation, history: AttemptHistory): boolean {
  return !fact.confirmationOnly && fact.revision === history.revision && fact.run.sessionId === history.sessionId && fact.run.source === history.source;
}

function observesCanonicalFact(
  readings: ReadonlyMap<LiveWorkSource, SourceReading>,
  id: string,
  history: AttemptHistory,
): boolean {
  for (const { observations } of readings.values()) {
    const fact = observations.get(id);
    if (fact && matchesCanonicalFact(fact, history)) return true;
  }
  return false;
}

interface AcceptanceContext {
  reporter: LiveWorkSource;
  history: AttemptHistory | undefined;
  readings: ReadonlyMap<LiveWorkSource, SourceReading>;
  ownerOutageOrder: number;
  now: number;
}

interface AcceptedObservation {
  fact: StoredObservation;
  history: AttemptHistory;
}

function confirmsTerminal(run: LiveWorkRun | undefined, terminal: Terminal): boolean {
  return run?.state === "completed" && run.endedAt === terminal.endedAt && run.outcome === terminal.outcome;
}

function hasIndependentConfirmation(
  run: LiveWorkRun,
  terminal: Terminal,
  reporter: LiveWorkSource,
  readings: ReadonlyMap<LiveWorkSource, SourceReading>,
): boolean {
  for (const [otherReporter, { observations }] of readings) {
    if (otherReporter !== reporter && confirmsTerminal(observations.get(run.id)?.run, terminal)) return true;
  }
  return false;
}

function acceptObservation(fact: StoredObservation, context: AcceptanceContext): AcceptedObservation | undefined {
  const { reporter, history, readings, ownerOutageOrder, now } = context;
  const { revision, run } = fact;
  const ownerReportedSession = reporter === run.source;
  if (!ownerReportedSession && readings.get(run.source)?.state === "unavailable") return undefined;
  if (history) {
    if (run.source !== history.source) return undefined;
    if (history.terminal && now >= completionDeadline(history.terminal.endedAt)) return undefined;
    if (run.state === "completed" && readings.get(reporter)?.observations.get(run.id) === fact) return { fact, history };
    if (history.ownerOutageOrder !== ownerOutageOrder && (!ownerReportedSession || revision <= history.revision)) {
      return undefined;
    }
    if (run.state === "completed") {
      if (history.terminal) {
        if (!confirmsTerminal(run, history.terminal)) return undefined;
        if (revision <= history.revision) {
          if (!hasIndependentConfirmation(run, history.terminal, reporter, readings)) return undefined;
          return { fact: { ...fact, run: minimalCompletion(run), progress: undefined, confirmationOnly: true }, history };
        }
      }
    } else if (revision < history.revision ||
        (revision === history.revision && !observesCanonicalFact(readings, run.id, history))) {
      return undefined;
    }
  }

  const terminal = history?.terminal ?? (run.state === "completed"
    ? { endedAt: run.endedAt, outcome: run.outcome }
    : undefined);
  if (!history || revision > history.revision ||
      (revision === history.revision && ownerReportedSession && !history.ownerReportedSession)) {
    return { fact, history: { source: run.source, ownerOutageOrder, revision, sessionId: run.sessionId, ownerReportedSession, terminal } };
  }
  return { fact, history: { ...history, terminal } };
}

function strictReleaseConflict(
  fact: StoredObservation,
  prior: StoredObservation | undefined,
  context: AcceptanceContext,
): boolean {
  const { history, reporter, ownerOutageOrder } = context;
  if (fact.run.source !== reporter) return true;
  if (!history) return false;
  if (fact.run.source !== history.source || fact.revision < history.revision) return true;
  if (history.terminal && !confirmsTerminal(fact.run, history.terminal)) return true;
  if (fact.revision > history.revision) return false;
  return history.ownerOutageOrder !== ownerOutageOrder ||
    prior?.revision !== fact.revision || !isDeepStrictEqual(prior.run, fact.run) ||
    !isDeepStrictEqual(prior.progress, fact.progress);
}

function resolveObservation(
  fact: StoredObservation,
  prior: StoredObservation | undefined,
  context: AcceptanceContext,
): AcceptedObservation | undefined {
  const accepted = acceptObservation(fact, context);
  if (accepted || prior === fact || prior?.run.state !== "completed" || prior.run.source !== fact.run.source) return accepted;
  return acceptObservation(prior, context);
}

function observationItemCount({ run, progress }: StoredObservation): number {
  return runItemCount(run) + (progress?.criteria?.length ?? 0);
}

function withinReadingBudget(readings: ReadonlyMap<LiveWorkSource, SourceReading>): boolean {
  const largestByAttempt = new Map<string, number>();
  for (const { observations } of readings.values()) {
    for (const [id, fact] of observations) {
      const count = observationItemCount(fact);
      largestByAttempt.set(id, Math.max(count, largestByAttempt.get(id) ?? 0));
    }
  }
  let remaining = MAX_SNAPSHOT_ITEMS - LIVE_WORK_SOURCES.length;
  for (const count of largestByAttempt.values()) {
    remaining -= count;
    if (remaining < 0) return false;
  }
  return true;
}

function pruneHistories(
  histories: Map<string, AttemptHistory>,
  retained: ReadonlySet<string>,
  archive: NonNullable<ReturnType<typeof openAttemptHistory>>,
): boolean {
  if (histories.size <= MAX_ATTEMPT_HISTORIES) return true;
  const evicted = new Map<string, AttemptHistory>();
  for (const [id, history] of histories) {
    if (histories.size <= MAX_ATTEMPT_HISTORIES) break;
    if (retained.has(id)) continue;
    evicted.set(id, history);
    histories.delete(id);
  }
  return archive.write(evicted);
}

export function createLiveWorkProjection({
  principal, clock = systemClock, onChange, releaseProgress, archiveCapacity = MAX_ARCHIVED_ATTEMPTS,
}: ProjectionOptions) {
  if (!validRevision(archiveCapacity) || archiveCapacity > MAX_ARCHIVED_ATTEMPTS) {
    throw new RangeError("Invalid Live work archive capacity");
  }
  let readings = new Map<LiveWorkSource, SourceReading>();
  const ownerOutages = new Map<LiveWorkSource, number>();
  let histories = new Map<string, AttemptHistory>();
  const archive = openAttemptHistory(archiveCapacity);
  let current = project(readings, histories, clock.now());
  let timer: { at: number; cancel: () => void } | undefined;
  let disposed = false;
  let archiveUnavailable = false;
  let updateOrder = 0;

  function authorizedProjection(now: number) {
    if (!releaseProgress) return project(readings, histories, now);
    const policyStatus = { failed: false };
    const snapshot = project(readings, histories, now, (run, progress) => {
      if (policyStatus.failed) return run;
      try {
        return releaseRunProgress(run, progress, principal, releaseProgress);
      } catch (error) {
        policyStatus.failed = true;
        const reason = error instanceof Error ? "release policy failed" : "release policy threw without an Error";
        process.stderr.write(`[desk-live-work-progress] ${reason}\n`);
        return run;
      }
    });
    return policyStatus.failed ? project(readings, histories, now) : snapshot;
  }

  function refresh(now: number): void {
    discardExpiredCompletions(readings, id => histories.get(id), now);
    const next = authorizedProjection(now);
    const changed = !isDeepStrictEqual(next, current);
    current = next;
    const at = nextTransition(current.runs);
    if (timer?.at !== at) {
      timer?.cancel();
      timer = undefined;
      if (Number.isFinite(at)) {
        const cancel = clock.schedule(at, () => {
          if (disposed || timer?.at !== at) return;
          timer = undefined;
          refresh(clock.now());
        });
        timer = { at, cancel };
      }
    }
    if (changed) onChange?.(principal);
  }

  function failArchive(now: number): void {
    archiveUnavailable = true;
    readings.clear();
    ownerOutages.clear();
    histories.clear();
    archive?.close();
    refresh(now);
  }

  function update(input: SourceUpdate): void {
    if (disposed || !archive || archiveUnavailable || input.principal !== principal || !LIVE_WORK_SOURCES.includes(input.source) || !validRevision(input.revision)) return;
    const { source, revision } = input;
    const previous = readings.get(source);
    if (previous && revision <= previous.revision) return;
    const now = clock.now();
    if (input.state === "ready" && input.observations === undefined && previous) {
      readings.set(source, { ...previous, revision, state: "ready" });
      if (releaseProgress || previous.state !== "ready" || (timer && now >= timer.at)) refresh(now);
      return;
    }
    const order = ++updateOrder;
    if (input.state === "unavailable") {
      const completions = authorizedCompletions(source, previous, current.runs, histories, input.authorizedCompletedRunIds, order);
      ownerOutages.set(source, order);
      purgeSource(readings, source, revision, completions);
      refresh(now);
      return;
    }
    const prior = previous?.observations ?? new Map<string, StoredObservation>();
    const strict = input.strictReleaseRevisions === true;
    const observations = input.observations === undefined ? prior : readObservations(input.observations, prior, now, order, source, strict);
    const archived = observations && archive.readMissing(observations.keys(), histories);
    if (archived === undefined) {
      failArchive(now);
      return;
    }
    const incomingHistories = new Map<string, AttemptHistory>();
    const authorized = new Map<string, StoredObservation>();
    let conflict = false;
    for (const [id, fact] of observations ?? []) {
      const history = histories.get(id) ?? archived?.get(id);
      const ownerOutageOrder = ownerOutages.get(fact.run.source) ?? 0;
      const context = { reporter: source, history, readings, ownerOutageOrder, now };
      const previousFact = prior.get(id);
      if (strict && history?.terminal && history.source === source && fact.run.source === source &&
          (fact.revision > history.revision || (fact.revision === history.revision && history.ownerOutageOrder === ownerOutageOrder)) &&
          now >= completionDeadline(history.terminal.endedAt) && confirmsTerminal(fact.run, history.terminal)) {
        if (fact.revision > history.revision) {
          incomingHistories.set(id, {
            ...history, revision: fact.revision, ownerOutageOrder,
            sessionId: fact.run.sessionId, ownerReportedSession: true,
          });
        }
        continue;
      }
      if (strict && strictReleaseConflict(fact, previousFact, context)) {
        conflict = true;
        break;
      }
      const candidate = strict && previousFact?.revision === fact.revision ? previousFact : fact;
      const accepted = strict
        ? acceptObservation(candidate, context)
        : resolveObservation(candidate, previousFact, context);
      if (!accepted) {
        if (!strict) continue;
        conflict = true;
        break;
      }
      authorized.set(id, accepted.fact);
      incomingHistories.set(id, accepted.history);
    }
    const reading = { revision, state: "ready", observations: authorized } as const;
    const nextReadings = new Map(readings).set(source, reading);
    discardExpiredCompletions(nextReadings, id => incomingHistories.get(id) ?? histories.get(id), now);
    if (observations && !conflict && withinReadingBudget(nextReadings)) {
      const nextHistories = new Map(histories);
      for (const [id, history] of incomingHistories) {
        nextHistories.delete(id);
        nextHistories.set(id, history);
      }
      if (!pruneHistories(nextHistories, observedAttemptIds(nextReadings), archive)) {
        failArchive(now);
        return;
      }
      readings = nextReadings;
      histories = nextHistories;
    } else {
      ownerOutages.set(source, order);
      purgeSource(readings, source, revision);
    }
    refresh(now);
  }

  const access: LiveWorkAccess = (authorizedPrincipal, signal): LiveWorkSnapshot | null => {
    if (disposed || authorizedPrincipal !== principal || signal.aborted) return null;
    const observedAt = clock.now();
    if (releaseProgress || (timer && observedAt >= timer.at)) refresh(observedAt);
    return { version: LIVE_WORK_VERSION, observedAt, ...structuredClone(current) };
  };

  return {
    access,
    update,
    invalidateProgress() {
      if (!disposed && releaseProgress) refresh(clock.now());
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      timer?.cancel();
      timer = undefined;
      readings.clear();
      ownerOutages.clear();
      histories.clear();
      if (!archiveUnavailable) archive?.close();
      current = project(readings, histories, clock.now());
    },
  };
}
