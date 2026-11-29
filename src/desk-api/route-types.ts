import type { ConversationAskStart, ConversationDetail, ConversationDiscord, ConversationEntry, ConversationMeta, ConversationResponseUpdate, DeskStudioDraftResponse, DeskStudioDraftSnapshotResponse, DeskStudioDraftSnapshotsResponse, DeskStudioDraftWrite, DeskStudioResponse, DeskView, MyDayResponse, Organize, OverviewPage, StudioLookResponse, SubmissionView } from "./wire";

declare const BODY: unique symbol;

/** A `Response` that carries the JSON body type it was built from, so a handler that declares it as its return type cannot send another shape. */
export interface TypedResponse<Body> extends Response {
  readonly [BODY]: Body;
}

export interface DeskDisabled {
  enabled: false;
}

export interface DeskErrorBody {
  error: string;
}

export interface ConversationInputRequest {
  inputId: string;
  text: string;
  mode: "queue" | "steer";
  transport: "web";
}

export interface ConversationInputResponse {
  ok: true;
  duplicate: boolean;
  submission: SubmissionView;
}

export interface ConversationEntriesResponse {
  ok: true;
  entries: ConversationEntry[];
  next?: string;
}

export interface ConversationWrittenResponse {
  ok: true;
  conversation: ConversationMeta;
}

/** The request and response types of the pinned Desk routes, keyed `METHOD /path` as in DESK_API_ROUTES. */
export interface DeskApiRouteTypes {
  "GET /api/desk": { response: DeskView | DeskDisabled };
  "GET /api/desk/studio": { response: DeskStudioResponse };
  "POST /api/desk/studio/look": { response: StudioLookResponse };
  "GET /api/desk/studio/{thread}/draft": { response: DeskStudioDraftResponse };
  "GET /api/desk/studio/{thread}/draft/snapshots": { response: DeskStudioDraftSnapshotsResponse };
  "GET /api/desk/studio/{thread}/draft/snapshots/{snapshot}": { response: DeskStudioDraftSnapshotResponse };
  "PUT /api/desk/studio/{thread}/draft": { request: DeskStudioDraftWrite; response: DeskStudioDraftResponse };
  "GET /api/desk/my-day": { response: MyDayResponse };
  "POST /api/conversations/asks": { request: ConversationAskStart; response: ConversationWrittenResponse };
  "GET /api/conversations/{id}": { response: ConversationDetail & { ok: true; discord: ConversationDiscord } };
  "GET /api/conversations/{id}/entries": { response: ConversationEntriesResponse };
  "POST /api/conversations/{id}/inputs": { request: ConversationInputRequest; response: ConversationInputResponse };
  "GET /api/conversations/overview": { response: OverviewPage & { ok: true } };
  "PATCH /api/conversations/{id}": { request: Organize; response: ConversationWrittenResponse };
  "GET /api/conversations/{id}/stream": { response: ConversationResponseUpdate };
}

export type DeskApiRouteKey = keyof DeskApiRouteTypes;
