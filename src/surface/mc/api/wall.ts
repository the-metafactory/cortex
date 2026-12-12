import { z } from "zod";
import type { Database } from "bun:sqlite";
import { credentialPattern, wallCommand, wallConfig, WallRegistry } from "../desk/wall-registry";
import { stackPrincipalOf } from "./desk-connections";
import type { MutationGuardContext } from "./mutation-guard";
import { wallRoutes } from "./wall-routes";

const cookieName = "__Host-cortex-wall";
const displayCookie = new RegExp(`^${cookieName}=(${credentialPattern})$`);
const cookieAssignment = new RegExp(`(?:^|[;,]\\s*)${cookieName}\\s*=`);
const embeddedCredential = new RegExp(`(?:^|[^\\w-])${credentialPattern}(?![\\w-])`);
const pairing = z.strictObject({ challenge: z.string().regex(/^[\w-]{22}$/) });
const headers = {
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

export async function manageDisplays(req: Request, guard: MutationGuardContext, wall?: WallRegistry, layouts?: unknown) {
  if (!wall) return denied(404);
  if (!guard.localPrincipal && !guard.principals.size) return denied();
  const who = await stackPrincipalOf(req, guard, "Only the stack principal may manage displays.");
  if (who instanceof Response) return who;
  if (new URL(req.url).search) return denied(400);
  if (new URL(req.url).pathname === wallRoutes.layouts) {
    if (req.method !== "POST") return denied(405);
    const result = wall.manageLayouts(layouts);
    return result.status === 200 ? Response.json(result.body, { headers }) : denied(result.status);
  }
  if (req.method === "GET") return Response.json({ displays: wall.list() }, { headers });
  if (req.method !== "POST") return denied(405);
  const parsed = wallCommand.safeParse(await input(req));
  if (!parsed.success) return denied(400);
  const result = wall.manage(parsed.data);
  return result ? Response.json(result, { headers }) : denied();
}

function presentationHost(port: number) {
  return `wall-${port}.localhost${port === 80 ? "" : ":" + String(port)}`;
}

async function present(req: Request, host: string, registry: WallRegistry) {
  const url = new URL(req.url);
  const origin = req.headers.get("origin");
  const site = req.headers.get("sec-fetch-site");
  if (req.headers.get("host") !== host || url.search || req.headers.has("authorization") ||
      req.headers.has("cf-access-jwt-assertion") || req.headers.has("cf-access-authenticated-user-email") ||
      (origin !== null && origin !== "http://" + host) || (site !== null && site !== "none" && site !== "same-origin")) return denied();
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
  if (url.pathname !== wallRoutes.session || req.method !== "GET") return denied(404);
  if (!credential) return Response.json({ audience: "public" }, { headers });
  const authority = registry.resolve(credential);
  if (!authority) return denied(401);
  return Response.json({ audience: authority.audience, expiresAt: authority.lease.expiresAt }, { headers });
}

export function startWall(db: Database, config: z.input<typeof wallConfig>) {
  const { port, displays } = wallConfig.parse(config);
  let registry: WallRegistry;
  const listener = Bun.serve({
    port, hostname: "127.0.0.1", maxRequestBodySize: 4096, development: false, reusePort: false,
    fetch: (req, server) => present(req, presentationHost(server.port ?? port), registry),
    error: () => denied(503),
  });
  const stop = () => { void listener.stop(true); };
  try {
    registry = new WallRegistry(db, displays);
  } catch (error) {
    stop();
    throw error;
  }
  return { origin: "http://" + presentationHost(listener.port ?? port), registry, stop };
}
