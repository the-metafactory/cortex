import type { WeekPreview, EveningRequest, EveningReview, EveningReceipt, FollowRequest, FollowPreview, FollowReceipt, AttentionRequest, AttentionResponse, OutcomeTrendRequest, OutcomeTrendWorkspace, OutcomeRequest, OutcomeWorkspace, PortfolioPlanRequest, PortfolioPlanResponse, PortfolioDiscoveryRequest, PortfolioDiscoveryResponse, WallApproval, WallAudience, StrategicEdit, StrategicResult, WallCatalog, WallCatalogEdit, WallCommand, WallDisplays, WallSelection, WallSignal, WallSnapshot, WallLayoutRequest, WallLayoutResponse, AskReferenceView, AskRefusal, ConversationAskStart, ConversationDetail, ConversationDiscord, ConversationEntry, ConversationMeta, ConversationResponseUpdate, DeskStudioDraftResponse, DeskStudioDraftSnapshotResponse, DeskStudioDraftSnapshotsResponse, DeskStudioDraftWrite, DeskStudioResponse, DeskView, LiveWorkSnapshot, MyDayResponse, DeskMailDetailRequest, DeskMailDetailResponse, Organize, OverviewPage, PlacementSnapshot, StudioLookResponse, SubmissionView } from "./wire";

declare const BODY: unique symbol;

/** A `Response` that carries the JSON body type it was built from, so a handler that declares it as its return type cannot send another shape. */
export interface TypedResponse<Body> extends Response {
  readonly [BODY]: Body;
}

type PublishedKeys<Published> = Published extends unknown ? keyof Published : never;
type PublishedValue<Published, K extends PropertyKey> = Published extends unknown ? (K extends keyof Published ? Published[K] : never) : never;
type PublishedElement<Published> = Published extends readonly (infer Element)[] ? Element : never;

type CoveringMembers<Value, Published> = Published extends unknown ? (Value extends Published ? Published : never) : never;

type UndeclaredFields<Value, Published> =
  Value extends readonly unknown[]
    ? Undeclared<Value[number], PublishedElement<Published>>
    : Value extends object
      ? { [K in keyof Value]-?: K extends PublishedKeys<Published> ? Undeclared<Value[K], PublishedValue<Published, K>> : K }[keyof Value]
      : never;

type Undeclared<Value, Published> =
  unknown extends Published
    ? never
    : Value extends unknown
      ? UndeclaredFields<Value, [CoveringMembers<Value, Published>] extends [never] ? Published : CoveringMembers<Value, Published>>
      : never;

/** `Body` when the route's published reply declares every field it carries at any depth, `never` when it does not. */
export type DeclaredReply<K extends DeskApiRouteKey, Body> =
  Body extends DeskApiRouteTypes[K]["response"]
    ? [Undeclared<Body, DeskApiRouteTypes[K]["response"]>] extends [never] ? Body : never
    : never;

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

export interface ConversationAskResponse extends ConversationWrittenResponse {
  reference?: AskReferenceView;
}

/** The request and response types of the pinned Desk routes, keyed `METHOD /path` as in DESK_API_ROUTES. */
export interface DeskApiRouteTypes {
  "POST /api/desk/attention": { request: AttentionRequest; response: AttentionResponse };
  "GET /api/desk/portfolio/outcomes/trend": { response: OutcomeTrendWorkspace };
  "POST /api/desk/portfolio/outcomes/trend": { request: OutcomeTrendRequest; response: OutcomeTrendWorkspace };
  "GET /api/desk/portfolio/outcomes": { response: OutcomeWorkspace };
  "POST /api/desk/portfolio/outcomes": { request: OutcomeRequest; response: OutcomeWorkspace };
  "GET /api/desk/portfolio/plan": { response: PortfolioPlanResponse };
  "POST /api/desk/portfolio/plan": { request: PortfolioPlanRequest; response: PortfolioPlanResponse };
  "POST /api/desk/portfolio/discovery": { request: PortfolioDiscoveryRequest; response: PortfolioDiscoveryResponse };
  "POST /api/desk/portfolio/projects": { request: StrategicEdit; response: StrategicResult };
  "GET /api/desk/wall/v1/catalog": { response: WallCatalog };
  "POST /api/desk/wall/v1/catalog": { request: WallCatalogEdit; response: WallCatalog };
  "GET /api/desk/wall/v1/displays": { response: WallDisplays };
  "POST /api/desk/wall/v1/displays": { request: WallCommand; response: WallApproval };
  "POST /api/desk/wall/v1/pair": { request: { challenge: string }; response: never; status: 204 };
  "GET /api/desk/wall/v1/session": { response: { audience: WallAudience; expiresAt?: number } };
  "GET /api/desk/wall/v1/capabilities": { response: { version: 1 } };
  "GET /api/desk/wall/v1/snapshot": { selection: WallSelection; response: WallSnapshot };
  "GET /api/desk/wall/v1/changes": { selection: WallSelection; response: never; frame: WallSignal };
  "POST /api/desk/wall/v1/layouts": { request: WallLayoutRequest; response: WallLayoutResponse };
  "POST /api/desk/mail/detail": { request: DeskMailDetailRequest; response: DeskMailDetailResponse };
  "GET /api/desk": { response: DeskView | DeskDisabled };
  "GET /api/desk/live-work": { response: LiveWorkSnapshot };
  "GET /api/desk/placement": { response: PlacementSnapshot };
  "GET /api/desk/studio": { response: DeskStudioResponse };
  "POST /api/desk/studio/look": { response: StudioLookResponse };
  "GET /api/desk/studio/{thread}/draft": { response: DeskStudioDraftResponse };
  "GET /api/desk/studio/{thread}/draft/snapshots": { response: DeskStudioDraftSnapshotsResponse };
  "GET /api/desk/studio/{thread}/draft/snapshots/{snapshot}": { response: DeskStudioDraftSnapshotResponse };
  "PUT /api/desk/studio/{thread}/draft": { request: DeskStudioDraftWrite; response: DeskStudioDraftResponse };
  "GET /api/desk/week/preview": { response: WeekPreview };
  "GET /api/desk/evening": { response: EveningReview };
  "POST /api/desk/evening": { request: EveningRequest; response: EveningReceipt };
  "GET /api/desk/follow": { response: { receipts: FollowReceipt[] } };
  "POST /api/desk/follow": { request: FollowRequest; response: { preview: FollowPreview } | { receipt: FollowReceipt } };
  "GET /api/desk/my-day": { response: MyDayResponse };
  "POST /api/conversations/asks": { request: ConversationAskStart; response: ConversationAskResponse | AskRefusal };
  "GET /api/conversations/{id}": { response: ConversationDetail & { ok: true; discord: ConversationDiscord } };
  "GET /api/conversations/{id}/entries": { response: ConversationEntriesResponse };
  "POST /api/conversations/{id}/inputs": { request: ConversationInputRequest; response: ConversationInputResponse };
  "GET /api/conversations/overview": { response: OverviewPage & { ok: true } };
  "PATCH /api/conversations/{id}": { request: Organize; response: ConversationWrittenResponse };
  "GET /api/conversations/{id}/stream": { response: ConversationResponseUpdate };
}

export type DeskApiRouteKey = keyof DeskApiRouteTypes;
