import type { DeskApiRouteTypes, TypedResponse } from "../../../desk-api";
import { readLiveWork, type LiveWorkAccess } from "../desk/live-work";
import { typedJson } from "../desk/typed-response";
import { fail, notAllowed } from "./conversations";
import { stackPrincipalOf } from "./desk-connections";
import type { MutationGuardContext } from "./mutation-guard";

type LiveWorkResponse = TypedResponse<DeskApiRouteTypes["GET /api/desk/live-work"]["response"]>;

function publish(snapshot: DeskApiRouteTypes["GET /api/desk/live-work"]["response"]): LiveWorkResponse {
  return typedJson(snapshot, { headers: { "Cache-Control": "no-store" } });
}

export async function handleDeskLiveWork(req: Request, guard: MutationGuardContext, access?: LiveWorkAccess): Promise<Response> {
  const principal = await stackPrincipalOf(req, guard, "Only this stack's principal can read Live work.");
  if (principal instanceof Response) {
    principal.headers.set("Cache-Control", "no-store");
    return principal;
  }
  if (req.method !== "GET") return notAllowed("GET");
  try {
    const snapshot = await readLiveWork(principal, req.signal, access);
    if (snapshot) return publish(snapshot);
  } catch (error) {
    if (!req.signal.aborted) process.stderr.write(`[desk-live-work] ${error instanceof Error ? "projection read failed" : "projection rejected without an Error"}\n`);
  }
  return fail(503, "Live work is unavailable.");
}
