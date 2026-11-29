import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Expect, SameShape } from "../../common/types/same-shape";
import type * as Server from "../../conversations/types";
import type * as Published from "../index";
import type { DeclaredReply } from "../route-types";

type Body<K extends keyof Published.DeskApiRouteTypes> = Published.DeskApiRouteTypes[K]["response"];
type Request<K extends keyof Published.DeskApiRouteTypes> = Published.DeskApiRouteTypes[K] extends { request: infer R } ? R : never;

type _ConversationMeta = Expect<SameShape<Published.ConversationMeta, Server.ConversationMeta>>;
type _ConversationDetail = Expect<SameShape<Published.ConversationDetail, Server.ConversationDetail>>;
type _ConversationEntry = Expect<SameShape<Published.ConversationEntry, Server.ConversationEntry>>;
type _SubmissionView = Expect<SameShape<Published.SubmissionView, Server.SubmissionView>>;
type _SourceView = Expect<SameShape<Published.SourceView, Server.SourceView>>;
type _ObjectRef = Expect<SameShape<Published.ObjectRef, Server.ObjectRef>>;
type _ModelChoices = Expect<SameShape<Published.ModelChoices, Server.ModelChoices>>;
type _CloudChoice = Expect<SameShape<Published.CloudChoice, Server.CloudChoice>>;
type _OverviewRow = Expect<SameShape<Published.OverviewRow, Server.OverviewRow>>;
type _OverviewPage = Expect<SameShape<Published.OverviewPage, Server.OverviewPage>>;
type _ExchangeLine = Expect<SameShape<Published.ExchangeLine, Server.ExchangeLine>>;
type _LinkedView = Expect<SameShape<Published.LinkedView, Server.LinkedView>>;
type _Organize = Expect<SameShape<Published.Organize, Server.Organize>>;
type _ConversationResponseUpdate = Expect<SameShape<Published.ConversationResponseUpdate, Server.ConversationResponseUpdate>>;
type _OperationRecord = Expect<SameShape<Published.OperationRecord, Server.OperationRecord>>;

type _AsksRequest = Expect<SameShape<Request<"POST /api/conversations/asks">, { text: string; area?: string; startId: string }>>;
type _Asks = Expect<SameShape<Body<"POST /api/conversations/asks">, { ok: true; conversation: Server.ConversationMeta }>>;
type _Detail = Expect<SameShape<Body<"GET /api/conversations/{id}">, Server.ConversationDetail & { ok: true; discord: NonNullable<Server.ConversationDetail["discord"]> }>>;
type _Entries = Expect<SameShape<Body<"GET /api/conversations/{id}/entries">, { ok: true; entries: Server.ConversationEntry[]; next?: string }>>;
type _InputsRequest = Expect<SameShape<Request<"POST /api/conversations/{id}/inputs">, { inputId: string; text: string; mode: "queue" | "steer"; transport: "web" }>>;
type _InputsResponse = Expect<SameShape<Body<"POST /api/conversations/{id}/inputs">, { ok: true; duplicate: boolean; submission: Server.SubmissionView }>>;
type _Overview = Expect<SameShape<Body<"GET /api/conversations/overview">, Server.OverviewPage & { ok: true }>>;
type _PatchRequest = Expect<SameShape<Request<"PATCH /api/conversations/{id}">, Server.Organize>>;
type _PatchResponse = Expect<SameShape<Body<"PATCH /api/conversations/{id}">, { ok: true; conversation: Server.ConversationMeta }>>;
type _Stream = Expect<SameShape<Body<"GET /api/conversations/{id}/stream">, Server.ConversationResponseUpdate>>;

type Accepted<K extends keyof Published.DeskApiRouteTypes, Value> = [DeclaredReply<K, Value>] extends [never] ? false : true;
type Rejected<K extends keyof Published.DeskApiRouteTypes, Value> = Accepted<K, Value> extends true ? false : true;

type DetailBody<Discord> = Omit<Body<"GET /api/conversations/{id}">, "discord"> & { discord: Discord };
type DetailSources<Sources> = Omit<DetailBody<{ available: false }>, "sources"> & { sources: Sources };

type _DetailAccepted = Expect<Accepted<"GET /api/conversations/{id}", DetailBody<{ available: false; reason: string }>>>;
type _DetailNestedExtraRejected = Expect<Rejected<"GET /api/conversations/{id}", DetailBody<{ available: false; reason: string; extra: true }>>>;
type _DetailEntryExtraRejected = Expect<Rejected<"POST /api/conversations/{id}/inputs", { ok: true; duplicate: false; submission: { inputId: string; submission: string; status: "queued"; extra: true } }>>;
type _DetailTopExtraRejected = Expect<Rejected<"GET /api/conversations/{id}", DetailBody<NonNullable<Server.ConversationDetail["discord"]>> & { extra: true }>>;
type _DetailSourceUnavailableAccepted = Expect<Accepted<"GET /api/conversations/{id}", DetailSources<{ ref: Server.ObjectRef; state: "unavailable"; reason: "unauthorized" }[]>>>;
type _DetailSourceUnavailableContextRejected = Expect<Rejected<"GET /api/conversations/{id}", DetailSources<{ ref: Server.ObjectRef; state: "unavailable"; reason: "unauthorized"; context: string }[]>>>;
type _EntryObjectDataAccepted = Expect<Accepted<"GET /api/conversations/{id}/entries", { ok: true; entries: { id: string; kind: string; data: { count: number } }[] }>>;

const PUBLISHED = [
  "ConversationMeta", "ConversationDetail", "ConversationEntry", "SubmissionView", "SourceView", "ObjectRef", "ModelChoices", "CloudChoice",
  "OverviewRow", "OverviewPage", "ExchangeLine", "LinkedView", "Organize", "ConversationResponseUpdate", "OperationRecord", "ConversationAskStart",
];

const ROUTES = [
  "POST /api/conversations/asks", "GET /api/conversations/{id}", "GET /api/conversations/{id}/entries", "POST /api/conversations/{id}/inputs",
  "GET /api/conversations/overview", "PATCH /api/conversations/{id}", "GET /api/conversations/{id}/stream",
];

describe("the published conversation answer types", () => {
  const dts = readFileSync(join(import.meta.dir, "../generated/desk-api.d.ts"), "utf8");

  test("the generated declaration exports every conversation answer type", () => {
    for (const name of PUBLISHED) expect(dts).toMatch(new RegExp(`export (interface|type) ${name}\\b`));
  });

  test("the generated declaration keys every conversation route", () => {
    const keys = dts.slice(dts.indexOf("export interface DeskApiRouteTypes"));
    for (const route of ROUTES) expect(keys).toContain(`"${route}"`);
  });
});
