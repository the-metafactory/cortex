import type { DeskApiRouteTypes, TypedResponse } from "../../../desk-api";
import { readLiveWork, type LiveWorkAccess } from "../desk/live-work";
import { unavailablePlacement } from "../desk/sources/ranger-placement";
import { typedJson } from "../desk/typed-response";
import { fail, notAllowed } from "./conversations";
import { stackPrincipalOf } from "./desk-connections";
import type { MutationGuardContext } from "./mutation-guard";

type LiveWorkResponse = TypedResponse<DeskApiRouteTypes["GET /api/desk/live-work"]["response"]>;

function publish(snapshot: DeskApiRouteTypes["GET /api/desk/live-work"]["response"]): LiveWorkResponse {
  return typedJson(snapshot, { headers: { "Cache-Control": "no-store" } });
}

async function reader(req: Request, guard: MutationGuardContext, subject: string) {
  const principal = await stackPrincipalOf(req, guard, `Only this stack's principal can read ${subject}.`);
  if (principal instanceof Response) {
    principal.headers.set("Cache-Control", "no-store");
    return principal;
  }
  return req.method === "GET" ? principal : notAllowed("GET");
}

type Placement = DeskApiRouteTypes["GET /api/desk/placement"]["response"];
export type PlacementAccess = (principal: string, signal: AbortSignal) => Promise<Placement | undefined>;

export async function handleDeskPlacement(req: Request, guard: MutationGuardContext, access?: PlacementAccess): Promise<Response> {
  const principal = await reader(req, guard, "placement");
  if (principal instanceof Response) return principal;
  let snapshot: Placement | undefined;
  try {
    snapshot = await access?.(principal, req.signal);
  } catch (error) {
    if (!req.signal.aborted) process.stderr.write(`[desk-placement] ${error instanceof Error ? "projection read failed" : "projection rejected without an Error"}\n`);
  }
  return typedJson<Placement>(snapshot ?? unavailablePlacement(), { headers: { "Cache-Control": "no-store" } });
}

export async function handleDeskLiveWork(req: Request, guard: MutationGuardContext, access?: LiveWorkAccess): Promise<Response> {
  const principal = await reader(req, guard, "Live work");
  if (principal instanceof Response) return principal;
  try {
    const snapshot = await readLiveWork(principal, req.signal, access);
    if (snapshot) return publish(snapshot);
  } catch (error) {
    if (!req.signal.aborted) process.stderr.write(`[desk-live-work] ${error instanceof Error ? "projection read failed" : "projection rejected without an Error"}\n`);
  }
  return fail(503, "Live work is unavailable.");
}
