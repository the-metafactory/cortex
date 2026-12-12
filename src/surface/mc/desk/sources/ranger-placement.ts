import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { LiveWorkRun } from "../../../../desk-api/wire/live-work";
import {
  PLACEMENT_CLEANUP, PLACEMENT_MODES, PLACEMENT_REASONS, PLACEMENT_RECEIPTS,
  PLACEMENT_SLOTS, PLACEMENT_STATES, PLACEMENT_VERSION,
  type PlacementBudget, type PlacementObservation, type PlacementSnapshot, type PlacementTarget,
} from "../../../../desk-api/wire/placement";
import { Id, WORKING_MS, isRangerAttentionKey } from "../live-work";
import type { createLiveWorkIdentity } from "../live-work-identity";

type Identity = ReturnType<typeof createLiveWorkIdentity>;
interface Input {
  generatedAt: number;
  placement: unknown;
  runs?: readonly LiveWorkRun[];
}

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const time = z.int().nonnegative();
const alias = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 _-]{0,47}$/).optional();
const sample = { alias, observedAt: time.optional(), validUntil: time.optional() };
const target = z.discriminatedUnion("decision", [
  z.strictObject({ ...sample, decision: z.literal("selected") }),
  z.strictObject({ ...sample, decision: z.literal("refused"), reason: z.enum(PLACEMENT_REASONS) }),
]);
const dates = { readAt: time, validUntil: time, resetsAt: time };
const budget = z.discriminatedUnion("freshness", [
  z.strictObject({ ...dates, freshness: z.literal("fresh"), spentUsd: z.number().nonnegative(), limitUsd: z.number().positive() }),
  z.strictObject({ ...dates, freshness: z.literal("expired") }),
]);
const observation = z.strictObject({
  requestId: digest, attemptId: Id.optional(), sessionId: Id.optional(), generation: z.int().positive().optional(),
  state: z.enum(PLACEMENT_STATES), mode: z.enum(PLACEMENT_MODES), targets: z.array(target).min(1).max(128),
  receipt: z.enum(PLACEMENT_RECEIPTS), revision: digest.optional(), adopted: z.literal(true).optional(), verified: z.literal(true).optional(),
  slot: z.enum(PLACEMENT_SLOTS).optional(), cleanup: z.enum(PLACEMENT_CLEANUP).optional(), budget: budget.optional(),
});
const reading = z.strictObject({
  version: z.literal(PLACEMENT_VERSION), generatedAt: z.string(), observations: z.array(observation).max(128),
});
type Observation = z.infer<typeof observation>;
interface Bound {
  row: Observation;
  requestId: string;
  runId?: string;
  sessionId?: string;
  attentionKey?: string;
}

function consistent(row: Observation): boolean {
  const selected = row.targets.filter(item => item.decision === "selected").length;
  if (row.mode !== "auto" && row.targets.length !== 1) return false;
  if (!row.attemptId) {
    if (selected || row.state !== "refused" || row.generation || row.sessionId || row.slot || row.cleanup) return false;
  } else if (!row.sessionId || !row.generation || selected !== 1) return false;
  if (row.state === "verified") return !!row.verified && !!row.revision && !!row.adopted && row.receipt === "validated";
  if (row.verified) return false;
  if (row.state === "awaiting-verification") return row.receipt === "validated" && (!row.adopted || !!row.revision);
  if (row.revision || row.adopted) return false;
  if (row.state === "failed") return row.receipt === "validated";
  if (row.state === "cancelled") return true;
  return row.receipt === "unknown" || (row.state === "unknown" && row.receipt === "invalid");
}

function bind(rows: Observation[], identify: Identity, runs: readonly LiveWorkRun[]): Bound[] | undefined {
  const current = new Map<string, LiveWorkRun>();
  const owners = new Map<string, string>();
  for (const run of runs) {
    if (run.source !== "ranger") continue;
    if (current.has(run.id) || owners.has(run.sessionId)) return;
    current.set(run.id, run);
    owners.set(run.sessionId, run.id);
  }
  const requests = new Set<string>();
  const attempts = new Set<string>();
  const sessions = new Set<string>();
  const keys = new Set<string>();
  const result: Bound[] = [];
  for (const row of rows) {
    if (!consistent(row) || requests.has(row.requestId)) return;
    requests.add(row.requestId);
    const requestId = identify("ranger", "project", "placement:" + row.requestId);
    if (!row.attemptId || !row.sessionId) {
      result.push({ row, requestId });
      continue;
    }
    const runId = identify("ranger", "run", row.attemptId);
    const sessionId = identify("ranger", "session", row.sessionId);
    const run = current.get(runId);
    if (owners.has(sessionId) && owners.get(sessionId) !== runId) return;
    if (attempts.has(runId) || sessions.has(sessionId) || (run && run.sessionId !== sessionId)) return;
    attempts.add(runId);
    sessions.add(sessionId);
    const attentionKey = run?.state === "waiting" && run.waitingOn === "principal" ? run.attentionKey : undefined;
    if (attentionKey) {
      if (!isRangerAttentionKey(attentionKey) || keys.has(attentionKey)) return;
      keys.add(attentionKey);
    }
    result.push({ row, requestId, runId, sessionId, attentionKey });
  }
  return result;
}

function releaseTarget({ observedAt, validUntil, ...item }: z.infer<typeof target>, now: number, at: number): PlacementTarget {
  if (observedAt === undefined || validUntil === undefined || observedAt > at || now >= validUntil) return item;
  return { ...item, ageMs: now - observedAt, validUntil };
}

function releaseBudget(input: z.infer<typeof budget>, now: number, at: number): PlacementBudget | undefined {
  const { readAt, validUntil, resetsAt } = input;
  if (readAt > at || validUntil <= readAt || validUntil > resetsAt) return;
  const common = { ageMs: now - readAt, validUntil, resetsAt };
  if (input.freshness === "expired" || now >= validUntil) return { ...common, freshness: "expired" };
  return { ...common, freshness: "fresh", spentUsd: input.spentUsd, limitUsd: input.limitUsd };
}

function release({ row, requestId, runId, sessionId, attentionKey }: Bound, now: number, at: number): PlacementObservation {
  const { mode, state, receipt, adopted, verified, slot, cleanup } = row;
  const released = row.budget && releaseBudget(row.budget, now, at);
  return {
    requestId, mode, state, receipt, targets: row.targets.map(item => releaseTarget(item, now, at)),
    ...(runId && sessionId && { runId, sessionId }), ...(attentionKey && { attentionKey }),
    ...(adopted && { adopted }), ...(verified && { verified }), ...(slot && { slot }), ...(cleanup && { cleanup }),
    ...(released && { budget: released }),
  };
}

function rank(item: Bound): number {
  if (item.attentionKey) return 0;
  switch (item.row.state) {
    case "disconnected": return 1;
    case "refused": case "failed": return 2;
    case "awaiting-verification": return 3;
    case "assigned": return 4;
    case "unknown": return 5;
    case "cancelled": return 6;
    case "verified": return 7;
  }
}

export function unavailablePlacement(observedAt = Date.now()): PlacementSnapshot {
  return { version: PLACEMENT_VERSION, observedAt, coverage: "unavailable", observations: [] };
}

interface Binding {
  requestId: string;
  runId?: string;
  sessionId?: string;
  generation?: number;
  revision?: string;
  mode: Observation["mode"];
  selected?: string;
  handedOver: boolean;
  terminal?: "cancelled" | "failed" | "refused";
}

function nextBinding(item: Bound, prior?: Binding): Binding | undefined {
  const { row, requestId, runId, sessionId } = item;
  const { generation, revision, mode, state } = row;
  const selected = row.targets.find(target => target.decision === "selected")?.alias;
  if (prior && (prior.runId !== runId || prior.generation !== generation || prior.mode !== mode ||
      prior.selected !== selected || (prior.revision && revision && prior.revision !== revision))) return;
  const handedOver = !!prior && (prior.handedOver || prior.sessionId !== sessionId);
  if (handedOver && (state !== "unknown" && state !== "cancelled" && state !== "refused" || row.receipt !== "unknown")) return;
  if (prior?.terminal && state !== prior.terminal && state !== "cancelled") return;
  const terminal = state === "cancelled" || state === "failed" || state === "refused" ? state : undefined;
  return { requestId, runId, sessionId, generation, revision: revision ?? prior?.revision, handedOver, mode, selected, terminal };
}

const historyLimit = 65_536;

export function createRangerPlacement(principal: string, identify: Identity, clock: () => number = Date.now) {
  let watermark = -1;
  let active: Bound[] | undefined;
  const requests = new Map<string, Binding>();
  const attempts = new Map<string, Binding>();
  const sessions = new Map<string, string>();

  function reconcile(rows: Bound[]): boolean {
    const accepted: Binding[] = [];
    for (const item of rows) {
      const prior = requests.get(item.requestId);
      const binding = nextBinding(item, prior);
      if (!binding) return false;
      const { runId, sessionId } = binding;
      if (runId && sessionId) {
        const current = attempts.get(runId);
        if (current && (current.generation !== binding.generation || current.mode !== binding.mode ||
            current.selected !== binding.selected)) return false;
        if (current && current.requestId !== binding.requestId &&
            (prior || current.revision || current.terminal === "cancelled" || current.terminal === "failed")) return false;
        const owner = sessions.get(sessionId);
        if (owner && (owner !== runId || current?.sessionId !== sessionId)) return false;
      }
      accepted.push(binding);
    }
    if (requests.size + accepted.filter(item => !requests.has(item.requestId)).length > historyLimit ||
        sessions.size + accepted.filter(item => item.sessionId && !sessions.has(item.sessionId)).length > historyLimit) return false;
    for (const binding of accepted) {
      requests.set(binding.requestId, binding);
      if (binding.runId && binding.sessionId) {
        attempts.set(binding.runId, binding);
        sessions.set(binding.sessionId, binding.runId);
      }
    }
    return true;
  }

  function ingest(input?: Input): Bound[] | undefined {
    const now = clock();
    if (!input || !Number.isSafeInteger(input.generatedAt) || input.generatedAt < watermark ||
        input.generatedAt < 0 || input.generatedAt > now || now - input.generatedAt >= WORKING_MS) return;
    const same = input.generatedAt === watermark;
    watermark = input.generatedAt;
    const parsed = reading.safeParse(input.placement);
    if (!parsed.success || parsed.data.generatedAt !== new Date(watermark).toISOString()) return;
    const rows = bind(parsed.data.observations, identify, input.runs ?? []);
    if (!rows) return;
    rows.sort((a, b) => rank(a) - rank(b) || a.requestId.localeCompare(b.requestId));
    if (same) return isDeepStrictEqual(rows, active) ? active : undefined;
    return reconcile(rows) ? rows : undefined;
  }

  return {
    update(input?: Input): boolean {
      const previous = active;
      active = ingest(input);
      return !isDeepStrictEqual(previous, active);
    },
    snapshot(authorizedPrincipal: string): PlacementSnapshot {
      const now = clock();
      if (authorizedPrincipal !== principal || !active || now < watermark || now - watermark >= WORKING_MS) {
        return unavailablePlacement(now);
      }
      return {
        version: PLACEMENT_VERSION, observedAt: now, coverage: "ready",
        observations: active.map(item => release(item, now, watermark)),
      };
    },
  };
}
