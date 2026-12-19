import { handleAttention } from "./api/desk-attention";
import { handleOutcomeTrend, handlePortfolioOutcomes } from "./api/portfolio-outcomes";
import { handlePortfolioPlan } from "./api/portfolio-plan";
import { handleDiscovery } from "./api/portfolio-discovery";
import { wallRoutes } from "./api/wall-routes";
import { displayRequest, layoutInput, manageDisplays, startWall } from "./api/wall";
import { handleProjectEdit } from "./api/portfolio-projects";
import { DESK_ATTENTION_PATH, DESK_OUTCOME_TREND_PATH, DESK_OUTCOMES_PATH, DESK_PORTFOLIO_PLAN_PATH, DESK_DISCOVERY_PATH, DESK_PROJECTS_PATH, DESK_LIVE_WORK_PATH, DESK_PLACEMENT_PATH, DESK_MAIL_DETAIL_PATH } from "../../desk-api/routes";
import { handleWallCatalog } from "./api/wall-catalog";
import { handleDeskLiveWork, handleDeskPlacement, type PlacementAccess } from "./api/desk-live-work";
import type { LiveWorkAccess } from "./desk/live-work";
import { handleDeskAdapterFrames, type AdapterFrameAccess } from "./api/desk-adapter-frames";
import { DESK_ADAPTER_FRAMES_PATH, shellFrameCsp } from "./desk/adapter-frame-contract";
import { createBalanceConnection } from "./desk/balance-connection";
import { DESK_BALANCE_READ_PATH, handleDeskBalanceRead, type BalanceConnectionAccess } from "./api/desk-balance-read";
import { isStackPrincipal } from "./api/conversations";
import { handleDeskPlan } from "./api/desk-plan";
import { handleDeskRoutineEvidence } from "./api/desk-routine-evidence";
import { WaitingTasks } from "./desk/sources/waiting";
import { expireEvening, handleEvening } from "./api/desk-evening";
import { expireFollow, handleFollow } from "./api/desk-follow";
import { handleDeskMyDay } from "./api/desk-my-day";
import { handleDeskCalendars } from "./api/desk-calendars";
import { DESK_ADAPTER_ASSET_PATH, handleDeskAdapterAssets, type AdapterAssetAccess } from "./api/desk-adapter-assets";
import { DESK_CONNECTIONS_PATH, handleDeskConnections, stackPrincipalOf, type ConnectionSetupAccess } from "./api/desk-connections";
import type { GraphScopeAccess } from "./api/desk-graph-repositories";
import { handleDeskRoutines } from "./api/desk-routines";
import { handleDeskFlows } from "./api/desk-flows";
import { DESK_FLOWS_PATH } from "../../conversations/saved-flow-contract";
import { handleDeskRoutineCapability } from "./api/desk-routine-capability";
import { handleDeskRoutineOccurrences } from "./api/desk-routine-occurrences";
import { handleDeskRoutineDisplay } from "./api/desk-routine-display";
import { handleDeskRoutineEditor } from "./api/desk-routine-editor";
import { handleDeskRoutineRemoval } from "./api/desk-routine-removal";
import { handleDeskRoutineLifecycle } from "./api/desk-routine-lifecycle";
import { handleDeskRoutineSchedule } from "./api/desk-routine-schedule";
import { RoutineReadLoop } from "./desk/routine-read";
import { localRoutineCapabilities } from "./desk/routine-providers";
import type { Server, ServerWebSocket } from "bun";
import type { Database } from "bun:sqlite";
import type { Config } from "./types";
import type { WsData } from "./ws/types";
import { WS_PROTOCOL_VERSION } from "./ws/types";
import { WsClientRegistry } from "./ws/client-registry";
import { DESK_LIVE_WORK_SOCKET_PATH, DeskLiveWorkSubscribers, type RefreshLiveWork } from "./ws/desk-live-work";
import { generateId } from "./db/events";
import type { ApiDeps } from "./api/handlers";
import type { MaybeNotifyDeps } from "./notifications";
import {
  handleAbandonAssignment,
  handleAbandonTask,
  handleAttachTaskToIteration,
  handleCreateIteration,
  handleCreateSession,
  handleCreateTask,
  handleDetachTaskFromIteration,
  handleGetAssignmentMetrics,
  handleGetFleetMetrics,
  handleGetIteration,
  handleGithubWebhook,
  handleHandoffAssignment,
  handleImportIterationFromGithub,
  handleListAssignments,
  handleListEvents,
  handleListFocusArea,
  handleListInbox,
  handleListIterations,
  handleListTasks,
  handleListWorkingAgents,
  handleListWorkingAggregation,
  handlePatchIteration,
  handlePreviewTask,
  handleRequeueAssignment,
  handleSendInput,
  IMAGE_BODY_MAX_BYTES,
} from "./api/handlers";
import { handleListGitLinks } from "./api/git-links";
import { handleListAgents, type AgentPresenceView } from "./api/agents";
import { handleListNetworks, type NetworksView } from "./api/networks";
import { handleGetHandoff, type HandoffView } from "./api/handoff";
import { handleGetDoctor, type DoctorView } from "./api/doctor";
import {
  handleAdmissionDecision,
  CF_ACCESS_EMAIL_HEADER,
  CF_ACCESS_JWT_HEADER,
  isLoopbackBind,
  type AdmissionDecider,
  type AdmissionAuthContext,
} from "./api/networks-admission";
import {
  handleAuthorize,
  AUTHORIZE_PATH,
  type Authorizer,
} from "./api/networks-authorize";
import { verifyCfAccessJwt } from "../../common/auth/cf-access-jwt";
import type { DegradedInfo } from "../../common/config/degraded-state";
import type {
  LocalAggregationContext,
  LocalAggregationProvider,
} from "./local-aggregation/sibling-db-reader";
import { handleListRepositories } from "./api/git-repos";
import { handleListPlans } from "./api/plans";
import { handleGetPhaseDetail } from "./api/phase-detail";
import { handleGetWorkItemDetail } from "./api/work-item-detail";
import { handleListAttention, handleAttentionLifecycle } from "./api/attention";
import { DESK_READ_IDLE_SECONDS, serveDeskRead } from "./api/desk";
import { handleWeekPreview } from "./api/desk-week";
import { DESK_CONTRACT_PATH, deskContract, withDeskApiVersion } from "../../desk-api/version";
import { handleDeskAdapterAction } from "./api/desk-adapter";
import { handleDeskSenders, handleDeskVips } from "./api/desk-vips";
import { handleDeskItemsDefer } from "./api/desk-items-defer";
import { handleDeskCardBlocks } from "./api/desk-card-blocks";
import { handleDeskMail } from "./api/desk-mail";
import { DESK_MAIL_ROUND_PATH, handleDeskMailRound } from "./api/desk-mail-round";
import { withActPhrase } from "./desk/act-result";
import { handleDeskTaskHandoff } from "./api/desk-task-handoff";
import type { TaskDispatchBus } from "./desk/task-handoff";
import { handleDeskLinks } from "./api/desk-links";
import { DESK_MEETING_BRIEF_PATH, handleDeskMeetingBrief } from "./api/desk-meeting-brief";
import { handleDeskMailDetail } from "./api/desk-mail-detail";
import { DESK_MEETING_PREVIOUS_PATH, handleDeskMeetingPrevious } from "./api/desk-meeting-previous";
import { handleDeskGraphRepositories } from "./api/desk-graph-repositories";
import { handleDeskGraphSurfaces } from "./api/desk-graph-surfaces";
import { handleDeskBalanceSurfaces } from "./api/desk-balance-surfaces";
import { handleDeskDrafts } from "./api/desk-drafts";
import { DESK_DRAFTS_PATH } from "./desk/draft-editor-contract";
import { deskGraphDraftEditor, type GraphDraftSetup } from "./desk/graph-draft-entry";
import { deskBalanceDraftEditor, type BalanceDraftSetup } from "./desk/balance-draft-entry";
import { deskFlowDraftEditor, type FlowDraftSetup } from "./desk/flow-draft-entry";
import type { DeskDraftAccess } from "./desk/draft-editor";
import type { GraphSurfaceAccess } from "./desk/graph-surfaces";
import { GRAPH_SURFACES_PATH } from "./desk/graph-surface-schema";
import type { BalanceSurfaceAccess } from "./desk/balance-surfaces";
import type { FlowSurfaceAccess } from "./desk/flow-surfaces";
import { BALANCE_SURFACES_PATH } from "./desk/balance-surface-schema";
import { GRAPH_REPOSITORIES_PATH } from "./desk/graph-repository-schema";
import { handleDeskMailRules } from "./api/desk-mail-rules";
import { handleDeskDmarc } from "./api/desk-dmarc";
import { DmarcLoop } from "./desk/mail-dmarc";
import { MailHandoffWorker, piHandoffOwner, piHandoffProbe } from "./desk/mail-handoff";
import { assistantNameOf } from "./desk/assistant-name";
import { keyMigrationLine, migrateStudioKeys } from "./desk/studio/migrate-keys";
import { taskCloser } from "./desk/mail-handoff-close";
import { piTurns } from "../../conversations/pi";
import { DEFAULT_MAIL_RULES, MailRuleLoop } from "./desk/mail-rules";
import { ruleAttach } from "./desk/rule-attach";
import { handleDeskCorrections } from "./api/desk-corrections";
import { handleDeskInterruptionFeedback, handleDeskInterruptions, INTERRUPTION_FEEDBACK_PATH, INTERRUPTIONS_PATH } from "./api/desk-interruptions";
import { handleDeskAction, handleDeskAutonomy } from "./api/desk-action";
import { handleDeskCaptureUndo, handleDeskAsk, handleDeskCreate, handleDeskNoteDone } from "./api/desk-ask";
import { handleDeskSpeak, handleDeskTranscribe } from "./api/desk-voice";
import { wakeAssetResponse } from "./desk/wake-assets";
import { handleDeskGoal } from "./api/desk-goal";
import { handleDeskRuling } from "./api/desk-ruling";
import { getVigilSubject } from "../../vigil/db";
import { handleDeskStudioDraftSnapshots } from "./api/desk-studio-draft-snapshots";
import { handleDeskStudioDraft } from "./api/desk-studio-draft";
import { handleGetDeskStudio } from "./api/desk-studio";
import { handleDeskStudioLook } from "./api/desk-studio-look";
import { handleGetDeskStudioRelations } from "./api/desk-studio-relations";
import { DESK_BALANCE_DESTINATIONS_PATH, handleDeskBalanceDestinations } from "./api/desk-balance-destinations";
import { DESK_SEARCH_PATH, handleDeskSearch } from "./api/desk-search";
import { handleDeskStudioAct } from "./api/desk-studio-act";
import { handleDeskStudioSession } from "./api/desk-studio-session";
import { DESK_OUTLINE_ASK_PATH, handleDeskOutlineAsk } from "./api/desk-outline-ask";
import { DESK_OUTLINE_HISTORY_PATH, handleDeskOutlineHistory } from "./api/desk-outline-history";
import { handleConversations, importedSessions, type ConversationAccess } from "./api/conversations";
import { conversationWebPrincipal } from "../../conversations/discord-dm";
import { conversationSources } from "./desk/conversation-sources";
import { GoalChecks, GoalStatuses } from "./desk/goals";
import { DecisionStore } from "./desk/decisions";
import { EscalationRulings, RulingExplainLoop, RulingLedger, rulingExplainer } from "./desk/ruling";
import { DigestFlagger } from "./desk/mail-digest";
import { WaitingClassifier } from "./desk/mail-waiting";
import { MailSimilarity } from "./desk/mail-similar";
import { RecentCalendarWrites, spawnWithStdin } from "./desk/create";
import { HandledLedger } from "./desk/actions";
import { currentDayItems, type DeskOptions, type DeskRuntime } from "./desk/compose";
import { findListedMail, resolveListedMail } from "./desk/mail-actions";
import { SourceCache, spawnCommand, type SourceReading } from "./desk/sources/command";
import { SourceChecks } from "./desk/source-checks";
import { ClientMailLog } from "./desk/mail-client-log";
import { DEFAULT_MAIL_LOG_RETENTION_DAYS } from "./desk/mail-log";
import { prunePrepared } from "./desk/prepared";
import { startDeskAutonomy, startDeskPushes } from "./desk/push";
import { MailClassifier } from "./desk/classify";
import { sourceBoundary } from "./desk/source-boundary";
import type { DeskTransport } from "./desk/interrupt";
import { handleListVigilSubjects, type VigilSubjectsOptions } from "./api/vigil";
import { handleResult, type ResultRouteOptions } from "./results";
import {
  MUTATING_METHODS,
  buildAccessHostnames,
  buildAllowedHostnames,
  checkRebindGuard,
  enforceMutationAuth,
  guardForRequest,
  arrivesViaAccessHostname,
  isIdentityGatedMutation,
  isRebindExempt,
  type MutationGuardContext,
} from "./api/mutation-guard";
import { enforceStepUp, requiresStepUp } from "./api/step-up-mfa";
import {
  defaultStepUpSecretPath,
  loadEnrollment,
  type StepUpEnrollment,
} from "../../common/step-up/enrollment";
import { expandTilde } from "../../common/config/loader";
import { resolveUiDirectory } from "../../common/config/ui-directory";
import { realpath, stat } from "node:fs/promises";
import { handleGetGovernance } from "./api/governance";
import { handleGetObservability } from "./api/observability-tab";
import { proxySideband } from "../../common/sideband/proxy";
import type { ProcessManager } from "./session/process-manager";
import type { SpawnFn } from "./session/endpoint-resolver";
import { join, dirname, relative, isAbsolute, sep } from "path";
import { fileURLToPath } from "url";
import { wallDeskSources } from "./desk/sources/wall-desk";

const VERSION = "0.1.0";
const startTime = Date.now();

export const DASHBOARD_DIST = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "dist",
  "dashboard-v2"
);

const DASHBOARD_ASSET_EXT = /^[\w.-]+\.(js|css|svg|png|jpe?g|gif|webp|ico|map|woff2?)$/;

const CONSOLE_PATH = "/mc";

function dashboardAssetName(pathname: string, prefix: string): string | undefined {
  const name = pathname.slice(prefix.length);
  if (name.length === 0 || name.includes("..")) return undefined;
  return DASHBOARD_ASSET_EXT.test(name) ? name : undefined;
}

function dashboardShellResponse(path: string, origin: string): Response {
  return new Response(Bun.file(path), {
    headers: { "content-type": "text/html; charset=utf-8", "Content-Security-Policy": shellFrameCsp(origin) },
  });
}

async function bundledAssetResponse(root: string, name: string): Promise<Response> {
  const file = Bun.file(join(root, name));
  if (!(await file.exists())) return new Response("Not Found", { status: 404 });
  return new Response(file);
}

function consoleRedirect(search: string): Response {
  return new Response(null, { status: 302, headers: { location: `${CONSOLE_PATH}/${search}` } });
}

async function externalUiResponse(root: string, name: string, headers?: HeadersInit): Promise<Response> {
  try {
    const path = await realpath(join(root, name));
    const rel = relative(root, path);
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel) || !(await stat(path)).isFile()) {
      return new Response("Not Found", { status: 404 });
    }
    return new Response(Bun.file(path), { headers });
  } catch (_err) {
    return new Response("Not Found", { status: 404 });
  }
}

const SERVER_PING_INTERVAL_MS = 30_000;

export interface ServerContext {
  wallOrigin?: string;
  server: Server<WsData>;
  port: number;
  wsRegistry: WsClientRegistry;
  notifyLiveWorkChange(principal: string): void;
  stop: (closeActive?: boolean) => void;
}

export interface HealthResponse {
  status: "ok" | "degraded";
  version: string;
  uptime: number;
  wsClients: number;
  degraded?: DegradedInfo;
}

/** The read views and providers Mission Control serves, shared by startServer and startMissionControl. */
export interface MissionControlViews {
  lifecycles?: import("../../conversations/host").HostSources["lifecycles"];
  results?: ResultRouteOptions;
  vigil?: VigilSubjectsOptions;
  desk?: DeskOptions;
  deskTransport?: () => DeskTransport | null;
  deskDispatch?: TaskDispatchBus;
  agentPresence?: () => AgentPresenceView | null;
  localAggregation?: LocalAggregationProvider;
  networks?: () => NetworksView | null;
  admissionDecider?: () => AdmissionDecider | null;
  authorizer?: () => Authorizer | null;
  handoffView?: () => HandoffView | null;
  doctorView?: () => DoctorView | null;
  sidebandUrl?: string;
  conversations?: ConversationAccess;
  connectionSetup?: ConnectionSetupAccess;
  balanceConnection?: BalanceConnectionAccess;
  adapterAssets?: AdapterAssetAccess;
  adapterFrames?: AdapterFrameAccess;
  graphScope?: GraphScopeAccess;
  graphSurfaces?: GraphSurfaceAccess;
  balanceSurfaces?: BalanceSurfaceAccess;
  flowSurfaces?: FlowSurfaceAccess;
  liveWork?: LiveWorkAccess;
  placement?: PlacementAccess;
  refreshLiveWork?: RefreshLiveWork;
  drafts?: DeskDraftAccess;
  graphDrafts?: GraphDraftSetup;
  balanceDrafts?: BalanceDraftSetup;
  flowDrafts?: FlowDraftSetup;
}

export interface StartServerOptions extends MissionControlViews {
  processManager?: ProcessManager;
  dashboardDist?: string;
  deskNow?: () => number;
  degraded?: DegradedInfo;
  spawn?: SpawnFn;
  notify?: MaybeNotifyDeps;
  defaultGithubRepo?: string;
  ghSpawn?: import("./adapters/github").GhSpawnFn;
  iterationLabel?: string;
  githubWebhookSecret?: string;
}

export function startServer(
  config: Config,
  db: Database,
  options: StartServerOptions = {}
): ServerContext {
  const uiDirectory = config.ui ? resolveUiDirectory(config.ui.dir) : undefined;
  const dashboardDist = options.dashboardDist ?? DASHBOARD_DIST;
  if ([options.drafts, options.graphDrafts, options.balanceDrafts, options.flowDrafts].filter(Boolean).length > 1) throw new Error("Configure only one of drafts, graphDrafts, balanceDrafts or flowDrafts");
  const editor = options.graphDrafts
    ? deskGraphDraftEditor(options.graphDrafts.host, options.graphDrafts.deps, options.graphDrafts.options)
    : options.balanceDrafts ? deskBalanceDraftEditor(options.balanceDrafts.host, options.balanceDrafts.deps, options.balanceDrafts.options)
    : options.flowDrafts ? deskFlowDraftEditor(options.flowDrafts.host, options.flowDrafts.deps, options.flowDrafts.options) : undefined;
  if (editor) options = { ...options, drafts: () => editor };
  const wsRegistry = new WsClientRegistry();
  const liveWorkSubscribers = new DeskLiveWorkSubscribers(options.refreshLiveWork);
  const deskLedger = new HandledLedger();
  const deskClientMail = options.desk ? new ClientMailLog({ db, config: options.desk.mailActions, ledger: deskLedger, run: spawnWithStdin, now: Date.now, retentionDays: options.desk.mailLog?.retentionDays ?? DEFAULT_MAIL_LOG_RETENTION_DAYS }) : undefined;
  const deskMailRules: MailRuleLoop | undefined = options.desk
    ? new MailRuleLoop({ db, mailActions: options.desk.mailActions, ledger: deskLedger, run: spawnWithStdin, now: Date.now, config: options.desk.mailRules ?? DEFAULT_MAIL_RULES, identity: options.desk.mailIdentity, attach: ruleAttach(db, options.desk, (): SourceReading[] => deskSourceCache.cached()) }, (): SourceReading[] => deskSourceCache.cached())
    : undefined;
  const deskDmarc: DmarcLoop | undefined = deskMailRules && options.desk?.mailActions?.move?.length && options.desk.mailDmarc
    ? new DmarcLoop({ db, config: options.desk.mailDmarc, mailActions: options.desk.mailActions, ledger: deskLedger, run: spawnWithStdin, now: Date.now, log: console.error }, (): SourceReading[] => deskSourceCache.cached())
    : undefined;
  const deskSourceCache: SourceCache = new SourceCache(spawnCommand, deskClientMail || deskMailRules ? (prev, next) => {
    void deskClientMail?.observe(prev, next);
    void deskMailRules?.kick().then(() => deskDmarc?.kick());
  } : undefined).withSourceHistory(db);
  const deskRecentWrites = new RecentCalendarWrites();
  const routineCapabilities = () => localRoutineCapabilities(options.agentPresence?.() ?? null);
  const handoff = options.desk?.mailHandoff;
  const handoffTurns = handoff ? piTurns(handoff.pi) : undefined;
  const deskRuntime: DeskRuntime = { ...(options.deskNow ? { now: options.deskNow } : {}), conversations: () => options.conversations?.()?.state === "ready", routineCapabilities, ...(options.deskDispatch ? { dispatch: options.deskDispatch } : {}), waitingTasks: new WaitingTasks(), routineRead: new RoutineReadLoop(routineCapabilities), options: options.desk, sourceCache: deskSourceCache, sourceChecks: new SourceChecks(), ledger: deskLedger, recentWrites: deskRecentWrites, goalChecks: new GoalChecks(), goalStatuses: new GoalStatuses(), rulings: new RulingLedger(), decisions: new DecisionStore(db), ...(options.desk?.somaBin ? { escalationRulings: new EscalationRulings(options.desk.somaBin, undefined, Date.now, db) } : {}), ...(deskMailRules ? { mailRules: deskMailRules } : {}), ...(deskDmarc ? { dmarc: deskDmarc } : {}), ...(options.desk?.mailClassifier ? { mailClassifier: new MailClassifier(options.desk.mailClassifier, undefined, undefined, undefined, new MailSimilarity(options.desk.mailEmbedder)) } : {}), ...(options.desk?.mailClassifier?.local ? { localMailClassifier: new MailClassifier(options.desk.mailClassifier.local, undefined, undefined, undefined, new MailSimilarity(options.desk.mailEmbedder)) } : {}), ...(options.desk?.rulingExplainer ? { rulingExplain: new RulingExplainLoop(rulingExplainer(options.desk.rulingExplainer)) } : {}), ...(options.desk?.mailDigest?.model ? { digestFlagger: new DigestFlagger(options.desk.mailDigest.model) } : {}), ...(options.desk?.mailWaiting?.model ? { waitingClassifier: new WaitingClassifier(options.desk.mailWaiting.model) } : {}), ...(options.desk && handoff && handoffTurns ? { mailHandoff: new MailHandoffWorker(piHandoffOwner(handoffTurns, handoff.lanes, assistantNameOf(options.desk), sourceBoundary(options.desk), handoff.senderNames), undefined, taskCloser(options.desk.ask, spawnWithStdin), piHandoffProbe(handoffTurns, handoff.lanes)) } : {}) };
  const conversationHost = options.conversations?.();
  if (conversationHost?.state === "ready") void conversationHost.host.attachSources(conversationSources({ db, ...(options.lifecycles ? { lifecycles: options.lifecycles } : {}), desk: () => deskRuntime.options, deskItems: () => currentDayItems(db, deskRuntime, deskVigil(options)), listedMail: key => findListedMail(deskRuntime.sourceCache?.cached() ?? [], key), lookupMail: key => resolveListedMail(deskRuntime.sourceCache?.cached() ?? [], key), ledger: deskRuntime.ledger }));
  const maxClients = config.ws.maxClients;
  const websocketClientCount = () => wsRegistry.size + liveWorkSubscribers.size;

  const isLoopback = isLoopbackBind(config.hostname);
  const cfAccess = config.cfAccess;
  const cfAccessVerifier: AdmissionAuthContext["verifyJwt"] = cfAccess
    ? (token: string): Promise<Record<string, unknown> | null> =>
        verifyCfAccessJwt(token, {
          aud: cfAccess.aud,
          teamDomain: cfAccess.teamDomain ?? "metafactory",
        })
    : undefined;

  const accessHostnames = buildAccessHostnames(cfAccess?.hostnames);
  const guardBase: Omit<MutationGuardContext, "listenPort"> = {
    isLoopback,
    allowedHostnames: buildAllowedHostnames(config.hostname, accessHostnames),
    principals: new Set(
      (config.governance?.principals ?? []).map((p) => p.trim().toLowerCase()),
    ),
    ...(config.governance?.localPrincipal
      ? { localPrincipal: config.governance.localPrincipal }
      : {}),
    ...(cfAccessVerifier ? { verifyJwt: cfAccessVerifier } : {}),
  };
  if (conversationHost?.state === "ready" && options.desk?.routineScope && !options.connectionSetup) {
    const scope = options.desk.routineScope;
    const balance = createBalanceConnection({ host: conversationHost.host, db, desk: () => deskRuntime.options, stack: scope.stack, secretRoot: dirname(config.db.path), isPrincipal: principal => isStackPrincipal(principal, { ...guardBase, listenPort: config.port }) });
    deskRuntime.adapterDay = () => balance.day;
    deskRuntime.adapterAttention = () => balance.attention();
    deskRuntime.adapterCapability = request => balance.admit(request);
    options = { ...options, connectionSetup: () => balance.setup, balanceConnection: () => balance };
  }
  options.conversations?.discord?.()?.setWebPrincipal(conversationWebPrincipal(guardBase.principals, guardBase.localPrincipal));

  const stepUpSecretPath = expandTilde(
    config.governance?.stepUp?.secretPath ?? defaultStepUpSecretPath(),
  );

  const apiDeps: ApiDeps | null = options.processManager
    ? {
        processManager: options.processManager,
        wsRegistry,
        spawn: options.spawn,
        ...(options.notify ? { notify: options.notify } : {}),
        ...(options.defaultGithubRepo
          ? { defaultGithubRepo: options.defaultGithubRepo }
          : {}),
        ...(options.ghSpawn ? { ghSpawn: options.ghSpawn } : {}),
        ...(options.iterationLabel
          ? { iterationLabel: options.iterationLabel }
          : {}),
        ...(options.githubWebhookSecret
          ? { githubWebhookSecret: options.githubWebhookSecret }
          : {}),
        ...(options.sidebandUrl ? { sidebandUrl: options.sidebandUrl } : {}),
      }
    : null;

  let wall: ReturnType<typeof startWall> | undefined;
  const server = Bun.serve<WsData>({
    port: config.port,
    hostname: config.hostname,

    async fetch(req, server) {
      const url = new URL(req.url);
      const shell = ["/", "/index.html", CONSOLE_PATH, `${CONSOLE_PATH}/`, `${CONSOLE_PATH}/index.html`].includes(url.pathname);
      if (displayRequest(req, !!wall, shell)) return new Response(null, { status: 403 });
      const viaAccessHostname = arrivesViaAccessHostname(req, accessHostnames);
      const guard = guardForRequest(
        { ...guardBase, listenPort: server.port ?? config.port },
        viaAccessHostname,
      );
      if (viaAccessHostname) {
        const verified = await enforceMutationAuth(req, guard);
        if (verified instanceof Response) return verified;
      }

      if (url.pathname.startsWith("/results/") || url.pathname.startsWith("/proposals/")) {
        if (!guard.isLoopback) return new Response("Not Found", { status: 404 });
        if (req.method !== "GET") return methodNotAllowed(["GET"]);
        const denial = checkRebindGuard(req, guard);
        if (denial) return denial;
        const fetchSite = req.headers.get("Sec-Fetch-Site");
        if (fetchSite !== null && fetchSite !== "same-origin" && fetchSite !== "none") {
          return new Response("Forbidden", { status: 403 });
        }
        const directory = url.pathname.startsWith("/proposals/") ? "proposals" : "outputs";
        const prefix = directory === "proposals" ? "/proposals/" : "/results/";
        return handleResult(db, url.pathname.slice(prefix.length), options.results, directory);
      }

      const liveWorkSocket = url.pathname === DESK_LIVE_WORK_SOCKET_PATH;
      if (req.method === "GET" && (liveWorkSocket || url.pathname === "/ws")) {
        let liveWorkPrincipal: string | undefined;
        if (liveWorkSocket) {
          const origin = req.headers.get("origin");
          if (!guard.isLoopback || (origin !== null && origin !== url.origin)) {
            return new Response("Forbidden", { status: 403 });
          }
          const principal = await stackPrincipalOf(req, guard, "Only this stack's principal can subscribe to Live work.");
          if (principal instanceof Response) return principal;
          liveWorkPrincipal = principal.trim().toLowerCase();
        }
        if (maxClients > 0 && websocketClientCount() >= maxClients) {
          return new Response("Too many WebSocket clients", { status: 503 });
        }

        const clientId = generateId();
        const upgraded = server.upgrade(req, {
          data: { clientId, ...(liveWorkPrincipal !== undefined ? { liveWorkPrincipal } : {}) },
        });
        if (!upgraded) {
          return new Response("WebSocket upgrade failed", { status: 400 });
        }
        return undefined;
      }

      if (req.method === "GET" && url.pathname === "/health") {
        const body: HealthResponse = {
          status: options.degraded !== undefined ? "degraded" : "ok",
          version: VERSION,
          uptime: Math.floor((Date.now() - startTime) / 1000),
          wsClients: websocketClientCount(),
          ...(options.degraded !== undefined && { degraded: options.degraded }),
        };
        return Response.json(body);
      }

      if (url.pathname.startsWith("/api/")) {
        if (req.method === "GET" && url.pathname === "/api/desk") server.timeout(req, DESK_READ_IDLE_SECONDS);
        if (req.method === "GET" && /^\/api\/conversations\/[^/]+\/stream$/.test(url.pathname)) server.timeout(req, 0);
        if (req.method === "POST" && ["/api/desk/studio/session", "/api/desk/mail", DESK_MAIL_DETAIL_PATH, DESK_OUTLINE_ASK_PATH].includes(url.pathname)) server.timeout(req, 180);
        if (req.method === "POST" && ["/api/desk/ask", "/api/desk/create", "/api/desk/routines", "/api/desk/routine-capability", "/api/desk/routine-editor"].includes(url.pathname)) server.timeout(req, 0);
        if (req.method === "POST" && /^\/api\/attention\/[^/]+\/resolve$/.test(url.pathname)) {
          server.timeout(req, 0);
        }
        const agentPresence = options.agentPresence?.() ?? null;
        const localAggregation = options.localAggregation?.() ?? null;
        const networks = options.networks?.() ?? null;
        const admissionDecider = options.admissionDecider?.() ?? null;
        const authorizer = options.authorizer?.() ?? null;
        const handoffView = options.handoffView?.() ?? null;
        const doctorView = options.doctorView?.() ?? null;
        return withDeskApiVersion(url.pathname, await withActPhrase(req, url.pathname, await handleApi(
          req,
          url,
          db,
          apiDeps,
          agentPresence,
          localAggregation,
          networks,
          admissionDecider,
          guard,
          handoffView,
          doctorView,
          stepUpSecretPath,
          authorizer,
          deskRuntime,
          { ...options, vigil: deskVigil(options) },
          wall,
        )));
      }

      if (req.method === "GET" && (url.pathname === CONSOLE_PATH || url.pathname === `${CONSOLE_PATH}/`)) {
        if (url.pathname === CONSOLE_PATH) return consoleRedirect(url.search);
        return dashboardShellResponse(join(dashboardDist, "index.html"), url.origin);
      }

      if (req.method === "GET" && url.pathname === `${CONSOLE_PATH}/index.html`) {
        return dashboardShellResponse(join(dashboardDist, "index.html"), url.origin);
      }

      if (req.method === "GET" && url.pathname.startsWith(`${CONSOLE_PATH}/`)) {
        const name = dashboardAssetName(url.pathname, `${CONSOLE_PATH}/`);
        if (name === undefined) return new Response("Not Found", { status: 404 });
        return bundledAssetResponse(dashboardDist, name);
      }

      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
        if (uiDirectory) return externalUiResponse(uiDirectory, "index.html", { "content-type": "text/html; charset=utf-8", "Content-Security-Policy": shellFrameCsp(url.origin) });
        if (url.pathname === "/") return consoleRedirect(url.search);
        return dashboardShellResponse(join(dashboardDist, "index.html"), url.origin);
      }

      if (req.method === "GET" && url.pathname.startsWith("/wake/")) return wakeAssetResponse(url.pathname, dashboardDist, url.searchParams.get("sha256"));

      if (req.method === "GET") {
        const name = dashboardAssetName(url.pathname, "/");
        if (name !== undefined) {
          if (uiDirectory) return externalUiResponse(uiDirectory, name);
          return bundledAssetResponse(dashboardDist, name);
        }
      }

      return new Response("Not Found", { status: 404 });
    },

    websocket: {
      idleTimeout: config.ws.idleTimeoutSec,

      maxPayloadLength: config.ws.maxPayloadLength,

      open(ws: ServerWebSocket<WsData>) {
        if (ws.data.liveWorkPrincipal !== undefined) {
          liveWorkSubscribers.add(ws.data.liveWorkPrincipal, ws);
          return;
        }
        wsRegistry.add(ws);
        ws.send(
          JSON.stringify({
            type: "connected",
            clientId: ws.data.clientId,
            serverVersion: VERSION,
            protocolVersion: WS_PROTOCOL_VERSION,
          })
        );
      },

      message(ws: ServerWebSocket<WsData>, msg: string | Buffer) {
        if (ws.data.liveWorkPrincipal !== undefined) return;
        const raw = typeof msg === "string" ? msg : msg.toString();

        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch (_err) {
          ws.send(JSON.stringify({ type: "error", message: "Invalid JSON" }));
          return;
        }

        const typeField =
          typeof parsed === "object" && parsed !== null && "type" in parsed
            ? parsed.type
            : undefined;

        if (typeField === "ping") {
          ws.send(JSON.stringify({ type: "pong" }));
          return;
        }

        if (typeField === "pong") {
          return;
        }

        if (typeField === "subscribe") {
          const assignmentIds = (parsed as { assignmentIds?: unknown }).assignmentIds;
          ws.send(
            JSON.stringify({
              type: "subscribed",
              assignmentIds: Array.isArray(assignmentIds) ? assignmentIds : [],
            })
          );
          return;
        }

        ws.send(
          JSON.stringify({
            type: "error",
            message:
              typeof typeField === "string"
                ? `Unknown message type: '${typeField}'`
                : "Message missing string 'type' field",
          })
        );
      },

      close(ws: ServerWebSocket<WsData>) {
        if (ws.data.liveWorkPrincipal !== undefined) {
          liveWorkSubscribers.remove(ws.data.liveWorkPrincipal, ws);
          return;
        }
        wsRegistry.remove(ws);
      },
    },
  });

  if (config.wall) {
    try {
      const principal = guardBase.principals.size === 1 ? [...guardBase.principals][0] : undefined;
      wall = startWall(db, config.wall, {
        principal, uiDirectory, maxClients,
        catalog: options.desk?.enabled ? options.desk : undefined,
        portfolio: options.desk?.enabled && options.desk.projectEdits ? options.desk : undefined,
        operational: principal ? wallDeskSources(db, deskRuntime, deskVigil(options), principal, options.liveWork, options.placement, config.wall.workProjects) : undefined,
      });
    } catch (error) {
      void server.stop(true);
      throw error;
    }
  }

  const expireHistory = () => { const now = deskRuntime.now?.() ?? Date.now(); expireFollow(db, now); prunePrepared(db, now); expireEvening(db, now); };
  expireHistory();
  const pingInterval = setInterval(() => {
    try {
      expireHistory();
    } catch (error) {
      console.error("Could not expire Desk history", error instanceof Error ? error.name : "unknown error");
    }
    wsRegistry.broadcast({ type: "ping" });
  }, SERVER_PING_INTERVAL_MS);

  const deskTransport = options.deskTransport ?? ((): DeskTransport | null => null);
  const deskPushes = startDeskPushes(db, deskRuntime, options.vigil, deskTransport);
  deskRuntime.autonomy = startDeskAutonomy(db, deskRuntime);
  const studioAtStart = options.desk?.enabled ? options.desk.studio : undefined;
  if (options.desk && studioAtStart) {
    void migrateStudioKeys({ options: studioAtStart, areas: options.desk.areas, assistantName: assistantNameOf(options.desk) }).then((result) => {
      const line = keyMigrationLine(result);
      if (line) console.log(line);
    }).catch((err: unknown) => {
      console.log(keyMigrationLine({ kind: "refused", error: err instanceof Error ? err.message : String(err) }));
    });
  }

  const stop = (closeActive = false) => {
    wall?.stop();
    clearInterval(pingInterval);
    liveWorkSubscribers.stop();
    deskPushes?.stop();
    deskRuntime.autonomy?.stop();
    void server.stop(closeActive);
  };

  return {
    wallOrigin: wall?.origin,
    server, port: server.port ?? config.port, wsRegistry, stop,
    notifyLiveWorkChange: principal => {
      const normalized = principal.trim().toLowerCase();
      liveWorkSubscribers.notify(normalized);
      wall?.refreshLive(normalized);
    },
  };
}

async function handleApi(
  req: Request,
  url: URL,
  db: Database,
  deps: ApiDeps | null,
  agentPresence: AgentPresenceView | null,
  localAggregation: LocalAggregationContext | null,
  networks: NetworksView | null = null,
  admissionDecider: AdmissionDecider | null = null,
  guard: MutationGuardContext,
  handoffView: HandoffView | null = null,
  doctorView: DoctorView | null = null,
  stepUpSecretPath: string = expandTilde(defaultStepUpSecretPath()),
  authorizer: Authorizer | null = null,
  desk?: DeskRuntime,
  views: MissionControlViews = {},
  wall?: ReturnType<typeof startWall>,
): Promise<Response> {
  const { conversations, connectionSetup, adapterAssets, graphScope, graphSurfaces, balanceSurfaces, flowSurfaces, vigil } = views;
  const { pathname } = url;
  if (pathname === DESK_DRAFTS_PATH || pathname.startsWith(`${DESK_DRAFTS_PATH}/`)) return handleDeskDrafts(req, url, guard, views.drafts);
  if (pathname === "/api/conversations" || pathname.startsWith("/api/conversations/")) return handleConversations(req, url, guard, conversations, { db, runtime: desk, ...(desk ? { cards: async key => (await currentDayItems(db, desk, vigil, Date.now(), key)).find(item => item.key === key) } : {}) });

  if (pathname === DESK_PLACEMENT_PATH) return handleDeskPlacement(req, guard, views.placement);
  if (pathname === DESK_ATTENTION_PATH) return handleAttention(req, guard, db, desk);
  if (pathname === DESK_OUTCOME_TREND_PATH) return handleOutcomeTrend(req, guard, db, desk?.options);
  if (pathname === DESK_OUTCOMES_PATH) return handlePortfolioOutcomes(req, guard, db, desk?.options);
  if (pathname === DESK_PORTFOLIO_PLAN_PATH || pathname === DESK_DISCOVERY_PATH ||
      pathname === DESK_PROJECTS_PATH || pathname === wallRoutes.catalog) {
    const handle = pathname === DESK_PORTFOLIO_PLAN_PATH ? handlePortfolioPlan
      : pathname === DESK_DISCOVERY_PATH ? handleDiscovery
      : pathname === DESK_PROJECTS_PATH ? handleProjectEdit : handleWallCatalog;
    const response = await handle(req, guard, db, desk?.options);
    if (response.ok && req.method === "POST") {
      if (pathname === DESK_PROJECTS_PATH || pathname === wallRoutes.catalog) wall?.refresh();
      else wall?.refreshPortfolio();
    }
    return response;
  }
  if (pathname === DESK_LIVE_WORK_PATH) return handleDeskLiveWork(req, guard, views.liveWork);

  if (pathname === DESK_BALANCE_READ_PATH) return handleDeskBalanceRead(req, guard, views.balanceConnection);

  if (pathname === DESK_CONNECTIONS_PATH || pathname.startsWith(`${DESK_CONNECTIONS_PATH}/`)) return handleDeskConnections(req, url, guard, connectionSetup);

  if (pathname === DESK_ADAPTER_FRAMES_PATH || pathname.startsWith(`${DESK_ADAPTER_FRAMES_PATH}/`)) return handleDeskAdapterFrames(req, url, guard, views.adapterFrames);
  if (pathname === DESK_ADAPTER_ASSET_PATH || pathname.startsWith(`${DESK_ADAPTER_ASSET_PATH}/`)) return handleDeskAdapterAssets(req, url, guard, adapterAssets);

  if (pathname === DESK_MAIL_DETAIL_PATH) return handleDeskMailDetail(req, db, desk, guard, url);

  const deskFlowsRead = pathname === DESK_FLOWS_PATH || pathname.startsWith(`${DESK_FLOWS_PATH}/`);
  const studioDraftRoute = /^\/api\/desk\/studio\/([^/]+)\/draft$/.exec(pathname);
  const studioSnapshotsRoute = /^\/api\/desk\/studio\/([^/]+)\/draft\/snapshots(?:\/([^/]+))?$/.exec(pathname);
  const deskBriefRead = studioSnapshotsRoute !== null || studioDraftRoute !== null || pathname === DESK_MEETING_BRIEF_PATH || pathname === DESK_MEETING_PREVIOUS_PATH || pathname === DESK_CONTRACT_PATH;
  if (deskFlowsRead || deskBriefRead || (MUTATING_METHODS.has(req.method) && !isRebindExempt(pathname))) {
    const rebindDenial = checkRebindGuard(req, guard);
    if (rebindDenial) return rebindDenial;
  }
  if (deskFlowsRead || deskBriefRead || isIdentityGatedMutation(req.method, pathname) || requiresStepUp(req.method, pathname)) {
    const authResult = await enforceMutationAuth(req, guard);
    if (authResult instanceof Response) return authResult;
  }
  const layouts = pathname === wallRoutes.layouts && req.method === "POST" ? await layoutInput(req) : undefined;
  if (requiresStepUp(req.method, pathname)) {
    let enrollment: StepUpEnrollment | null;
    try {
      enrollment = loadEnrollment(stepUpSecretPath);
    } catch (err) {
      process.stderr.write(
        `[step-up] failed to load enrollment: ${(err as Error).message}\n`,
      );
      return new Response(
        JSON.stringify({
          error: "step_up_load_failed",
          detail:
            "the step-up MFA enrollment could not be read (malformed or wrong " +
            "permissions). Refusing the control verb fail-closed. Re-enroll with " +
            "`cortex step-up enroll`.",
        }),
        { status: 500, headers: { "content-type": "application/json" } },
      );
    }
    const stepUpDenial = enforceStepUp(req, { enrollment });
    if (stepUpDenial) return stepUpDenial;
  }

  if (pathname === wallRoutes.displays || pathname === wallRoutes.layouts) return manageDisplays(req, guard, wall, layouts);

  if (pathname === "/api/desk") {
    if (req.method !== "GET") return methodNotAllowed(["GET"]);
    return serveDeskRead(db, desk, vigil);
  }

  if (pathname === DESK_CONTRACT_PATH) {
    if (req.method !== "GET") return methodNotAllowed(["GET"]);
    return Response.json(deskContract());
  }

  if (pathname === "/api/desk/plan") return handleDeskPlan(req, db, desk, vigil);

  if (pathname === "/api/desk/week/preview") {
    if (req.method !== "GET") return methodNotAllowed(["GET"]);
    return handleWeekPreview(req, db, desk);
  }
  if (pathname === "/api/desk/evening") return handleEvening(req, guard, db, desk);
  if (pathname === "/api/desk/follow") return handleFollow(req, guard, db, desk, conversations);

  if (pathname === "/api/desk/my-day") return handleDeskMyDay(req, db, desk, vigil);

  if (pathname === "/api/desk/action") return handleDeskAction(req, desk, { db });

  if (pathname === "/api/desk/adapter") return handleDeskAdapterAction(req, desk);

  if (pathname === "/api/desk/autonomy") return handleDeskAutonomy(req, db, desk);

  if (pathname === "/api/desk/calendars") return handleDeskCalendars(req, db);

  if (pathname === "/api/desk/vips") return handleDeskVips(req, url, db);

  if (pathname === "/api/desk/unimportant") return handleDeskSenders(req, url, db, "unimportant");

  if (pathname.startsWith(`${GRAPH_SURFACES_PATH}/`)) return handleDeskGraphSurfaces(req, url, graphSurfaces);

  if (pathname.startsWith(`${BALANCE_SURFACES_PATH}/`)) return handleDeskBalanceSurfaces(req, url, balanceSurfaces);

  if (pathname === GRAPH_REPOSITORIES_PATH || pathname.startsWith(`${GRAPH_REPOSITORIES_PATH}/`)) return handleDeskGraphRepositories(req, url, db, graphScope ? { graphScope } : {});

  if (pathname === "/api/desk/items/defer") return handleDeskItemsDefer(req, db, desk, vigil);

  if (pathname === "/api/desk/card-blocks") return handleDeskCardBlocks(req, db, desk, vigil);

  if (pathname === "/api/desk/mail") return handleDeskMail(req, db, desk, desk?.now ? { now: desk.now } : {});

  if (pathname === DESK_MAIL_ROUND_PATH) return handleDeskMailRound(req, db, desk);

  if (pathname === "/api/desk/task-handoff") return handleDeskTaskHandoff(req, db, desk);
  if (pathname === "/api/desk/links") return handleDeskLinks(req, db, desk);
  if (pathname === DESK_MEETING_BRIEF_PATH) return handleDeskMeetingBrief(req, db, desk);
  if (pathname === DESK_MEETING_PREVIOUS_PATH) return handleDeskMeetingPrevious(req, db, desk);

  if (pathname === "/api/desk/mail/rules") return handleDeskMailRules(req, db, desk);

  if (pathname === "/api/desk/mail/dmarc") return handleDeskDmarc(req, db, desk);

  if (pathname === "/api/desk/corrections") return handleDeskCorrections(req, url, db);

  if (pathname === INTERRUPTIONS_PATH) return handleDeskInterruptions(req, db, desk);

  if (pathname === INTERRUPTION_FEEDBACK_PATH) return handleDeskInterruptionFeedback(req, db, desk);

  if (pathname === "/api/desk/ask") return handleDeskAsk(req, desk, { routineCapabilities: () => localRoutineCapabilities(agentPresence), conversations: () => conversations?.()?.state === "ready" }, db);

  if (pathname === "/api/desk/capture/undo") return handleDeskCaptureUndo(req, db, desk);

  if (pathname === "/api/desk/create") return handleDeskCreate(req, db, desk, { routineCapabilities: () => localRoutineCapabilities(agentPresence) });
  if (pathname === "/api/desk/routines") return handleDeskRoutines(req, db, desk, undefined, () => localRoutineCapabilities(agentPresence));
  if (deskFlowsRead) return handleDeskFlows(req, desk, undefined, flowSurfaces);
  if (pathname === "/api/desk/routine-capability") return handleDeskRoutineCapability(req, db, desk);
  if (pathname === "/api/desk/routine-history") return handleDeskRoutineEvidence(req, db, desk);
  if (pathname === "/api/desk/routine-log") return handleDeskRoutineEvidence(req, db, desk, true);
  if (pathname === "/api/desk/routine-occurrences") return handleDeskRoutineOccurrences(req, desk);
  if (pathname === "/api/desk/routine-display") return handleDeskRoutineDisplay(req, db, desk);
  if (pathname === "/api/desk/routine-editor") return handleDeskRoutineEditor(req, desk, undefined, db);
  if (pathname === "/api/desk/routine-removal") return handleDeskRoutineRemoval(req, desk);
  if (pathname === "/api/desk/routine-lifecycle") return handleDeskRoutineLifecycle(req, desk);
  if (pathname === "/api/desk/routine-schedule") return handleDeskRoutineSchedule(req, desk);

  if (pathname === "/api/desk/voice/speak") return handleDeskSpeak(req, desk);

  if (pathname === "/api/desk/voice/transcribe") return handleDeskTranscribe(req, desk);

  if (pathname === "/api/desk/notes/done") return handleDeskNoteDone(req, db);

  if (pathname === "/api/desk/goal") return handleDeskGoal(req, desk);

  if (pathname === "/api/desk/ruling") return handleDeskRuling(req, desk, { readSubject: key => getVigilSubject(db, key) });

  if (pathname === "/api/desk/studio") {
    if (req.method !== "GET") return methodNotAllowed(["GET"]);
    return handleGetDeskStudio(desk, undefined, { db });
  }

  if (pathname === "/api/desk/studio/relations") {
    if (req.method !== "GET") return methodNotAllowed(["GET"]);
    return handleGetDeskStudioRelations(req, db, desk, vigil);
  }

  if (pathname === DESK_BALANCE_DESTINATIONS_PATH) return handleDeskBalanceDestinations(req, db, desk);
  if (pathname === DESK_SEARCH_PATH) return handleDeskSearch(req, db, desk, vigil);

  if (studioSnapshotsRoute?.[1]) {
    let thread: string;
    let snapshot: string | undefined;
    try {
      thread = decodeURIComponent(studioSnapshotsRoute[1]);
      snapshot = studioSnapshotsRoute[2] === undefined ? undefined : decodeURIComponent(studioSnapshotsRoute[2]);
    } catch { return jsonError("Invalid Studio thread or snapshot id.", 400); }
    return handleDeskStudioDraftSnapshots(req, desk, thread, snapshot);
  }
  if (studioDraftRoute?.[1]) {
    let thread: string;
    try { thread = decodeURIComponent(studioDraftRoute[1]); }
    catch { return jsonError("Invalid Studio thread slug.", 400); }
    return handleDeskStudioDraft(req, desk, thread);
  }

  if (pathname === "/api/desk/studio/act") return handleDeskStudioAct(req, desk, { db });
  if (pathname === "/api/desk/studio/look") return handleDeskStudioLook(req, db, desk);
  if (pathname === "/api/desk/studio/session") return handleDeskStudioSession(req, db, desk, { imported: importedSessions(conversations) });
  if (pathname === DESK_OUTLINE_ASK_PATH) return handleDeskOutlineAsk(req, db, desk);
  if (pathname === DESK_OUTLINE_HISTORY_PATH) return handleDeskOutlineHistory(req, db, desk);

  if (pathname === "/api/vigil/subjects") {
    if (req.method !== "GET") return methodNotAllowed(["GET"]);
    if (!vigil?.enabled) return Response.json({ subjects: [], enabled: false });
    return handleListVigilSubjects(db, vigil.resolveGoalWording, vigil.cadence);
  }

  if (pathname === "/api/assignments") {
    if (req.method !== "GET") {
      return methodNotAllowed(["GET"]);
    }
    return handleListAssignments(db);
  }

  if (pathname === "/api/focus-area") {
    if (req.method !== "GET") {
      return methodNotAllowed(["GET"]);
    }
    return handleListFocusArea(db);
  }

  if (pathname === "/api/git/links") {
    if (req.method !== "GET") {
      return methodNotAllowed(["GET"]);
    }
    return handleListGitLinks(db, url);
  }

  if (pathname === "/api/git/repositories") {
    if (req.method !== "GET") {
      return methodNotAllowed(["GET"]);
    }
    return handleListRepositories(db);
  }

  if (pathname === "/api/plans") {
    if (req.method !== "GET") {
      return methodNotAllowed(["GET"]);
    }
    return handleListPlans(db);
  }

  if (pathname.startsWith("/api/phases/")) {
    if (req.method !== "GET") {
      return methodNotAllowed(["GET"]);
    }
    const phaseId = decodeURIComponent(pathname.slice("/api/phases/".length));
    if (!phaseId || phaseId.includes("/")) {
      return new Response(JSON.stringify({ error: "invalid phase id" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      });
    }
    return handleGetPhaseDetail(db, phaseId);
  }

  if (pathname === "/api/work-items") {
    if (req.method !== "GET") {
      return methodNotAllowed(["GET"]);
    }
    const id = url.searchParams.get("id");
    if (!id) {
      return new Response(JSON.stringify({ error: "missing id query param" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      });
    }
    return handleGetWorkItemDetail(db, id);
  }

  if (pathname === "/api/attention") {
    if (req.method !== "GET") {
      return methodNotAllowed(["GET"]);
    }
    return handleListAttention(db, vigil);
  }

  const attentionLifecycleMatch =
    /^\/api\/attention\/([^/]+)\/(resolve|dismiss)$/.exec(pathname);
  if (attentionLifecycleMatch) {
    if (req.method !== "POST") {
      return methodNotAllowed(["POST"]);
    }
    const captured = attentionLifecycleMatch[1];
    if (!captured) return new Response("Not Found", { status: 404 });
    const id = decodeURIComponent(captured);
    const action = attentionLifecycleMatch[2] as "resolve" | "dismiss";
    return handleAttentionLifecycle(db, id, action, vigil);
  }

  if (pathname === "/api/governance") {
    if (req.method !== "GET") {
      return methodNotAllowed(["GET"]);
    }
    return handleGetGovernance(db);
  }

  if (pathname === "/api/observability-events") {
    if (req.method !== "GET") {
      return methodNotAllowed(["GET"]);
    }
    return handleGetObservability(db);
  }

  if (pathname.startsWith("/api/observability/")) {
    if (!deps?.sidebandUrl) {
      return new Response(
        JSON.stringify({
          code: "backend_unavailable",
          message:
            "interior capture not available — no sideband endpoint configured for this Mission Control",
        }),
        { status: 503, headers: { "content-type": "application/json" } },
      );
    }
    const suffix = pathname.slice("/api/observability".length);
    return proxySideband(req.method, suffix, url.search.replace(/^\?/, ""), {
      baseUrl: deps.sidebandUrl,
    });
  }

  if (pathname === "/api/tasks") {
    if (req.method === "GET") {
      return handleListTasks(db, url);
    }
    if (req.method === "POST") {
      if (!deps) {
        return sessionDepsUnavailable();
      }
      const body = await parseJsonBody(req);
      if (body.error) return body.error;
      return handleCreateTask(db, deps, body.value);
    }
    return methodNotAllowed(["GET", "POST"]);
  }

  if (pathname === "/api/tasks/preview") {
    return postJsonWithSessionDeps(req, deps, (d, body) => handlePreviewTask(db, d, body));
  }

  const abandonTaskMatch = /^\/api\/tasks\/([^/]+)\/abandon$/.exec(pathname);
  if (abandonTaskMatch) {
    if (req.method !== "POST") {
      return methodNotAllowed(["POST"]);
    }
    if (!deps) {
      return sessionDepsUnavailable();
    }
    const captured = abandonTaskMatch[1];
    if (!captured) return new Response("Not Found", { status: 404 });
    const taskId = decodeURIComponent(captured);
    const body = await parseJsonBody(req);
    if (body.error) return body.error;
    return handleAbandonTask(db, deps, taskId, body.value);
  }

  if (pathname === "/api/working-agents") {
    if (req.method !== "GET") {
      return methodNotAllowed(["GET"]);
    }
    return handleListWorkingAgents(db, localAggregation);
  }

  if (pathname === "/api/working-aggregation") {
    if (req.method !== "GET") {
      return methodNotAllowed(["GET"]);
    }
    return handleListWorkingAggregation(db);
  }

  if (pathname === "/api/agents") {
    if (req.method !== "GET") {
      return methodNotAllowed(["GET"]);
    }
    return handleListAgents(db, agentPresence, localAggregation);
  }

  if (pathname === "/api/networks") {
    if (req.method !== "GET") {
      return methodNotAllowed(["GET"]);
    }
    return handleListNetworks(networks, agentPresence);
  }

  const networkHandoffMatch = /^\/api\/networks\/([^/]+)\/handoff\/([^/]+)$/.exec(pathname);
  if (networkHandoffMatch) {
    if (req.method !== "GET") {
      return methodNotAllowed(["GET"]);
    }
    const netCaptured = networkHandoffMatch[1];
    const memberCaptured = networkHandoffMatch[2];
    if (!netCaptured || !memberCaptured) {
      return new Response("Not Found", { status: 404 });
    }
    const networkId = decodeURIComponent(netCaptured);
    const member = decodeURIComponent(memberCaptured);
    const confirmed = url.searchParams.get("confirmed") === "true";
    return handleGetHandoff(handoffView, { networkId, member, confirmed });
  }

  const networkDoctorMatch = /^\/api\/networks\/([^/]+)\/doctor$/.exec(pathname);
  if (networkDoctorMatch) {
    if (req.method !== "GET") {
      return methodNotAllowed(["GET"]);
    }
    const netCaptured = networkDoctorMatch[1];
    if (!netCaptured) {
      return new Response("Not Found", { status: 404 });
    }
    const networkId = decodeURIComponent(netCaptured);
    return handleGetDoctor(doctorView, { networkId });
  }

  if (pathname === "/api/networks/admission-decision") {
    if (req.method !== "POST") {
      return methodNotAllowed(["POST"]);
    }
    const emailHeader = req.headers.get(CF_ACCESS_EMAIL_HEADER) ?? undefined;
    const jwtAssertion = req.headers.get(CF_ACCESS_JWT_HEADER) ?? undefined;
    const body = await parseJsonBody(req);
    if (body.error) return body.error;
    const auth: AdmissionAuthContext = {
      isLoopback: guard.isLoopback,
      emailHeader,
      jwtAssertion,
      ...(guard.localPrincipal ? { localPrincipal: guard.localPrincipal } : {}),
      ...(guard.verifyJwt ? { verifyJwt: guard.verifyJwt } : {}),
    };
    return handleAdmissionDecision(admissionDecider, auth, body.value);
  }

  if (pathname === AUTHORIZE_PATH) {
    if (req.method !== "POST") {
      return methodNotAllowed(["POST"]);
    }
    const body = await parseJsonBody(req);
    if (body.error) return body.error;
    return handleAuthorize(authorizer, body.value);
  }

  if (pathname === "/api/iterations/from-github") {
    if (req.method !== "POST") {
      return methodNotAllowed(["POST"]);
    }
    if (!deps) {
      return iterationDepsUnavailable();
    }
    const body = await parseJsonBody(req);
    if (body.error) return body.error;
    return handleImportIterationFromGithub(db, deps, body.value);
  }

  if (pathname === "/api/github/webhook") {
    if (req.method !== "POST") {
      return methodNotAllowed(["POST"]);
    }
    if (!deps) {
      return iterationDepsUnavailable();
    }
    const signature = req.headers.get("x-hub-signature-256") ?? "";
    const event = req.headers.get("x-github-event") ?? "";
    const deliveryId = req.headers.get("x-github-delivery") ?? "";
    const limited = await readBodyWithCap(req, WEBHOOK_BODY_MAX_BYTES);
    if (limited.error) return limited.error;
    return handleGithubWebhook(db, deps, limited.text, {
      signature,
      event,
      deliveryId,
    });
  }

  if (pathname === "/api/iterations") {
    if (req.method === "GET") {
      return handleListIterations(db, url);
    }
    if (req.method === "POST") {
      if (!deps) {
        return iterationDepsUnavailable();
      }
      const body = await parseJsonBody(req);
      if (body.error) return body.error;
      return handleCreateIteration(db, deps, body.value);
    }
    return methodNotAllowed(["GET", "POST"]);
  }

  const detachTaskMatch =
    /^\/api\/iterations\/([^/]+)\/tasks\/([^/]+)$/.exec(pathname);
  if (detachTaskMatch) {
    if (req.method !== "DELETE") {
      return methodNotAllowed(["DELETE"]);
    }
    if (!deps) {
      return iterationDepsUnavailable();
    }
    const iterationId = decodeURIComponent(detachTaskMatch[1] ?? "");
    const taskId = decodeURIComponent(detachTaskMatch[2] ?? "");
    return handleDetachTaskFromIteration(db, deps, iterationId, taskId);
  }

  const attachTaskMatch =
    /^\/api\/iterations\/([^/]+)\/tasks$/.exec(pathname);
  if (attachTaskMatch) {
    if (req.method !== "POST") {
      return methodNotAllowed(["POST"]);
    }
    if (!deps) {
      return iterationDepsUnavailable();
    }
    const iterationId = decodeURIComponent(attachTaskMatch[1] ?? "");
    const body = await parseJsonBody(req);
    if (body.error) return body.error;
    return handleAttachTaskToIteration(db, deps, iterationId, body.value);
  }

  const iterationByIdMatch = /^\/api\/iterations\/([^/]+)$/.exec(pathname);
  if (iterationByIdMatch) {
    const iterationId = decodeURIComponent(iterationByIdMatch[1] ?? "");
    if (req.method === "GET") {
      return handleGetIteration(db, iterationId);
    }
    if (req.method === "PATCH") {
      if (!deps) {
        return iterationDepsUnavailable();
      }
      const body = await parseJsonBody(req);
      if (body.error) return body.error;
      return handlePatchIteration(db, deps, iterationId, body.value);
    }
    return methodNotAllowed(["GET", "PATCH"]);
  }

  if (pathname === "/api/inbox") {
    if (req.method !== "GET") {
      return methodNotAllowed(["GET"]);
    }
    return handleListInbox(db, url);
  }

  if (pathname === "/api/metrics/fleet") {
    if (req.method !== "GET") {
      return methodNotAllowed(["GET"]);
    }
    return handleGetFleetMetrics(db, url);
  }

  const metricsAssignmentMatch =
    /^\/api\/metrics\/assignment\/([^/]+)$/.exec(pathname);
  if (metricsAssignmentMatch) {
    if (req.method !== "GET") {
      return methodNotAllowed(["GET"]);
    }
    const captured = metricsAssignmentMatch[1];
    if (!captured) return new Response("Not Found", { status: 404 });
    const assignmentId = decodeURIComponent(captured);
    return handleGetAssignmentMetrics(db, assignmentId);
  }

  if (pathname === "/api/sessions") {
    return postJsonWithSessionDeps(req, deps, (d, body) => handleCreateSession(db, d, body));
  }

  const eventsMatch = /^\/api\/assignments\/([^/]+)\/events$/.exec(pathname);
  if (eventsMatch) {
    if (req.method !== "GET") {
      return methodNotAllowed(["GET"]);
    }
    const captured = eventsMatch[1];
    if (!captured) return new Response("Not Found", { status: 404 });
    const assignmentId = decodeURIComponent(captured);
    return handleListEvents(db, assignmentId, url);
  }

  const assignmentActionMatch =
    /^\/api\/assignments\/([^/]+)\/(requeue|abandon|handoff)$/.exec(pathname);
  if (assignmentActionMatch) {
    if (req.method !== "POST") {
      return methodNotAllowed(["POST"]);
    }
    if (!deps) {
      return sessionDepsUnavailable();
    }
    const captured = assignmentActionMatch[1];
    if (!captured) return new Response("Not Found", { status: 404 });
    const assignmentId = decodeURIComponent(captured);
    const action = assignmentActionMatch[2] as AssignmentAction;
    const body = await parseJsonBody(req);
    if (body.error) return body.error;
    return ASSIGNMENT_ACTION_HANDLERS[action](db, deps, assignmentId, body.value);
  }

  const inputMatch = /^\/api\/assignments\/([^/]+)\/input$/.exec(pathname);
  if (inputMatch) {
    if (req.method !== "POST") {
      return methodNotAllowed(["POST"]);
    }
    if (!deps) {
      return sessionDepsUnavailable();
    }
    const captured = inputMatch[1];
    if (!captured) return new Response("Not Found", { status: 404 });
    const assignmentId = decodeURIComponent(captured);
    const body = await parseJsonBody(req, { maxBytes: IMAGE_BODY_MAX_BYTES });
    if (body.error) return body.error;
    return handleSendInput(db, deps, assignmentId, body.value);
  }

  return new Response("Not Found", { status: 404 });
}

type AssignmentAction = "requeue" | "abandon" | "handoff";

const ASSIGNMENT_ACTION_HANDLERS: Record<
  AssignmentAction,
  (db: Database, deps: ApiDeps, assignmentId: string, rawBody: unknown) => Response | Promise<Response>
> = {
  requeue: handleRequeueAssignment,
  abandon: handleAbandonAssignment,
  handoff: handleHandoffAssignment,
};

function deskVigil(options: StartServerOptions): VigilSubjectsOptions | undefined {
  return options.vigil ? { ...options.vigil, somaHome: options.results?.somaHome ?? options.vigil.somaHome } : undefined;
}

function methodNotAllowed(allow: string[]): Response {
  return new Response(JSON.stringify({ error: "Method Not Allowed" }), {
    status: 405,
    headers: {
      "content-type": "application/json",
      allow: allow.join(", "),
    },
  });
}

async function postJsonWithSessionDeps(
  req: Request,
  deps: ApiDeps | null,
  handle: (deps: ApiDeps, body: unknown) => Promise<Response>,
): Promise<Response> {
  if (req.method !== "POST") {
    return methodNotAllowed(["POST"]);
  }
  if (!deps) {
    return sessionDepsUnavailable();
  }
  const body = await parseJsonBody(req);
  if (body.error) return body.error;
  return handle(deps, body.value);
}

function sessionDepsUnavailable(): Response {
  return jsonError("REST session endpoints are unavailable (no ProcessManager configured)", 503);
}

function iterationDepsUnavailable(): Response {
  return jsonError("REST iteration mutation endpoints are unavailable (no ProcessManager configured)", 503);
}

function jsonError(message: string, status: number): Response {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const MAX_JSON_BODY_BYTES = 128 * 1024;

async function parseJsonBody(
  req: Request,
  opts?: { maxBytes?: number }
): Promise<{ value: unknown; error?: undefined } | { value?: undefined; error: Response }> {
  const cap =
    opts && typeof opts.maxBytes === "number" && opts.maxBytes > 0
      ? opts.maxBytes
      : MAX_JSON_BODY_BYTES;
  const advertised = req.headers.get("content-length");
  if (advertised !== null) {
    const n = Number(advertised);
    if (Number.isFinite(n) && n > cap) {
      return { error: jsonError("Request body exceeds the size limit.", 413) };
    }
  }
  const text = await req.text();
  if (Buffer.byteLength(text, "utf8") > cap) {
    return { error: jsonError("Request body exceeds the size limit.", 413) };
  }
  if (text.length === 0) {
    return { value: null };
  }
  try {
    return { value: JSON.parse(text) };
  } catch (_err) {
    return { error: jsonError("Invalid JSON body", 400) };
  }
}

const WEBHOOK_BODY_MAX_BYTES = 1 * 1024 * 1024;

async function readBodyWithCap(
  req: Request,
  cap: number
): Promise<{ text: string; error?: undefined } | { text?: undefined; error: Response }> {
  const advertised = req.headers.get("content-length");
  if (advertised !== null) {
    const n = Number(advertised);
    if (Number.isFinite(n) && n > cap) {
      return { error: jsonError("webhook body exceeds 1 MB cap", 413) };
    }
  }

  const stream = req.body;
  if (stream === null) {
    return { error: jsonError("missing request body", 400) };
  }

  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      total += value.byteLength;
      if (total > cap) {
        await reader.cancel().catch(() => undefined);
        return { error: jsonError("webhook body exceeds 1 MB cap", 413) };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const buf = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    buf.set(c, offset);
    offset += c.byteLength;
  }
  try {
    return { text: new TextDecoder("utf-8", { fatal: false }).decode(buf) };
  } catch (_err) {
    return { error: jsonError("invalid UTF-8 in request body", 400) };
  }
}
