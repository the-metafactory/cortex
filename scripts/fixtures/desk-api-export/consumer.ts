import type { ConversationDetail, DeskApiRouteTypes, DeskView, TypedResponse, WallReviewSchedule } from "@the-metafactory/cortex/desk-api";

type DeskResponse = DeskApiRouteTypes["GET /api/desk"]["response"];

export function itemCount(response: DeskResponse): number {
  return "items" in response ? (response as DeskView).items.length : 0;
}

export type Served = TypedResponse<DeskResponse>;

export function nextTaskCode(response: DeskApiRouteTypes["GET /api/desk/my-day"]["response"]): string {
  const { at, gap, next } = response.now;
  const timestamp: number = at;
  const reason: string = next.reason.code;
  return `${timestamp}:${gap.kind}:${reason}`;
}

export function conversationLabel(response: DeskApiRouteTypes["GET /api/conversations/{id}"]["response"]): string {
  const conversation: ConversationDetail["conversation"] = response.conversation;
  const entries: number = response.pending.length;
  return `${conversation.title}:${entries}:${response.discord.available}`;
}

export function askPayload(startId: string, text: string, area?: string): DeskApiRouteTypes["POST /api/conversations/asks"]["request"] {
  return area ? { startId, text, area } : { startId, text };
}

type DisplayRead = DeskApiRouteTypes["GET /api/desk/wall/v1/snapshot"];
type Change = DeskApiRouteTypes["GET /api/desk/wall/v1/changes"];

export function wallRefresh(frame: Change["frame"], response: DisplayRead["response"]): DisplayRead["selection"] {
  const view = response.strategy?.view ?? "portfolio";
  const selected: Change["selection"] = { view };
  return frame === "changed" ? selected : {};
}

export function displayOrigin(response: DeskApiRouteTypes["GET /api/desk/wall/v1/displays"]["response"]): string {
  return response.origin;
}

export function publishProject(catalog: DeskApiRouteTypes["GET /api/desk/wall/v1/catalog"]["response"]):
  DeskApiRouteTypes["POST /api/desk/wall/v1/catalog"]["request"] {
  return { expectedVersion: catalog.version, change: {
    op: "project", project: { id: "P1", title: "Example", lifecycle: "active", share: ["office"] },
  } };
}

type CatalogRead = DeskApiRouteTypes["GET /api/desk/wall/v1/catalog"]["response"];
type CatalogWrite = DeskApiRouteTypes["POST /api/desk/wall/v1/catalog"]["response"];

export function reviewFor(catalog: CatalogRead | CatalogWrite, id: string): WallReviewSchedule | undefined {
  return catalog.reviewSchedules?.find(schedule => schedule.id === id);
}

export function portfolioParent(catalog: CatalogRead, id: string): string | null | undefined {
  return catalog.portfolio?.projects.find(project => project.id === id)?.parent;
}
