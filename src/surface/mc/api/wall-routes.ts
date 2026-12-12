import { DESK_WALL_LAYOUTS_PATH } from "../../../desk-api/routes";

const base = "/api/desk/wall/v1";
export const wallRoutes = {
  catalog: base + "/catalog",
  layouts: DESK_WALL_LAYOUTS_PATH,
  displays: base + "/displays",
  session: base + "/session",
  pair: base + "/pair",
} as const;
