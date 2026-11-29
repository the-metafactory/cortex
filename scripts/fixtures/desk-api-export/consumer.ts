import type { ConversationDetail, DeskApiRouteTypes, DeskView, TypedResponse } from "@the-metafactory/cortex/desk-api";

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
