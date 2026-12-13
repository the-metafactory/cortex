import { z } from "zod";
import type { Database } from "bun:sqlite";
import { credentialPattern, wallCommand, wallConfig, WallRegistry } from "../desk/wall-registry";
import { stackPrincipalOf } from "./desk-connections";
import type { MutationGuardContext } from "./mutation-guard";
import { wallRoutes } from "./wall-routes";
import { DESK_API_VERSION } from "../../../desk-api";
import type { Server } from "bun";
import { realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { selectionOf, WallRead, type WallSources } from "../desk/wall-snapshot";
import { visibleDigest, wallChanges, type WallSubscription } from "./wall-changes";

const cookieName = "__Host-cortex-wall";
const displayCookie = new RegExp(`^${cookieName}=(${credentialPattern})$`);
const cookieAssignment = new RegExp(`(?:^|[;,]\\s*)${cookieName}\\s*=`);
const embeddedCredential = new RegExp(`(?:^|[^\\w-])${credentialPattern}(?![\\w-])`);
const pairing = z.strictObject({ challenge: z.string().regex(/^[\w-]{22}$/) });
const headers = {
  "X-Desk-Api-Version": DESK_API_VERSION,
  "Cache-Control": "no-store",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Content-Security-Policy": "default-src 'none'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};
const denied = (status = 403) => new Response(null, { status, headers });

export function displayRequest(req: Request, enabled: boolean, shell: boolean) {
  const cookie = req.headers.get("cookie") ?? "";
  if (cookieAssignment.test(cookie) || embeddedCredential.test(cookie) ||
      embeddedCredential.test(req.headers.get("authorization") ?? "")) return true;
  const site = req.headers.get("sec-fetch-site");
  if (enabled && (site === "cross-site" || site === "same-site")) {
    const link = shell && req.method === "GET" && req.headers.get("sec-fetch-dest") === "document" &&
      req.headers.get("sec-fetch-mode") === "navigate" && req.headers.has("referer");
    if (!link) return true;
  }
  return ["host", "origin", "referer"].some(key => /^(?:https?:\/\/)?wall-\d+\.localhost(?:[.:/]|$)/i.test(req.headers.get(key) ?? ""));
}

async function input(req: Request, limit = 4096) {
  if (req.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json") return null;
  if (Number(req.headers.get("content-length")) > limit) return null;
  try {
    return await req.json() as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

export function layoutInput(req: Request) {
  if (!req.headers.has("content-length")) return null;
  return input(req, 65536);
}

export async function manageDisplays(req: Request, guard: MutationGuardContext, listener?: ReturnType<typeof startWall>, layouts?: unknown) {
  const wall = listener?.registry;
  if (!wall) return denied(404);
  if (guard.principals.size !== 1) return denied();
  const who = await stackPrincipalOf(req, guard, "Only the stack principal may manage displays.");
  if (who instanceof Response) return who;
  if (new URL(req.url).search) return denied(400);
  if (new URL(req.url).pathname === wallRoutes.layouts) {
    if (req.method !== "POST") return denied(405);
    const result = wall.manageLayouts(layouts);
    return result.status === 200 ? Response.json(result.body, { headers }) : denied(result.status);
  }
  if (req.method === "GET") return Response.json({ origin: listener.origin, displays: wall.list() }, { headers });
  if (req.method !== "POST") return denied(405);
  const parsed = wallCommand.safeParse(await input(req));
  if (!parsed.success) return denied(400);
  const result = wall.manage(parsed.data);
  return result ? Response.json(result, { headers }) : denied();
}

function presentationHost(port: number) {
  return `wall-${port}.localhost${port === 80 ? "" : ":" + String(port)}`;
}

const assets = new Map([
  ["/", "wall.html"], ["/wall.html", "wall.html"], ["/wall.js", "wall.js"], ["/wall.css", "wall.css"],
]);

interface Presentation extends WallSources {
  uiDirectory?: string;
  maxClients?: number;
}

async function asset(directory: string, name: string, host: string) {
  const path = join(directory, name);
  try {
    if (await realpath(path) !== path || !(await stat(path)).isFile()) return denied(404);
    return new Response(Bun.file(path), { headers: {
      ...headers,
      "Cross-Origin-Opener-Policy": "same-origin",
      "Content-Security-Policy": headers["Content-Security-Policy"].replace("connect-src 'self'",
        "script-src 'self'; style-src 'self'; worker-src 'none'; connect-src 'self' ws://" + host),
    } });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return denied(404);
    throw error;
  }
}

async function present(req: Request, server: Server<WallSubscription>, host: string, registry: WallRegistry,
  db: Database, options: Presentation) {
  const url = new URL(req.url);
  const origin = req.headers.get("origin");
  const site = req.headers.get("sec-fetch-site");
  const snapshot = url.pathname === wallRoutes.snapshot;
  const socket = url.pathname === wallRoutes.changes;
  const landing = url.pathname === "/" && req.method === "GET" && req.headers.get("sec-fetch-mode") === "navigate" &&
    req.headers.get("sec-fetch-dest") === "document" && req.headers.get("sec-fetch-user") === "?1";
  if (req.headers.get("host") !== host || (url.search && !snapshot && !socket) || req.headers.has("authorization") ||
      req.headers.has("cf-access-jwt-assertion") || req.headers.has("cf-access-authenticated-user-email") ||
      (origin !== null && origin !== "http://" + host) ||
      (site !== null && site !== "none" && site !== "same-origin" && !landing)) return denied();
  const cookie = req.headers.get("cookie");
  const credential = cookie?.match(displayCookie)?.[1];
  if (cookie !== null && !credential) return denied(401);
  if (url.pathname === wallRoutes.pair && req.method === "POST") {
    if (!origin) return denied();
    const parsed = pairing.safeParse(await input(req));
    if (!parsed.success) return denied(400);
    const result = registry.pair(parsed.data.challenge);
    if (!result) return denied();
    const set = `${cookieName}=${result.credential}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${result.maxAge}`;
    return new Response(null, { status: 204, headers: { ...headers, "Set-Cookie": set } });
  }
  if (req.method !== "GET") return denied(404);
  const name = assets.get(url.pathname);
  if (name && options.uiDirectory) return asset(options.uiDirectory, name, host);
  if (url.pathname === wallRoutes.capabilities) return Response.json({ version: 1 }, { headers });
  if (socket || snapshot) {
    if (socket && (!origin || req.headers.get("upgrade")?.toLowerCase() !== "websocket")) return denied();
    const portfolio = socket ? url.searchParams.get("portfolio") === "1" && url.searchParams.getAll("portfolio").length === 1
      : req.headers.get("X-Desk-Portfolio") === "1";
    if (socket && portfolio) url.searchParams.delete("portfolio");
    const selection = selectionOf(url);
    if (!selection) return denied(400);
    const limit = options.maxClients && options.maxClients > 0 ? options.maxClients : 32;
    if (server.pendingRequests > limit || (socket && server.pendingWebSockets >= limit)) return denied(429);
    const read = new WallRead(registry, credential);
    req.signal.addEventListener("abort", read.stop, { once: true });
    let upgraded = false;
    try {
      const body = await read.snapshot(db, options, selection, portfolio);
      if (!read.valid()) return denied(401);
      if (!body) return denied(503);
      if (!socket) return Response.json(body, { headers });
      const data = { read, credential, selection, portfolio, digest: visibleDigest(body) };
      if (server.pendingWebSockets >= limit) return denied(429);
      upgraded = server.upgrade(req, { data, headers });
      return upgraded ? undefined : denied(400);
    } catch (error) {
      if (read.signal.aborted) return denied(401);
      throw error;
    } finally {
      req.signal.removeEventListener("abort", read.stop);
      if (!upgraded) read.stop();
    }
  }
  if (url.pathname !== wallRoutes.session) return denied(404);
  if (!credential) return Response.json({ audience: "public" }, { headers });
  const authority = registry.resolve(credential);
  if (!authority) return denied(401);
  return Response.json({ audience: authority.audience, expiresAt: authority.lease.expiresAt }, { headers });
}

export function startWall(db: Database, config: z.input<typeof wallConfig>, options: Presentation = {}) {
  const { port, displays } = wallConfig.parse(config);
  let registry: WallRegistry;
  const changes = wallChanges(db, () => registry, options);
  const listener = Bun.serve<WallSubscription>({
    websocket: changes.websocket,
    port, hostname: "127.0.0.1", maxRequestBodySize: 4096, development: false, reusePort: false,
    fetch: (req, server) => present(req, server, presentationHost(server.port ?? port), registry, db, options),
    error: () => denied(503),
  });
  const stop = () => { changes.stop(); void listener.stop(true); };
  try {
    registry = new WallRegistry(db, displays, Date.now, options.principal);
  } catch (error) {
    stop();
    throw error;
  }
  return {
    origin: "http://" + presentationHost(listener.port ?? port), registry, stop,
    refresh: () => { changes.refresh(); },
    refreshPortfolio: () => { changes.refreshPortfolio(); },
    refreshLive: (principal: string) => { changes.refreshLive(principal); },
  };
}
