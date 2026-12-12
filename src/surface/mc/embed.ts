import type { Database } from "bun:sqlite";
import { dirname, join } from "path";

import type { DegradedInfo } from "../../common/config/degraded-state";
import { isLoopbackSideband } from "../../common/sideband/loopback";
import { loadConfig } from "./config";
import { DEFAULT_LOCAL_PRINCIPAL } from "./api/networks-admission";
import { createLiveWorkIdentity } from "./desk/live-work-identity";
import { createRangerLiveWork } from "./desk/sources/ranger-live-work";
import { createLiveWorkProjection } from "./desk/live-work-projection";
import { startLiveWorkSessionProviders, type LiveWorkSessionProvider } from "./desk/live-work-sessions";
import type { LiveWorkProgressRelease } from "./desk/live-work-progress";
import { initDatabase } from "./db/init";
import { startServer, type MissionControlViews } from "./server";
import { ProcessManager } from "./session/process-manager";
import { HookStreamPoller } from "./hooks/poller";
import type { Config } from "./types";
import type { WsClientRegistry } from "./ws/client-registry";

export interface MissionControlHandle {
  db: Database;
  port: number | null;
  wsRegistry: WsClientRegistry | null;
  liveWorkFeedPrincipal?: string;
  liveWorkForPrincipal(principal: string): ReturnType<typeof createLiveWorkProjection> | undefined;
  stop(): Promise<void>;
}

export interface StartMissionControlOptions extends Omit<MissionControlViews, "placement"> {
  configPath?: string;
  dbPath: string;
  port?: number;
  ui?: Config["ui"];
  headless?: boolean;
  degraded?: DegradedInfo;
  onLiveWorkChange?: (principal: string) => void;
  liveWorkSessionProviders?: readonly LiveWorkSessionProvider[];
  releaseLiveWorkProgress?: LiveWorkProgressRelease;
}

/**
 * Boot the in-process Mission Control server. Returns a handle exposing the
 * bun:sqlite db (the cockpit refresh loop needs it), the effective listen port,
 * and an async `stop()`.
 */
export async function startMissionControl(
  opts: StartMissionControlOptions,
): Promise<MissionControlHandle> {
  const loaded = loadConfig(opts.configPath === "" ? undefined : opts.configPath);

  const config: Config = {
    ...loaded,
    ...(opts.ui ? { ui: opts.ui } : {}),
    port: opts.port && opts.port > 0 ? opts.port : loaded.port,
    db: { path: opts.dbPath },
    hooks: {
      ...loaded.hooks,
      cursorPath: join(dirname(opts.dbPath), "mc-hook-cursor.json"),
    },
  };

  const db = initDatabase(config.db.path);

  if (opts.headless === true) {
    let headlessPoller: HookStreamPoller | null = null;
    try {
      headlessPoller = new HookStreamPoller(db, config.hooks);
      headlessPoller.start();

      const startedPoller = headlessPoller;
      const stop = async (): Promise<void> => {
        startedPoller.stop();
        db.close();
      };
      return { db, port: null, wsRegistry: null, liveWorkForPrincipal: () => undefined, stop };
    } catch (err) {
      headlessPoller?.stop();
      db.close();
      throw err;
    }
  }

  const configuredPrincipals = config.governance?.principals;
  const localPrincipal = config.governance?.localPrincipal?.trim().toLowerCase();
  const principals = new Set((configuredPrincipals?.length ? configuredPrincipals : [localPrincipal ?? DEFAULT_LOCAL_PRINCIPAL])
    .map(principal => principal.trim().toLowerCase()));
  const localFeedPrincipal = localPrincipal ?? (principals.size === 1 ? principals.values().next().value : undefined);
  const liveWorkFeedPrincipal = localFeedPrincipal && principals.has(localFeedPrincipal) ? localFeedPrincipal : undefined;
  let serverCtx: ReturnType<typeof startServer> | null = null;
  const onLiveWorkChange = (principal: string) => {
    serverCtx?.notifyLiveWorkChange(principal);
    opts.onLiveWorkChange?.(principal);
  };
  const liveWorkProjections = new Map<string, ReturnType<typeof createLiveWorkProjection>>();
  if (!opts.liveWork) {
    for (const identity of principals) {
      liveWorkProjections.set(identity, createLiveWorkProjection({
        principal: identity, onChange: onLiveWorkChange, releaseProgress: opts.releaseLiveWorkProgress,
      }));
    }
  }
  const liveWorkForPrincipal = (principal: string) => liveWorkProjections.get(principal.trim().toLowerCase());
  let rangerLiveWork: ReturnType<typeof createRangerLiveWork> | undefined;
  const refreshRanger = (principal: string, signal: AbortSignal) => {
    if (principal === liveWorkFeedPrincipal && !signal.aborted) return rangerLiveWork?.refresh();
  };
  const readLiveWork: MissionControlViews["liveWork"] = async (principal, signal) => {
    const identity = principal.trim().toLowerCase();
    await refreshRanger(identity, signal);
    return liveWorkProjections.get(identity)?.access(identity, signal);
  };
  const readPlacement: MissionControlViews["placement"] = async (principal, signal) => {
    const identity = principal.trim().toLowerCase();
    if (identity !== liveWorkFeedPrincipal || signal.aborted) return undefined;
    await refreshRanger(identity, signal);
    return rangerLiveWork?.placement(identity);
  };
  const disposeLiveWork = () => {
    rangerLiveWork?.stop();
    for (const projection of liveWorkProjections.values()) projection.dispose();
    liveWorkProjections.clear();
  };

  let stopLiveWorkSessions: (() => void) | undefined;
  let hookPoller: HookStreamPoller | null = null;
  try {
    if (opts.desk?.enabled && isLoopbackSideband(opts.desk.rangerUrl) && liveWorkFeedPrincipal) {
      const projection = liveWorkForPrincipal(liveWorkFeedPrincipal);
      if (projection) {
        try {
          const identify = createLiveWorkIdentity(db, liveWorkFeedPrincipal);
          rangerLiveWork = createRangerLiveWork(opts.desk.rangerUrl, liveWorkFeedPrincipal, identify, projection, onLiveWorkChange);
        } catch {
          process.stderr.write("[desk-live-work] Ranger identity is unavailable\n");
        }
      }
    }
    const processManager = new ProcessManager();
    serverCtx = startServer(config, db, {
      processManager,
      ...(opts.vigil ? { vigil: opts.vigil } : {}),
      ...(opts.desk ? { desk: opts.desk } : {}),
      ...(opts.deskTransport ? { deskTransport: opts.deskTransport } : {}),
      ...(opts.deskDispatch ? { deskDispatch: opts.deskDispatch } : {}),
      ...(opts.results ? { results: opts.results } : {}),
      ...(opts.agentPresence ? { agentPresence: opts.agentPresence } : {}),
      ...(opts.networks ? { networks: opts.networks } : {}),
      ...(opts.admissionDecider ? { admissionDecider: opts.admissionDecider } : {}),
      ...(opts.authorizer ? { authorizer: opts.authorizer } : {}),
      ...(opts.handoffView ? { handoffView: opts.handoffView } : {}),
      ...(opts.doctorView ? { doctorView: opts.doctorView } : {}),
      ...(opts.localAggregation ? { localAggregation: opts.localAggregation } : {}),
      ...(opts.sidebandUrl ? { sidebandUrl: opts.sidebandUrl } : {}),
      ...(opts.degraded ? { degraded: opts.degraded } : {}),
      ...(opts.conversations ? { conversations: opts.conversations } : {}),
      ...(opts.connectionSetup ? { connectionSetup: opts.connectionSetup } : {}),
      ...(opts.balanceConnection ? { balanceConnection: opts.balanceConnection } : {}),
      ...(opts.adapterAssets ? { adapterAssets: opts.adapterAssets } : {}),
      ...(opts.graphScope ? { graphScope: opts.graphScope } : {}),
      ...(opts.drafts ? { drafts: opts.drafts } : {}),
      ...(opts.graphDrafts ? { graphDrafts: opts.graphDrafts } : {}),
      ...(opts.balanceDrafts ? { balanceDrafts: opts.balanceDrafts } : {}),
      ...(opts.flowDrafts ? { flowDrafts: opts.flowDrafts } : {}),
      ...(opts.graphSurfaces ? { graphSurfaces: opts.graphSurfaces } : {}),
      ...(opts.balanceSurfaces ? { balanceSurfaces: opts.balanceSurfaces } : {}),
      ...(opts.flowSurfaces ? { flowSurfaces: opts.flowSurfaces } : {}),
      liveWork: opts.liveWork ?? readLiveWork,
      placement: readPlacement,
      refreshLiveWork: opts.refreshLiveWork ?? (rangerLiveWork ? refreshRanger : undefined),
      ...(opts.lifecycles ? { lifecycles: opts.lifecycles } : {}),
    });
    const { port, wsRegistry } = serverCtx;
    hookPoller = new HookStreamPoller(db, config.hooks, wsRegistry);
    hookPoller.start();
    stopLiveWorkSessions = startLiveWorkSessionProviders(db, opts.liveWorkSessionProviders ?? [], liveWorkForPrincipal);

    const startedPoller = hookPoller;
    const boundCtx = serverCtx;
    const stop = async (): Promise<void> => {
      startedPoller.stop();
      stopLiveWorkSessions?.();
      disposeLiveWork();
      boundCtx.stop(true);
      await processManager.closeAll();
      db.close();
    };

    return { db, port, wsRegistry, liveWorkFeedPrincipal, liveWorkForPrincipal, stop };
  } catch (err) {
    hookPoller?.stop();
    stopLiveWorkSessions?.();
    disposeLiveWork();
    serverCtx?.stop(true);
    db.close();
    throw err;
  }
}
