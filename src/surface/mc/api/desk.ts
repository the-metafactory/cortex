import { rememberWeek } from "./desk-week";
import { rememberAttentionDay } from "../desk/attention-period";
import type { Database } from "bun:sqlite";
import { composeDesk, type DeskRuntime, type DeskVigilSource } from "../desk/compose";
import { fail, noStore } from "./desk-mail";
import { typedJson } from "../desk/typed-response";
import type { DeskApiRouteTypes, TypedResponse } from "../../../desk-api";

export async function handleGetDesk(db: Database, desk: DeskRuntime | undefined, vigil: DeskVigilSource | undefined, signal?: AbortSignal): Promise<TypedResponse<DeskApiRouteTypes["GET /api/desk"]["response"]>> {
  if (!desk?.options?.enabled) return typedJson({ enabled: false as const }, { headers: noStore });
  const view = await composeDesk(db, desk.options, vigil, { signal, onDaySnapshot: (day, revision, classified) => { signal?.throwIfAborted(); rememberAttentionDay(db, day, revision, classified); }, ...(desk.now ? { now: desk.now() } : {}), conversations: desk.conversations?.() === true, ...(desk.adapterDay ? { adapterDay: desk.adapterDay } : {}), ...(desk.adapterAttention ? { adapterAttention: desk.adapterAttention } : {}), waitingTasks: desk.waitingTasks, escalationRulings: desk.escalationRulings, routineRead: desk.routineRead, handled: desk.ledger, goalChecks: desk.goalChecks, goalStatuses: desk.goalStatuses, ...(desk.mailClassifier ? { mailClassifier: desk.mailClassifier } : {}), ...(desk.localMailClassifier ? { localMailClassifier: desk.localMailClassifier } : {}), ...(desk.rulingExplain ? { rulingExplain: desk.rulingExplain } : {}), ...(desk.digestFlagger ? { digestFlagger: desk.digestFlagger } : {}), ...(desk.waitingClassifier ? { waitingClassifier: desk.waitingClassifier } : {}), ...(desk.mailHandoff ? { mailHandoff: desk.mailHandoff } : {}), ...(desk.sourceCache ? { sourceCache: desk.sourceCache } : {}), ...(desk.sourceChecks ? { sourceChecks: desk.sourceChecks } : {}), ...(desk.recentWrites ? { recentWrites: desk.recentWrites } : {}) });
  signal?.throwIfAborted();
  rememberWeek(desk, view);
  desk.mailDetailCards = new Set([
    ...view.items.filter(item => item.kind === "mail").map(item => item.key),
    ...(view.mailRound?.mails ?? []).map(mail => mail.key),
  ]);
  return typedJson(view, { headers: noStore });
}

export const DESK_READ_IDLE_SECONDS = 45;

export async function serveDeskRead(db: Database, desk: DeskRuntime | undefined, vigil: DeskVigilSource | undefined, waitMs = (DESK_READ_IDLE_SECONDS - 5) * 1000, read = handleGetDesk): Promise<Response> {
  const deadline = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<Response>(resolve => {
    timer = setTimeout(() => {
      resolve(fail(503, "Desk took too long to load. Refresh to try again."));
      deadline.abort();
    }, waitMs);
  });
  try {
    return await Promise.race([read(db, desk, vigil, deadline.signal), late]);
  } finally {
    clearTimeout(timer);
  }
}
