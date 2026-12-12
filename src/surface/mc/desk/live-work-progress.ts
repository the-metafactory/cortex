import { z } from "zod";
import {
  LIVE_WORK_CRITERION_STATES,
  type LiveWorkCriterion,
  type LiveWorkRun,
  type LiveWorkSource,
} from "../../../desk-api/wire/live-work";
import { EvidenceHref, Id, MAX_SNAPSHOT_ITEMS, ReleasedText, SessionHref } from "./live-work";

const CriterionClaim = z.object({
  id: Id,
  state: z.enum(LIVE_WORK_CRITERION_STATES),
  labelRef: Id,
  verificationRef: Id.optional(),
});

const Progress = z.object({
  criteria: z.array(CriterionClaim).max(MAX_SNAPSHOT_ITEMS).optional(),
  activityRef: Id.optional(),
  openSessionRef: Id.optional(),
});

export type LiveWorkProgress = z.input<typeof Progress>;

interface RunContext {
  principal: string;
  source: LiveWorkSource;
  runId: string;
  sessionId: string;
}

interface CriterionContext extends RunContext {
  criterionId: string;
}

interface VerifiedEvidence extends CriterionContext {
  outcome: "passed" | "failed";
  summary: string;
  href?: string;
}

export interface LiveWorkProgressRelease {
  criterionLabel(context: CriterionContext, reference: string): string | undefined;
  verification(context: CriterionContext, reference: string): VerifiedEvidence | undefined;
  activity?(context: RunContext, reference: string): string | undefined;
  openSession?(context: RunContext, reference: string): string | undefined;
}

function releaseCriterion(
  claim: z.output<typeof CriterionClaim>, context: RunContext, policy: LiveWorkProgressRelease,
): LiveWorkCriterion | undefined {
  const { id, state, labelRef, verificationRef } = claim;
  const criterion = { ...context, criterionId: id };
  const label = ReleasedText.safeParse(policy.criterionLabel(criterion, labelRef));
  if (!label.success) return undefined;
  if (state !== "passed" && state !== "failed") return { id, label: label.data, state };

  const receipt = verificationRef && policy.verification(criterion, verificationRef);
  if (!receipt || receipt.principal !== context.principal || receipt.source !== context.source ||
      receipt.runId !== context.runId || receipt.sessionId !== context.sessionId ||
      receipt.criterionId !== id || receipt.outcome !== state) return { id, label: label.data, state: "pending" };

  const summary = ReleasedText.safeParse(receipt.summary);
  if (!summary.success) return { id, label: label.data, state: "pending" };
  const href = EvidenceHref.safeParse(receipt.href);
  return { id, label: label.data, state, evidence: { summary: summary.data, ...(href.success && { href: href.data }) } };
}

function releaseCriteria(
  claims: z.output<typeof CriterionClaim>[] | undefined, context: RunContext, policy: LiveWorkProgressRelease,
): LiveWorkCriterion[] | undefined {
  if (!claims?.length) return undefined;
  const criteria = new Map<string, LiveWorkCriterion>();
  for (const claim of claims) {
    if (criteria.has(claim.id)) return undefined;
    const released = releaseCriterion(claim, context, policy);
    if (!released) return undefined;
    criteria.set(claim.id, released);
  }
  return [...criteria.values()];
}

export function readProgressReferences(input: LiveWorkProgress): LiveWorkProgress {
  return Progress.safeParse(input).data ?? {};
}

export function omitRunProgress(run: LiveWorkRun): LiveWorkRun {
  const { criteria: _criteria, activity: _activity, openSession: _openSession, ...safeRun } = run;
  return safeRun;
}

export function releaseRunProgress(
  run: LiveWorkRun, input: LiveWorkProgress, principal: string, policy: LiveWorkProgressRelease,
): LiveWorkRun {
  const { criteria: claims, activityRef, openSessionRef } = input;
  const context = { principal, source: run.source, runId: run.id, sessionId: run.sessionId };
  const criteria = releaseCriteria(claims, context, policy);
  const activity = ReleasedText.safeParse(activityRef && policy.activity?.(context, activityRef));
  const openSession = SessionHref.safeParse(openSessionRef && policy.openSession?.(context, openSessionRef));
  return {
    ...run,
    ...(criteria && { criteria }),
    ...(activity.success && { activity: activity.data }),
    ...(openSession.success && { openSession: openSession.data }),
  };
}
