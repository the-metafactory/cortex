import { sseResponse } from "./sse";
import { z } from "zod";
import type { DeskApiRouteKey, DeskApiRouteTypes, TypedResponse } from "../../../desk-api";
import type { DeclaredReply } from "../../../desk-api/route-types";
import type { ConversationResponse, ConversationResponseUpdate } from "../../../conversations/types";
import { ConfirmSchema, creationFor, ProposeSchema, ReviseSchema, type Actor } from "../../../conversations/creation";
import type { CodexAuth } from "../../../conversations/codex-auth";
import type { DiscordConversations } from "../../../conversations/discord";
import { ConversationError, type ConversationHost, type HostStatus } from "../../../conversations/host";
import { AttachmentUploadSchema, CreateConversationSchema, DraftSchema, InputRequestSchema, ObjectRefSchema, OrganizeSchema, OverviewQuerySchema } from "../../../conversations/types";
import { applyStudioOutcome, AskStartSchema, ImportSchema, startFromAsk, isImported, withStudio, importStudioSession, OutcomeSchema, sourceConversations, SourceQuerySchema, StartSchema, startFromSource, type StudioConversationDeps } from "./conversation-studio";
import { AskRefused } from "../desk/ask-reference";
import { checkRebindGuard, enforceMutationAuth, type MutationGuardContext } from "./mutation-guard";
import { DEFAULT_LOCAL_PRINCIPAL } from "./networks-admission";

export type ConversationAccess = (() => HostStatus | null) & { discord?: () => DiscordConversations | null; codexAuth?: () => CodexAuth | null };

export const reply = (status: number, body: object): Response => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
const answer = <K extends DeskApiRouteKey>(_route: K) => <Body extends DeskApiRouteTypes[K]["response"]>(status: number, body: Body & DeclaredReply<K, Body>): TypedResponse<DeskApiRouteTypes[K]["response"]> =>
  reply(status, body) as TypedResponse<DeskApiRouteTypes[K]["response"]>;
export const fail = (status: number, error: string): Response => reply(status, { ok: false, error });
const NO_SOURCES = (): Response => fail(503, "Conversation sources are not set up on this stack.");
const NO_DISCORD = "Discord threads are not set up for conversations on this stack.";
const AttachSchema = z.object({ retry: z.boolean().optional() }).strict();
const LinkSchema = z.object({ ref: ObjectRefSchema, acknowledge: z.literal("discord-history").optional() }).strict();
export const notAllowed = (allow: string): Response => new Response(null, { status: 405, headers: { Allow: allow } });
function decoded(value: string): string | null {
  try { return decodeURIComponent(value); }
  catch { return null; }
}
const PROPOSALS = /^\/api\/conversations\/([0-9a-f-]{36})\/proposals(?:\/([0-9a-f-]{36})(?:\/(confirm|check))?)?$/;
const GRANT = /^\/api\/conversations\/grants\/(grant-[0-9a-f]{32})$/;
const ITEM = /^\/api\/conversations\/([0-9a-f-]{36})(?:\/(inputs|entries|attachments|draft|outcome|discord|links|stream)(?:\/([^/]+))?)?$/;

export function importedSessions(access: ConversationAccess | undefined): (sessionId: string) => Promise<boolean> {
  return async sessionId => {
    const status = access?.();
    return status?.state === "ready" ? isImported(status.host, sessionId) : false;
  };
}

export function isStackPrincipal(principal: string, guard: MutationGuardContext): boolean {
  const who = principal.trim().toLowerCase();
  if (guard.principals.size > 0) return guard.principals.has(who);
  return who === (guard.localPrincipal ?? DEFAULT_LOCAL_PRINCIPAL).trim().toLowerCase();
}

const WEB_CREATE_KEY = "web-create:";
async function body(req: Request): Promise<unknown> {
  return req.json().catch(() => null);
}

export async function handleConversations(req: Request, url: URL, guard: MutationGuardContext, access: ConversationAccess | undefined, studio?: StudioConversationDeps): Promise<Response> {
  const rebind = checkRebindGuard(req, guard);
  if (rebind) return rebind;
  const auth = await enforceMutationAuth(req, guard);
  if (auth instanceof Response) return auth;
  if (!isStackPrincipal(auth.principal, guard)) return fail(403, "Only this stack's principal can read or write its conversations.");
  const status = access?.() ?? null;
  if (!status) return fail(503, "Conversations are not set up on this stack.");
  if (status.state === "unavailable") return fail(503, status.reason);
  const { host } = status;
  try {
    if (url.pathname === "/api/conversations") {
      if (req.method === "GET") return reply(200, { ok: true, conversations: await host.list() });
      if (req.method !== "POST") return notAllowed("GET, POST");
      const parsed = CreateConversationSchema.safeParse(await body(req));
      if (!parsed.success) return fail(400, "The conversation request is not valid.");
      const { requestId, ...request } = parsed.data;
      if (!requestId) return reply(201, { ok: true, conversation: await host.create(request, auth.principal) });
      const key = `${WEB_CREATE_KEY}${requestId}`;
      const known = (await host.keyed(WEB_CREATE_KEY)).has(requestId);
      return reply(known ? 200 : 201, { ok: true, conversation: await host.create(request, auth.principal, { key }) });
    }
    if (url.pathname === "/api/conversations/overview") {
      if (req.method !== "GET") return notAllowed("GET");
      const query = OverviewQuerySchema.safeParse(Object.fromEntries(url.searchParams));
      if (!query.success) return fail(400, "The overview query is not valid.");
      return answer("GET /api/conversations/overview")(200, { ok: true, ...(await host.overview(query.data)) });
    }
    if (url.pathname === "/api/conversations/source") {
      if (req.method !== "GET") return notAllowed("GET");
      const query = SourceQuerySchema.safeParse({ owner: url.searchParams.get("owner"), id: url.searchParams.get("id") });
      if (!query.success) return fail(400, "The source reference is not valid.");
      if (!studio) return NO_SOURCES();
      return reply(200, { ok: true, ...(await sourceConversations(host, studio, query.data)) });
    }
    if (url.pathname === "/api/conversations/asks") {
      if (req.method !== "POST") return notAllowed("POST");
      const parsed = AskStartSchema.safeParse(await body(req));
      if (!parsed.success) return fail(400, "The question is not valid.");
      return answer("POST /api/conversations/asks")(201, { ok: true, ...await startFromAsk(host, studio, parsed.data, auth.principal) });
    }
    if (url.pathname === "/api/conversations/starts" || url.pathname === "/api/conversations/imports") {
      if (req.method !== "POST") return notAllowed("POST");
      if (!studio) return NO_SOURCES();
      const raw = await body(req);
      if (url.pathname === "/api/conversations/starts") {
        const parsed = StartSchema.safeParse(raw);
        if (!parsed.success) return fail(400, "The start request is not valid.");
        return reply(201, { ok: true, conversation: await startFromSource(host, studio, parsed.data, auth.principal) });
      }
      const parsed = ImportSchema.safeParse(raw);
      if (!parsed.success) return fail(400, "The import request is not valid.");
      return reply(200, { ok: true, conversation: await importStudioSession(host, studio, parsed.data.sessionId, auth.principal) });
    }
    if (url.pathname.startsWith("/api/conversations/codex-auth")) return await handleCodexAuth(req, url, access?.codexAuth?.() ?? null);
    const discord = access?.discord?.() ?? null;
    if (url.pathname === "/api/conversations/discord/check") {
      if (req.method !== "POST") return notAllowed("POST");
      if (!discord) return fail(503, NO_DISCORD);
      const check = await discord.check();
      return reply(check.ok ? 200 : 503, { ok: check.ok, check });
    }
    const actor: Actor = { principal: auth.principal, transport: "web" };
    const creation = await handleCreation(req, url, host, actor);
    if (creation) return creation;
    const match = ITEM.exec(url.pathname);
    const id = match?.[1];
    if (!match || !id) return fail(404, "Unknown conversation route.");
    const [, , part, inputId] = match;
    if (!part) {
      if (req.method === "PATCH") {
        const parsed = OrganizeSchema.safeParse(await body(req));
        if (!parsed.success) return fail(400, "Send pinned and/or state (current or archived).");
        return answer("PATCH /api/conversations/{id}")(200, { ok: true, conversation: await host.organize(id, parsed.data) });
      }
      if (req.method !== "GET") return notAllowed("GET, PATCH");
      const detail = await withStudio(host, id, await host.detail(id));
      return answer("GET /api/conversations/{id}")(200, { ok: true, ...detail, discord: discord ? await discord.state(id) : { available: false, reason: NO_DISCORD } });
    }
    if (part === "stream") {
      if (req.method !== "GET" || inputId) return notAllowed("GET");
      return await responseStream(host, id, req.signal);
    }
    if (part === "links") {
      if (req.method !== "POST" || inputId) return notAllowed("POST");
      const parsed = LinkSchema.safeParse(await body(req));
      if (!parsed.success) return fail(400, "The link request is not valid.");
      try {
        const conversation = await host.link(id, parsed.data.ref, parsed.data.acknowledge === "discord-history");
        await discord?.sync(id).catch((error: unknown) => { console.error(`conversations: Discord projection after linking ${id} failed: ${error instanceof Error ? error.message : String(error)}`); });
        return reply(200, { ok: true, conversation });
      } catch (error) {
        if (error instanceof ConversationError && error.code === "discord-history") return reply(409, { ok: false, error: error.message, notice: error.code });
        throw error;
      }
    }
    if (part === "discord") {
      if (req.method === "GET" && !inputId) {
        if (!discord) return fail(503, NO_DISCORD);
        return reply(200, { ok: true, discord: await discord.state(id), deliveries: await discord.deliveries(id) });
      }
      if (req.method !== "POST" || inputId) return notAllowed("GET, POST");
      if (!discord) return fail(503, NO_DISCORD);
      const parsed = AttachSchema.safeParse((await body(req)) ?? {});
      if (!parsed.success) return fail(400, "The Discord request is not valid.");
      const conversation = await discord.attach(id, parsed.data.retry === true);
      return reply(200, { ok: true, conversation, discord: await discord.state(id) });
    }
    if (part === "draft") {
      if (req.method !== "PUT" || inputId) return notAllowed("PUT");
      const parsed = DraftSchema.safeParse(await body(req));
      if (!parsed.success) return fail(400, "The draft is not valid.");
      await host.saveDraft(id, parsed.data.text);
      return reply(200, { ok: true });
    }
    if (part === "outcome") {
      if (req.method !== "POST" || inputId) return notAllowed("POST");
      if (!studio) return NO_SOURCES();
      const parsed = OutcomeSchema.safeParse(await body(req));
      if (!parsed.success) return fail(400, "The outcome is not valid.");
      const operation = await applyStudioOutcome(host, studio, id, parsed.data);
      return reply(operation.state === "created" ? 200 : operation.state === "failed" ? 409 : 202, { ok: operation.state === "created", operation, ...(operation.state === "failed" ? { error: operation.history.at(-1)?.detail ?? "The outcome was not saved." } : {}) });
    }
    if (part === "entries") {
      if (req.method !== "GET") return notAllowed("GET");
      if (inputId) {
        if (!/^[1-9][0-9]*$/.test(inputId)) return fail(400, "The entry ID must be a positive safe integer.");
        if ((await host.principalOf(id)).trim().toLowerCase() !== auth.principal.trim().toLowerCase()) return fail(404, "No such retained entry exists in this conversation.");
        const entry = await host.entry(id, Number(inputId));
        return entry ? reply(200, { ok: true, entry }) : fail(404, "No such retained entry exists in this conversation.");
      }
      const limit = Number(url.searchParams.get("limit") ?? "100");
      if (!Number.isInteger(limit) || limit < 1 || limit > 500) return fail(400, "The limit must be between 1 and 500.");
      return answer("GET /api/conversations/{id}/entries")(200, { ok: true, ...(await host.entries(id, limit, url.searchParams.get("cursor") ?? undefined)) });
    }
    if (part === "attachments") {
      if (req.method !== "POST" || inputId) return notAllowed("POST");
      const parsed = AttachmentUploadSchema.safeParse(await body(req));
      if (!parsed.success) return fail(400, "The attachment is not valid.");
      return reply(201, { ok: true, attachment: await host.storeAttachment(id, parsed.data) });
    }
    if (inputId) {
      if (req.method !== "GET") return notAllowed("GET");
      const key = decoded(inputId);
      if (key === null) return fail(400, "The input id is not valid.");
      return reply(200, { ok: true, submission: await host.input(id, key) });
    }
    if (req.method !== "POST") return notAllowed("POST");
    const parsed = InputRequestSchema.safeParse(await body(req));
    if (!parsed.success) return fail(400, "The input request is not valid.");
    if (parsed.data.transport !== "web") return fail(400, "This route carries web input only.");
    const result = await host.submit(id, parsed.data);
    return answer("POST /api/conversations/{id}/inputs")(result.duplicate ? 200 : 202, { ok: true, ...result });
  } catch (error) {
    if (error instanceof AskRefused) return reply(error.status, error.body());
    if (error instanceof ConversationError) return fail(error.status, error.message);
    console.error(`conversations: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
    return fail(500, "The conversation store failed this request. Nothing further was changed.");
  }
}

async function handleCreation(req: Request, url: URL, host: ConversationHost, actor: Actor): Promise<Response | null> {
  const creation = creationFor(host);
  if (url.pathname === "/api/conversations/capabilities") {
    if (req.method !== "GET") return notAllowed("GET");
    return reply(200, { ok: true, types: creation.capabilities() });
  }
  if (url.pathname === "/api/conversations/grants") {
    if (req.method !== "GET") return notAllowed("GET");
    return reply(200, { ok: true, grants: await creation.grants(actor.principal) });
  }
  const grant = GRANT.exec(url.pathname);
  if (grant?.[1]) {
    if (req.method !== "DELETE") return notAllowed("DELETE");
    return reply(200, { ok: true, grant: await creation.revoke(grant[1], actor) });
  }
  const match = PROPOSALS.exec(url.pathname);
  const id = match?.[1];
  if (!match || !id) return null;
  const [, , proposalId, action] = match;
  if (!proposalId) {
    if (req.method === "GET") return reply(200, { ok: true, ...(await creation.list(id, actor)) });
    if (req.method !== "POST") return notAllowed("GET, POST");
    const parsed = ProposeSchema.safeParse(await body(req));
    if (!parsed.success) return fail(400, "The proposal is not valid.");
    const made = await creation.propose(id, parsed.data, actor);
    return reply(made.duplicate ? 200 : 201, { ok: true, proposal: made.view });
  }
  if (!action) {
    if (req.method !== "PATCH") return notAllowed("PATCH");
    const parsed = ReviseSchema.safeParse(await body(req));
    if (!parsed.success) return fail(400, "The proposal change is not valid.");
    return reply(200, { ok: true, proposal: await creation.revise(id, proposalId, parsed.data, actor) });
  }
  if (req.method !== "POST") return notAllowed("POST");
  if (action === "check") return reply(200, { ok: true, proposal: await creation.check(id, proposalId, actor) });
  const parsed = ConfirmSchema.safeParse(await body(req));
  if (!parsed.success) return fail(400, "The confirmation is not valid.");
  const view = await creation.confirm(id, proposalId, parsed.data, actor);
  const status = view.feedback === "created" ? 200 : view.feedback === "failed" ? 409 : 202;
  return reply(status, { ok: view.feedback === "created", proposal: view, ...(view.feedback === "failed" ? { error: view.operation?.history.at(-1)?.detail ?? "The owner refused it." } : {}) });
}

async function responseStream(host: ConversationHost, id: string, signal: AbortSignal): Promise<Response> {
  await host.meta(id);
  return sseResponse(signal, async (send, close) => {
    let previous: ConversationResponse | undefined;
    return host.watchResponse(id, async response => {
      const sameText = previous?.text === response.text && previous.generation === response.generation;
      if (previous && sameText && previous.working === response.working && response.entries.length === 0) return;
      const update: ConversationResponseUpdate = { cursor: response.cursor, generation: response.generation, working: response.working, ...(response.entries.length ? { entries: response.entries } : {}) };
      if (!previous || !sameText) {
        if (previous?.generation === response.generation && typeof previous.text === "string" && typeof response.text === "string" && response.text.startsWith(previous.text)) update.append = response.text.slice(previous.text.length);
        else update.text = response.text;
      }
      previous = response;
      await send(`event: response\ndata: ${JSON.stringify(update)}\n\n`);
    }, close);
  });
}

const LoginInputSchema = z.object({ id: z.string().min(1).max(64), answer: z.string().min(1).max(4096) }).strict();
const LoginCancelSchema = z.object({ id: z.string().min(1).max(64) }).strict();
const NO_CODEX_AUTH = "Codex sign-in is not set up on this stack.";

async function handleCodexAuth(req: Request, url: URL, auth: CodexAuth | null): Promise<Response> {
  if (!auth) return fail(503, NO_CODEX_AUTH);
  const route = url.pathname.slice("/api/conversations/codex-auth".length);
  if (route === "") {
    if (req.method !== "GET") return notAllowed("GET");
    return reply(200, { ok: true, login: auth.loginState() });
  }
  if (route === "/refresh") {
    if (req.method !== "POST") return notAllowed("POST");
    const outcome = await auth.refresh(req.signal);
    return reply(200, outcome.ok ? { ok: true, refreshed: true } : { ok: true, refreshed: false, reason: outcome.reason });
  }
  if (route === "/login") {
    if (req.method === "GET") return reply(200, { ok: true, login: auth.loginState() });
    if (req.method !== "POST") return notAllowed("GET, POST");
    return reply(200, { ok: true, login: auth.startLogin() });
  }
  if (route === "/login/input") {
    if (req.method !== "POST") return notAllowed("POST");
    const parsed = LoginInputSchema.safeParse(await body(req));
    if (!parsed.success) return fail(400, "Send the sign-in id and the answer.");
    const login = auth.answer(parsed.data.id, parsed.data.answer);
    return login ? reply(200, { ok: true, login }) : fail(409, "The sign-in is not waiting for an answer.");
  }
  if (route === "/login/cancel") {
    if (req.method !== "POST") return notAllowed("POST");
    const parsed = LoginCancelSchema.safeParse(await body(req));
    if (!parsed.success) return fail(400, "Send the sign-in id.");
    const login = auth.cancel(parsed.data.id);
    return login ? reply(200, { ok: true, login }) : fail(404, "There is no such sign-in.");
  }
  return fail(404, "Unknown conversation route.");
}
