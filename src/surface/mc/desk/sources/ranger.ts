import { readCappedResponse } from "../../../../common/read-capped-response";

interface RangerAttemptFacts {
  attemptId?: unknown;
  sessionId?: unknown;
  lastEvidenceAt?: unknown;
  waitingOn?: unknown;
  prNumber?: unknown;
}

export interface RangerNeedsYou extends RangerAttemptFacts {
  phase?: string;
  prLabel?: string;
  key: string;
  repo: string;
  nodeId: string;
  title: string;
  url?: string;
  status: string;
  endedAt?: string;
  dueAt?: string;
  reason?: { class?: string; detail?: string };
  queued?: { lane: string; position: number } | null;
  actions?: { resume?: boolean; queueResume?: { offered: boolean; why?: string } };
}

export interface RangerCurrent extends RangerAttemptFacts {
  repo: string;
  nodeId: string;
  title: string;
  status: string;
  phase?: string;
  prLabel?: string;
  stale?: boolean;
  reviewRound?: number;
  startedAt?: string;
}

export interface RangerMapNode {
  id: string;
  title: string;
  kind?: string;
  url?: string;
  approvalVersion?: string;
  staleForVersion?: string;
  approvable?: boolean;
}

export interface RangerMap {
  key: string;
  repo: string;
  walk?: string;
  lane?: string;
  servedOnly?: boolean;
  grillings?: RangerMapNode[];
  decisions?: RangerMapNode[];
}

/** Ranger's dashboard state (`GET <ranger>/api/state`), reduced to what the Desk reads. */
export interface RangerState {
  placement?: unknown;
  liveWorkVersion?: number;
  generatedAt?: string;
  refreshError?: string | null;
  current: RangerCurrent[];
  needsYou: RangerNeedsYou[];
  maps: RangerMap[];
  laneHolders?: Record<string, RangerLaneHolder | null>;
}

export interface RangerLaneHolder {
  repo: string;
  nodeId: string;
}

/** Keeps only http(s) links, so a Ranger value cannot become a script link on the Desk. */
export function safeHttpUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const { protocol } = new URL(raw);
    return protocol === "https:" || protocol === "http:" ? raw : undefined;
  } catch {
    return undefined;
  }
}

const withSafeUrl = <T extends { url?: string }>(x: T): T => ({ ...x, url: safeHttpUrl(x.url) });

const MAX_LIVE_WORK_RESPONSE_BYTES = 4 * 1024 * 1024;

export type RangerFetch = (url: string, init: RequestInit) => Promise<Response>;

/**
 * Reads Ranger's dashboard state over loopback HTTP. Transitional per docs/architecture.md §6.2; removal is
 * tracked in https://github.com/the-metafactory/cortex/issues/2784, and write actions must not use this channel.
 */
export async function readRangerState(
  baseUrl: string,
  fetchImpl: RangerFetch = fetch,
  { timeoutMs = 3000, liveWorkMaxEntries }: { timeoutMs?: number; liveWorkMaxEntries?: number } = {},
): Promise<RangerState> {
  const res = await fetchImpl(new URL("/api/state", baseUrl).toString(), {
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`ranger answered HTTP ${res.status}`);
  type Body = Partial<RangerState> & { gates?: { laneHolders?: RangerState["laneHolders"] } };
  const body = (liveWorkMaxEntries === undefined ? await res.json() : await readLiveWorkBody(res)) as Body;
  if (liveWorkMaxEntries !== undefined) {
    const current = Array.isArray(body.current) ? body.current : undefined;
    const needsYou = Array.isArray(body.needsYou) ? body.needsYou : undefined;
    const validCoverage = current !== undefined && needsYou !== undefined &&
      current.length + needsYou.length <= liveWorkMaxEntries;
    return {
      generatedAt: body.generatedAt,
      refreshError: body.refreshError,
      placement: validCoverage ? body.placement : undefined,
      liveWorkVersion: validCoverage ? body.liveWorkVersion : undefined,
      current: validCoverage ? current : [],
      needsYou: validCoverage ? needsYou : [],
      maps: [],
    };
  }
  return {
    laneHolders: body.gates?.laneHolders ?? body.laneHolders,
    generatedAt: body.generatedAt,
    refreshError: body.refreshError ?? null,
    current: Array.isArray(body.current) ? body.current : [],
    needsYou: Array.isArray(body.needsYou) ? body.needsYou.map(withSafeUrl) : [],
    maps: Array.isArray(body.maps)
      ? body.maps.map((m) => ({ ...m, grillings: m.grillings?.map(withSafeUrl), decisions: m.decisions?.map(withSafeUrl) }))
      : [],
  };
}

async function readLiveWorkBody(response: Response): Promise<unknown> {
  const text = await readCappedResponse(response, MAX_LIVE_WORK_RESPONSE_BYTES);
  if (text === null) throw new Error("Ranger Live work response exceeded its byte budget");
  return JSON.parse(text);
}

/** The Desk item key for a Ranger node ref such as `owner/repo#12`. */
export const rangerItemKey = (ref: string): string => `ranger:${ref}`;

/** Titles for `owner/repo#n` refs, so Vigil escalations can be named in words. */
export function rangerTitles(state: RangerState): Map<string, { title: string; url?: string }> {
  const titles = new Map<string, { title: string; url?: string }>();
  for (const map of state.maps) {
    for (const node of [...(map.grillings ?? []), ...(map.decisions ?? [])]) {
      titles.set(`${map.repo}#${node.id}`, { title: node.title, url: node.url });
    }
  }
  for (const n of state.needsYou) titles.set(`${n.repo}#${n.nodeId}`, { title: n.title, url: n.url });
  for (const c of state.current) titles.set(`${c.repo}#${c.nodeId}`, { title: c.title });
  return titles;
}

/** The Ranger item holding a lane, as the Desk names it: its title, or `repo#N` when Ranger has none. */
export function laneHolderName(state: RangerState, lane: string): string | undefined {
  const holder = state.laneHolders?.[lane];
  if (!holder) return undefined;
  const ref = `${holder.repo}#${holder.nodeId}`;
  return rangerTitles(state).get(ref)?.title ?? ref;
}
