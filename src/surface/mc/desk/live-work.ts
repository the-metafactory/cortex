import { z } from "zod";
import { parseGitlabRef } from "./graph-repository-schema";
import {
  LIVE_WORK_COVERAGE,
  LIVE_WORK_CRITERION_STATES,
  LIVE_WORK_OUTCOMES,
  LIVE_WORK_SOURCES,
  LIVE_WORK_VERSION,
  LIVE_WORK_WAIT_TARGETS,
  type LiveWorkRun,
  type LiveWorkSnapshot,
  type LiveWorkSource,
  type LiveWorkCoverage,
} from "../../../desk-api/wire/live-work";

type ReleasedLiveWorkSnapshot = LiveWorkSnapshot | null | undefined;
export type LiveWorkAccess = (authorizedPrincipal: string, signal: AbortSignal) =>
  ReleasedLiveWorkSnapshot | Promise<ReleasedLiveWorkSnapshot>;

export const MAX_SNAPSHOT_ITEMS = 2_048;
export const WORKING_MS = 5 * 60 * 1_000;
const COMPLETED_MS = 10 * 60 * 1_000;
export const Id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
const Timestamp = z.number().int().nonnegative();
export const ReleasedText = z.string().trim().min(1).max(512).regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u);
const Basename = ReleasedText.refine(value => value !== "." && value !== ".." && !/[\\/]/.test(value));
const BranchName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/);
export const SessionHref = z.string().regex(/^\/mc\/\?desk=conversation&conversation=[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
export const EvidenceHref = z.union([
  SessionHref,
  z.string().max(2_048).regex(/^https:\/\/github\.com\/[A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+\/(?:pull|issues)\/[1-9]\d*$/),
]);
const Evidence = z.object({ summary: ReleasedText, href: EvidenceHref.optional() });
const Criterion = z.object({
  id: Id, label: ReleasedText, state: z.enum(LIVE_WORK_CRITERION_STATES), evidence: Evidence.optional(),
}).refine(criterion => criterion.state !== "passed" || criterion.evidence !== undefined);

const runFields = {
  id: Id,
  source: z.enum(LIVE_WORK_SOURCES),
  sessionId: Id,
  parentRunId: Id.optional(),
  projectId: Id.optional(),
  project: ReleasedText.optional(),
  worker: ReleasedText.optional(),
  title: ReleasedText.optional(),
  phase: ReleasedText.optional(),
  activity: ReleasedText.optional(),
  startedAt: Timestamp.optional(),
  lastEvidenceAt: Timestamp.optional(),
  criteria: z.array(Criterion).optional(),
  toolLabels: z.array(ReleasedText).optional(),
  fileBasenames: z.array(Basename).optional(),
  branch: BranchName.optional(),
  pullRequest: z.number().int().positive().optional(),
  milestones: z.array(ReleasedText).optional(),
  openSession: SessionHref.optional(),
  waitingOn: z.never().optional(),
  attentionKey: z.never().optional(),
  interacting: z.never().optional(),
  endedAt: z.never().optional(),
  outcome: z.never().optional(),
};

const RANGER_KEY = /^ranger:([^#]+)#[1-9]\d*$/;
const GITHUB_REPO = /^(?:github:github\.com\/)?[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SAFE_REPO_SEGMENT = /^[A-Za-z0-9_.-]+$/;

export function isRangerAttentionKey(value: string): boolean {
  if (value.length > 256 || /\s/.test(value)) return false;
  const repo = RANGER_KEY.exec(value)?.[1];
  if (!repo) return false;
  const gitlab = parseGitlabRef(repo);
  if (!gitlab && !GITHUB_REPO.test(repo)) return false;
  return (gitlab?.path ?? repo.replace(/^github:github\.com\//, ""))
    .split("/").every(segment => SAFE_REPO_SEGMENT.test(segment) && segment !== "." && segment !== "..");
}

const AttentionKey = z.string().max(256);

export const Run = z.discriminatedUnion("state", [
  z.object({ ...runFields, state: z.literal("working"), lastEvidenceAt: Timestamp, interacting: z.boolean().optional() }),
  z.object({ ...runFields, state: z.literal("waiting"), waitingOn: z.enum(LIVE_WORK_WAIT_TARGETS), attentionKey: AttentionKey.optional() }),
  z.object({ ...runFields, state: z.literal("dormant") }),
  z.object({ ...runFields, state: z.literal("completed"), endedAt: Timestamp, outcome: z.enum(LIVE_WORK_OUTCOMES) }),
]).refine(run => run.state !== "waiting" || run.attentionKey === undefined ||
  /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(run.attentionKey) ||
  (run.source === "ranger" && run.waitingOn === "principal" && isRangerAttentionKey(run.attentionKey)));

const Snapshot = z.object({
  version: z.literal(LIVE_WORK_VERSION),
  observedAt: Timestamp,
  sources: z.array(z.object({ source: z.enum(LIVE_WORK_SOURCES), state: z.enum(LIVE_WORK_COVERAGE) })).max(LIVE_WORK_SOURCES.length),
  runs: z.array(Run),
  spotlightRunId: Id.nullable(),
});

export function runItemCount(run: object): number {
  const { criteria, toolLabels, fileBasenames, milestones } = run as Record<string, unknown>;
  let count = 1;
  for (const items of [criteria, toolLabels, fileBasenames, milestones]) {
    if (Array.isArray(items)) count += items.length;
  }
  return count;
}

export function withinRunBudget(runs: readonly unknown[]): boolean {
  let remaining = MAX_SNAPSHOT_ITEMS - LIVE_WORK_SOURCES.length;
  if (runs.length > remaining) return false;
  for (const run of runs) {
    if (typeof run !== "object" || run === null) return false;
    remaining -= runItemCount(run);
    if (remaining < 0) return false;
  }
  return true;
}

export function sourcesWithCoverage(coverage: ReadonlyMap<LiveWorkSource, LiveWorkCoverage>): LiveWorkSnapshot["sources"] {
  return LIVE_WORK_SOURCES.map(source => ({ source, state: coverage.get(source) ?? "unavailable" }));
}

export function validRunFacts(run: LiveWorkRun, observedAt: number): boolean {
  const { startedAt, lastEvidenceAt, criteria } = run;
  if (startedAt !== undefined && startedAt > observedAt) return false;
  if (lastEvidenceAt !== undefined && (lastEvidenceAt > observedAt || (startedAt !== undefined && lastEvidenceAt < startedAt))) return false;
  if (criteria && new Set(criteria.map(criterion => criterion.id)).size !== criteria.length) return false;
  if (run.state !== "completed") return true;
  return run.endedAt <= observedAt &&
    (startedAt === undefined || startedAt <= run.endedAt) &&
    (lastEvidenceAt === undefined || lastEvidenceAt <= run.endedAt);
}

export function completionDeadline(endedAt: number): number {
  return endedAt + COMPLETED_MS;
}

function validRun(run: LiveWorkRun, observedAt: number, sourceState: LiveWorkCoverage | undefined): boolean {
  if (!validRunFacts(run, observedAt)) return false;
  if (run.state === "working") return sourceState === "ready" && observedAt - run.lastEvidenceAt < WORKING_MS;
  if (run.state === "waiting") return sourceState === "ready";
  return run.state !== "completed" || observedAt < completionDeadline(run.endedAt);
}

export function invalidParentIds(runs: ReadonlyMap<string, LiveWorkRun>): ReadonlySet<string> {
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
  return invalidEdges;
}

export async function readLiveWork(principal: string, signal: AbortSignal, access?: LiveWorkAccess): Promise<LiveWorkSnapshot | null> {
  const input = await access?.(principal, signal);
  if (input === undefined || input === null) {
    return { version: LIVE_WORK_VERSION, observedAt: Date.now(), sources: sourcesWithCoverage(new Map()), runs: [], spotlightRunId: null };
  }
  if (!Array.isArray(input.sources) || input.sources.length > LIVE_WORK_SOURCES.length ||
      !Array.isArray(input.runs) || !withinRunBudget(input.runs)) return null;
  const parsed = Snapshot.safeParse(input);
  if (!parsed.success) return null;
  const snapshot = parsed.data;
  const coverage = new Map(snapshot.sources.map(({ source, state }) => [source, state]));
  const runs = new Map(snapshot.runs.map(run => [run.id, run]));
  if (coverage.size !== snapshot.sources.length || runs.size !== snapshot.runs.length) return null;
  if (!snapshot.runs.every(run => validRun(run, snapshot.observedAt, coverage.get(run.source)))) return null;
  if (invalidParentIds(runs).size > 0) return null;
  if (snapshot.spotlightRunId !== null && runs.get(snapshot.spotlightRunId)?.state !== "working") return null;
  return { ...snapshot, sources: sourcesWithCoverage(coverage) };
}
