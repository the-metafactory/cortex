const base = "/api/desk/wall/v1";
export const wallRoutes = {
  catalog: base + "/catalog",
  displays: base + "/displays",
  session: base + "/session",
  pair: base + "/pair",
} as const;
