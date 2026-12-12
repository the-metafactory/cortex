import { expect, test } from "bun:test";
import type { Expect, SameShape } from "../../common/types/same-shape";
import type * as Published from "../generated/desk-api";
import snapshot from "../generated/desk-api-contract.json";
import type { DeskApiRouteTypes, LiveWorkSnapshot, PlacementObservation, PlacementSnapshot } from "../index";
import type { DeclaredReply } from "../route-types";
import { DESK_API_ROUTES } from "../routes";

type PlacementRoute = "GET /api/desk/placement";
type LiveRoute = "GET /api/desk/live-work";
type _Route = Expect<SameShape<DeskApiRouteTypes[PlacementRoute], { response: PlacementSnapshot }>>;
type _Published = Expect<SameShape<Published.DeskApiRouteTypes[PlacementRoute]["response"], PlacementSnapshot>>;
type _Version = Expect<SameShape<Published.PlacementSnapshot["version"], 1>>;
type _LiveVersion = Expect<SameShape<Published.LiveWorkSnapshot["version"], 1>>;
type _Private = Omit<PlacementSnapshot, "observations"> & { observations: (PlacementObservation & { executorId: string })[] };
type _NoExecutor = Expect<SameShape<DeclaredReply<PlacementRoute, _Private>, never>>;
type _Separate = Expect<SameShape<DeclaredReply<LiveRoute, LiveWorkSnapshot & { placement: PlacementSnapshot }>, never>>;

test("Desk publishes separate read-only placement and Live work routes", () => {
  const paths = DESK_API_ROUTES.filter(({ path }) => path === "/api/desk/placement" || path === "/api/desk/live-work");
  const published = ["GET /api/desk/live-work", "GET /api/desk/placement"];
  expect(paths.map(({ method, path }) => method + " " + path).sort()).toEqual(published);
  expect(snapshot.routes).toEqual(expect.arrayContaining(published));
});
