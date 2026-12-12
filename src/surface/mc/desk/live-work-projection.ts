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
  sourcesWithCoverage,
  validRunFacts,
  withinRunBudget,
  type LiveWorkAccess,
} from "./live-work";

interface Observation {
  revision: number;
  run: LiveWorkRun;
}

type SourceUpdate = {
  principal: string;
  source: LiveWorkSource;
  revision: number;
} & (
  | { state: "ready"; observations?: readonly Observation[] }
  | { state: "unavailable"; authorizedCompletedRunIds?: readonly string[] }
);

type Terminal = Pick<Extract<LiveWorkRun, { state: "completed" }>, "endedAt" | "outcome">;

interface AttemptHistory {
  revision: number;
  terminal?: Terminal;
}

interface StoredObservation extends Observation {
  order: number;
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
  onChange?: (principal: string) => void;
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
  if (!previous || (next.run.state === "completed" && previous.run.state !== "completed")) return next;
  if (previous.revision >= next.revision) return previous;
  if (previous.run.state !== "completed") return next;
  const { endedAt, outcome } = previous.run;
  return { ...next, run: applyTerminal(next.run, { endedAt, outcome }) };
}

function readObservations(
  input: readonly Observation[],
  previous: ReadonlyMap<string, StoredObservation>,
  now: number,
  order: number,
): ReadonlyMap<string, StoredObservation> | null {
  const observations: readonly (Observation | null | undefined)[] = input;
  if (!Array.isArray(input) || observations.length > MAX_SNAPSHOT_ITEMS) return null;
  if (!withinRunBudget(observations.map(observation => observation?.run))) return null;
  const accepted = new Map<string, StoredObservation>();
  for (const observation of observations) {
    if (!observation) return null;
    const { revision, run } = observation;
    const parsed = Run.safeParse(run);
    if (!validRevision(revision) || !parsed.success || !validRunFacts(parsed.data, now) || accepted.has(parsed.data.id)) return null;
    const prior = previous.get(parsed.data.id);
    if (prior && prior.run.source !== parsed.data.source) return null;
    const fact = preserveFact(prior, { revision, run: parsed.data, order });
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
  const terminalOrder = Number(right.run.state === "completed") - Number(left.run.state === "completed");
  const originOrder = Number(right.reporter === right.run.source) - Number(left.reporter === left.run.source);
  return terminalOrder || right.revision - left.revision || originOrder || left.order - right.order;
}

function foldAttempt(observations: ReportedObservation[], now: number, history: AttemptHistory | undefined): LiveWorkRun | undefined {
  observations.sort(compareFacts);
  const first = observations[0];
  if (!first || observations.some(({ run }) => run.source !== first.run.source)) return undefined;

  let released = first.run;
  if (released.state === "completed") {
    const terminal = history?.terminal ?? { endedAt: released.endedAt, outcome: released.outcome };
    if (now >= completionDeadline(terminal.endedAt)) return undefined;
    released = applyTerminal(released, terminal);
  } else if (history?.terminal || (history && first.revision < history.revision)) {
    return undefined;
  }

  const { project: _project, projectId: _projectId, parentRunId: _parentRunId, ...details } = released;
  const latestRevision = Math.max(...observations.map(observation => observation.revision));
  const current = observations.filter(observation => observation.revision === latestRevision);
  const parentRunId = exactLinks(current, "parentRunId");
  const projectId = exactLinks(current, "projectId");
  const project = projectId && current.find(({ run }) => run.projectId === projectId && run.project)?.run.project;
  const linked = { ...details, ...(parentRunId && { parentRunId }), ...(projectId && { projectId }), ...(project && { project }) };
  if (linked.state !== "working" || now - linked.lastEvidenceAt < WORKING_MS) return linked;
  const { interacting: _interacting, ...dormant } = linked;
  return { ...dormant, state: "dormant" };
}

function withValidParents(runs: Map<string, LiveWorkRun>): LiveWorkRun[] {
  const checked = new Set<string>();
  const invalidEdges = new Set<string>();
  for (const id of runs.keys()) {
    const chain = new Map<string, number>();
    let current: string | undefined = id;
    while (current !== undefined && !checked.has(current)) {
      const run = runs.get(current);
      if (!run) break;
      const cycleStart = chain.get(current);
      if (cycleStart !== undefined) {
        for (const [member, index] of chain) if (index >= cycleStart) invalidEdges.add(member);
        break;
      }
      chain.set(current, chain.size);
      if (run.parentRunId && !runs.has(run.parentRunId)) invalidEdges.add(current);
      current = run.parentRunId;
    }
    for (const member of chain.keys()) checked.add(member);
  }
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
    const run = foldAttempt(observations, now, histories.get(id));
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
  histories: ReadonlyMap<string, AttemptHistory>,
  now: number,
): void {
  for (const [source, reading] of readings) {
    const retained = new Map(reading.observations);
    for (const [id, { run }] of retained) {
      if (run.state !== "completed") continue;
      const endedAt = histories.get(id)?.terminal?.endedAt ?? run.endedAt;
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
    if (fact.run.state === "completed" && authorized.has(id)) {
      completions.set(id, { ...fact, run: minimalCompletion(fact.run) });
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

function recordHistory(
  histories: Map<string, AttemptHistory>,
  completedAttemptIds: Set<string>,
  readings: ReadonlyMap<LiveWorkSource, SourceReading>,
  observations: ReadonlyMap<string, Observation>,
): void {
  for (const [id, fact] of observations) {
    const previous = histories.get(id);
    histories.delete(id);
    const terminal = previous?.terminal ?? (fact.run.state === "completed"
      ? { endedAt: fact.run.endedAt, outcome: fact.run.outcome }
      : undefined);
    if (terminal) completedAttemptIds.add(id);
    histories.set(id, { revision: Math.max(previous?.revision ?? -1, fact.revision), terminal });
  }
  const retained = observedAttemptIds(readings);
  for (const id of histories.keys()) {
    if (histories.size <= 2 * MAX_SNAPSHOT_ITEMS) break;
    if (!retained.has(id)) histories.delete(id);
  }
}

export function createLiveWorkProjection({ principal, clock = systemClock, onChange }: ProjectionOptions) {
  const readings = new Map<LiveWorkSource, SourceReading>();
  const histories = new Map<string, AttemptHistory>();
  const completedAttemptIds = new Set<string>();
  let current = project(readings, histories, clock.now());
  let timer: { at: number; cancel: () => void } | undefined;
  let disposed = false;
  let updateOrder = 0;

  function refresh(now: number): void {
    discardExpiredCompletions(readings, histories, now);
    const next = project(readings, histories, now);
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

  function update(input: SourceUpdate): void {
    if (disposed || input.principal !== principal || !LIVE_WORK_SOURCES.includes(input.source) || !validRevision(input.revision)) return;
    const { source, revision } = input;
    const previous = readings.get(source);
    if (previous && revision <= previous.revision) return;
    const now = clock.now();
    if (input.state === "ready" && input.observations === undefined && previous?.state === "ready") {
      readings.set(source, { ...previous, revision });
      if (timer && now >= timer.at) refresh(now);
      return;
    }
    const order = ++updateOrder;
    if (input.state === "unavailable") {
      const completions = authorizedCompletions(source, previous, current.runs, histories, input.authorizedCompletedRunIds, order);
      purgeSource(readings, source, revision, completions);
      refresh(now);
      return;
    }
    const prior = previous?.observations ?? new Map<string, StoredObservation>();
    const observations = input.observations === undefined ? prior : readObservations(input.observations, prior, now, order);
    const present = observedAttemptIds(readings);
    const authorized = observations && new Map(Array.from(observations).filter(([id, fact]) => {
      const history = histories.get(id);
      if (!history && completedAttemptIds.has(id)) return false;
      const firstCompletion = fact.run.state === "completed" && !history?.terminal;
      if (history && !firstCompletion && fact.revision <= history.revision && !present.has(id)) return false;
      if (history && fact.revision < history.revision && fact.run.state !== "completed") return false;
      return fact.run.source === source || readings.get(fact.run.source)?.state !== "unavailable";
    }));
    const otherRuns = Array.from(readings).filter(([reporter]) => reporter !== source)
      .flatMap(([, reading]) => Array.from(reading.observations.values(), ({ run }) => run));
    if (authorized && withinRunBudget([...otherRuns, ...Array.from(authorized.values(), ({ run }) => run)])) {
      readings.set(source, { revision, state: "ready", observations: authorized });
      recordHistory(histories, completedAttemptIds, readings, authorized);
    } else {
      purgeSource(readings, source, revision);
    }
    refresh(now);
  }

  const access: LiveWorkAccess = (authorizedPrincipal, signal): LiveWorkSnapshot | null => {
    if (disposed || authorizedPrincipal !== principal || signal.aborted) return null;
    const observedAt = clock.now();
    if (timer && observedAt >= timer.at) refresh(observedAt);
    return { version: LIVE_WORK_VERSION, observedAt, ...structuredClone(current) };
  };

  return {
    access,
    update,
    dispose() {
      disposed = true;
      timer?.cancel();
      timer = undefined;
      readings.clear();
      histories.clear();
      completedAttemptIds.clear();
      current = project(readings, histories, clock.now());
    },
  };
}
