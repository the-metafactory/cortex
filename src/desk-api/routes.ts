export const DESK_ATTENTION_PATH = "/api/desk/attention";
export const DESK_OUTCOME_TREND_PATH = "/api/desk/portfolio/outcomes/trend";
export const DESK_OUTCOMES_PATH = "/api/desk/portfolio/outcomes";
export const DESK_PORTFOLIO_PLAN_PATH = "/api/desk/portfolio/plan";
export const DESK_DISCOVERY_PATH = "/api/desk/portfolio/discovery";
export const DESK_PROJECTS_PATH = "/api/desk/portfolio/projects";
export const wallRoutes = {
  catalog: "/api/desk/wall/v1/catalog",
  displays: "/api/desk/wall/v1/displays",
  session: "/api/desk/wall/v1/session",
  pair: "/api/desk/wall/v1/pair",
  capabilities: "/api/desk/wall/v1/capabilities",
  snapshot: "/api/desk/wall/v1/snapshot",
  changes: "/api/desk/wall/v1/changes",
  layouts: "/api/desk/wall/v1/layouts",
} as const;

export const DESK_MAIL_DETAIL_PATH = "/api/desk/mail/detail"; // glossary-ignore: path

export const DESK_PLACEMENT_PATH = "/api/desk/placement";
export const DESK_LIVE_WORK_PATH = "/api/desk/live-work";

type DeskApiMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

interface DeskApiRoute {
  readonly method: DeskApiMethod;
  readonly path: string;
}

const route = (method: DeskApiMethod, ...paths: string[]): DeskApiRoute[] => paths.map((path) => ({ method, path }));

/** The Desk routes an external UI may rely on; `{name}` marks a parameter of the URL. A removal needs a major bump of DESK_API_VERSION, an addition a minor one. */
export const DESK_API_ROUTES: readonly DeskApiRoute[] = [
  ...route("GET", "/api/desk", "/api/desk/contract", DESK_LIVE_WORK_PATH, DESK_PLACEMENT_PATH, "/api/desk/search", "/api/desk/studio", "/api/desk/studio/relations", "/api/desk/outline/history", "/api/desk/flows", "/api/desk/flows/card", "/api/desk/flows/{name}", "/api/desk/graph-surfaces/destinations", "/api/desk/graph-surfaces/node", "/api/desk/balance-surfaces/destinations", "/api/desk/balance-surfaces/task", "/api/desk/balance/destinations", "/api/desk/graph-repositories", "/api/desk/graph-repositories/{ref}/nodes", "/api/desk/routine-history", "/api/desk/routine-log", "/api/desk/routine-occurrences", "/api/desk/routine-removal", "/api/vigil/subjects"),
  ...route("GET", "/api/desk/week/preview", "/api/desk/evening", "/api/desk/follow", "/api/desk/my-day", "/api/desk/calendars", "/api/desk/vips", "/api/desk/unimportant", "/api/desk/mail/rules", "/api/desk/mail/dmarc", "/api/desk/corrections", "/api/desk/interruptions", "/api/desk/meeting-brief", "/api/desk/routine-display", "/api/desk/routine-editor", "/api/desk/routine-lifecycle", "/api/desk/routine-schedule", "/api/desk/connections", "/api/desk/drafts", "/api/desk/drafts/{id}", "/api/desk/drafts/{id}/details"),
  ...route("GET", DESK_OUTCOMES_PATH, DESK_OUTCOME_TREND_PATH, DESK_PORTFOLIO_PLAN_PATH, wallRoutes.catalog, wallRoutes.displays, wallRoutes.session, wallRoutes.capabilities, wallRoutes.snapshot, wallRoutes.changes),
  ...route("POST", "/api/desk/evening", "/api/desk/follow", DESK_ATTENTION_PATH, DESK_OUTCOMES_PATH, DESK_OUTCOME_TREND_PATH, DESK_PORTFOLIO_PLAN_PATH, DESK_DISCOVERY_PATH, DESK_PROJECTS_PATH, wallRoutes.layouts, wallRoutes.catalog, wallRoutes.displays, wallRoutes.pair, "/api/desk/plan", "/api/desk/my-day", "/api/desk/action", "/api/desk/adapter", "/api/desk/autonomy", "/api/desk/vips", "/api/desk/unimportant", "/api/desk/mail", DESK_MAIL_DETAIL_PATH, "/api/desk/items/defer", "/api/desk/card-blocks", "/api/desk/mail/round", "/api/desk/task-handoff", "/api/desk/links", "/api/desk/meeting-brief", "/api/desk/meeting-brief/previous", "/api/desk/mail/rules", "/api/desk/mail/dmarc", "/api/desk/corrections", "/api/desk/interruptions", "/api/desk/interruptions/feedback", "/api/desk/ask", "/api/desk/capture/undo", "/api/desk/create", "/api/desk/routines", "/api/desk/routine-capability", "/api/desk/routine-display", "/api/desk/routine-editor", "/api/desk/routine-lifecycle", "/api/desk/routine-schedule", "/api/desk/voice/speak", "/api/desk/voice/transcribe", "/api/desk/notes/done", "/api/desk/goal", "/api/desk/ruling", "/api/desk/studio/act", "/api/desk/studio/look", "/api/desk/studio/session", "/api/desk/outline/ask", "/api/desk/balance/read", "/api/desk/connections", "/api/desk/connections/{id}/provision", "/api/desk/connections/{id}/enable", "/api/desk/connections/{id}/disable", "/api/desk/drafts", "/api/desk/drafts/{id}/references", "/api/desk/drafts/{id}/destination", "/api/desk/drafts/{id}/refresh", "/api/desk/drafts/{id}/confirm"),
  ...route("PATCH", "/api/desk/calendars", "/api/desk/drafts/{id}"),
  ...route("GET", "/api/desk/studio/{thread}/draft", "/api/desk/studio/{thread}/draft/snapshots", "/api/desk/studio/{thread}/draft/snapshots/{snapshot}"),
  ...route("PUT", "/api/desk/studio/{thread}/draft"),
  ...route("PUT", "/api/desk/graph-repositories/{ref}"),
  ...route("DELETE", "/api/desk/vips", "/api/desk/unimportant", "/api/desk/corrections"),

  ...route("GET", "/api/conversations", "/api/conversations/overview", "/api/conversations/source", "/api/conversations/capabilities", "/api/conversations/grants", "/api/conversations/{id}", "/api/conversations/{id}/stream", "/api/conversations/{id}/discord", "/api/conversations/{id}/entries", "/api/conversations/{id}/entries/{entryId}", "/api/conversations/{id}/inputs/{inputId}", "/api/conversations/{id}/proposals"),
  ...route("POST", "/api/conversations", "/api/conversations/asks", "/api/conversations/starts", "/api/conversations/imports", "/api/conversations/{id}/inputs", "/api/conversations/{id}/links", "/api/conversations/{id}/discord", "/api/conversations/{id}/outcome", "/api/conversations/{id}/attachments", "/api/conversations/{id}/proposals", "/api/conversations/{id}/proposals/{proposalId}/check", "/api/conversations/{id}/proposals/{proposalId}/confirm"),
  ...route("PATCH", "/api/conversations/{id}", "/api/conversations/{id}/proposals/{proposalId}"),
  ...route("PUT", "/api/conversations/{id}/draft"),
  ...route("DELETE", "/api/conversations/grants/{grantId}"),
];
