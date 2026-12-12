import { z } from "zod";
import {
  PLACEMENT_CLEANUP, PLACEMENT_MODES, PLACEMENT_REASONS, PLACEMENT_RECEIPTS, PLACEMENT_SLOTS,
  PLACEMENT_STATES, PLACEMENT_VERSION, type PlacementSnapshot,
} from "../../../desk-api/wire/placement";
import { Id, isRangerAttentionKey } from "./live-work";

const time = z.int().nonnegative();
const sample = { ageMs: time.optional(), validUntil: time.optional(), alias: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 _-]{0,47}$/).optional() };
const dates = { ageMs: time, validUntil: time, resetsAt: time };
const snapshot = z.object({
  version: z.literal(PLACEMENT_VERSION), observedAt: time, coverage: z.enum(["ready", "unavailable"]),
  observations: z.array(z.object({
    requestId: Id, runId: Id.optional(), sessionId: Id.optional(), attentionKey: z.string().refine(isRangerAttentionKey).optional(),
    mode: z.enum(PLACEMENT_MODES), state: z.enum(PLACEMENT_STATES), receipt: z.enum(PLACEMENT_RECEIPTS),
    adopted: z.literal(true).optional(), verified: z.literal(true).optional(),
    cleanup: z.enum(PLACEMENT_CLEANUP).optional(), slot: z.enum(PLACEMENT_SLOTS).optional(),
    targets: z.array(z.discriminatedUnion("decision", [
      z.object({ decision: z.literal("selected"), ...sample }),
      z.object({ decision: z.literal("refused"), reason: z.enum(PLACEMENT_REASONS), ...sample }),
    ])).min(1).max(128),
    budget: z.discriminatedUnion("freshness", [
      z.object({ freshness: z.literal("expired"), ...dates }),
      z.object({ freshness: z.literal("fresh"), ...dates, spentUsd: z.number().nonnegative(), limitUsd: z.number().positive() }),
    ]).optional(),
  })).max(128),
});

export function projectPlacement(input: unknown, now: number): PlacementSnapshot | undefined {
  const result = snapshot.safeParse(input).data;
  if (result?.coverage !== "ready") return;
  expireWallPlacement(result, now);
  return result;
}

export function expireWallPlacement(placement: PlacementSnapshot | null, now: number) {
  for (const row of placement?.observations ?? []) {
    for (const target of row.targets) {
      if (target.validUntil === undefined || now >= target.validUntil) {
        delete target.ageMs;
        delete target.validUntil;
      }
    }
    if (row.budget && (now >= row.budget.validUntil || row.budget.validUntil > row.budget.resetsAt)) {
      const { ageMs, validUntil, resetsAt } = row.budget;
      row.budget = { freshness: "expired", ageMs, validUntil, resetsAt };
    }
  }
}
