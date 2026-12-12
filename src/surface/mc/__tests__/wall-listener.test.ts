import { test, expect } from "bun:test";
import { projectChange } from "../desk/fixtures/wall-catalog";
import { wallRig } from "../testing/wall-rig";
import { wallRoutes } from "../api/wall-routes";
import { startWall } from "../api/wall";
import { DEFAULT_CONFIG } from "../config";
import { initDatabase } from "../db/init";
import { startServer } from "../server";

test("Day denies Wall reads, upgrades, management and writes before dispatch", async () => {
  using rig = wallRig();
  const origin = rig.origin;
  const port = new URL(origin).port;
  const listener = "http://127.0.0.1:" + port;
  const host = new URL(origin).host;
  const session = listener + wallRoutes.session;
  expect((await fetch(session)).status).toBe(403);
  expect((await fetch(session, { headers: { host, cookie: "day=personal" } })).status).toBe(401);
  expect((await fetch(session, { headers: { host, origin: rig.day } })).status).toBe(403);
  const anonymous = await fetch(session, { headers: { host } });
  expect(anonymous.status).toBe(200);
  expect(anonymous.headers.get("content-security-policy")).toContain("connect-src 'self'");
  for (const route of ["/ws", "/ws/desk/live-work"]) {
    expect(await rig.upgrade(route, rig.day)).toBe(101);
    expect(await rig.upgrade(route, origin)).toBe(403);
  }
  const navigation = { "sec-fetch-dest": "document", "sec-fetch-mode": "navigate", "sec-fetch-site": "cross-site" };
  const link = (headers: HeadersInit) => fetch(rig.day, { headers, redirect: "manual" });
  expect((await link(navigation)).status).toBe(403);
  expect((await link({ ...navigation, referer: origin + "/" })).status).toBe(403);
  expect((await link({ ...navigation, referer: "https://example.test/" })).status).toBe(302);
  const post = { method: "POST", headers: { "content-type": "application/json" }, body: "{}" };
  expect((await fetch(rig.day + wallRoutes.displays, post)).status).toBe(403);
  const mutation = { ...post, headers: { ...post.headers, ...rig.otp() } };
  expect((await fetch(rig.day + wallRoutes.displays, mutation)).status).toBe(400);
  expect((await fetch(rig.day + wallRoutes.displays, { ...mutation, headers: { ...mutation.headers, origin } })).status).toBe(403);
  const refused: HeadersInit[] = [{ origin }, { "sec-fetch-site": "cross-site" }, { cookie: "__Host-cortex-wall=invalid" }];
  for (const route of ["/api/desk", "/api/desk/contract", wallRoutes.displays, "/results/example", "/ws", "/ws/desk/live-work"]) {
    for (const headers of refused) {
      expect((await fetch(rig.day + route, { headers })).status).toBe(403);
    }
    expect((await fetch(listener + route, { headers: { host } })).status).toBe(404);
  }
  expect((await fetch(rig.day + "/api/desk/create", { ...post, headers: { origin } })).status).toBe(403);
  expect((await fetch(rig.day + "/api/desk/contract")).status).toBe(200);
});

test("management refuses unconfigured loopback authority", async () => {
  using db = initDatabase(":memory:");
  const ctx = startServer({ ...DEFAULT_CONFIG, port: 0, wall: { port: 0 } }, db);
  try {
    const path = `http://127.0.0.1:${ctx.port}` + wallRoutes.displays;
    expect((await fetch(path)).status).toBe(403);
    const denied = await fetch(path, { method: "POST" });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ error: "step_up_not_configured" });
  } finally {
    ctx.stop(true);
  }
});

test("display administration requires one explicit stack principal", async () => {
  using db = initDatabase(":memory:");
  const localPrincipal = "first@example.test";
  for (const principals of [[], [localPrincipal, "other@example.test"]]) {
    const ctx = startServer({ ...DEFAULT_CONFIG, port: 0, wall: { port: 0 }, governance: { localPrincipal, principals } }, db);
    try {
      const path = `http://127.0.0.1:${ctx.port}` + wallRoutes.displays;
      expect((await fetch(path)).status).toBe(403);
    } finally {
      ctx.stop(true);
    }
  }
});

test("Day without Wall allows unrelated credentials containing the prefix", async () => {
  using db = initDatabase(":memory:");
  const ctx = startServer({ ...DEFAULT_CONFIG, port: 0 }, db);
  try {
    const path = `http://127.0.0.1:${ctx.port}/api/desk/contract`;
    const headers = { cookie: "preferences=screen_wall1_off", authorization: "Bearer otherwall1_value" };
    expect((await fetch(path, { headers })).status).toBe(200);
    const authorization = "Bearer wall1_" + "x".repeat(43);
    expect((await fetch(path, { headers: { authorization } })).status).toBe(403);
  } finally {
    ctx.stop(true);
  }
});

test("an occupied port leaves configured pairings intact and failed reconciliation releases the port", () => {
  using db = initDatabase(":memory:");
  const profile = { displayId: "hall", name: "Hall", audience: "office", ceiling: "office" } as const;
  const wall = startWall(db, { port: 0, displays: [profile] });
  const port = Number(new URL(wall.origin).port);
  try {
    const approved = wall.registry.manage({ op: "rotate", displayId: profile.displayId });
    if (!approved?.challenge) throw new Error("Missing pairing challenge");
    const paired = wall.registry.pair(approved.challenge);
    if (!paired) throw new Error("Pairing failed");
    expect(() => startWall(db, { port, displays: [] })).toThrow();
    expect(wall.registry.resolve(paired.credential)?.audience).toBe("office");
    wall.registry.manage({ op: "register", ...profile, displayId: "interactive" });
  } finally {
    wall.stop();
  }
  const conflict = { ...profile, displayId: "interactive" };
  expect(() => startWall(db, { port, displays: [conflict] })).toThrow("already registered");
  const restarted = startWall(db, { port, displays: [profile] });
  restarted.stop();
});

test("a paired Personal display cannot read or edit the catalog on either listener while Day can", async () => {
  using rig = wallRig({ enabled: true, displayName: "", topN: 5, rangerUrl: "", areas: [], sources: [] });
  const { host, port } = new URL(rig.origin);
  const listener = "http://127.0.0.1:" + port;
  const wall = { host, origin: rig.origin };
  const json = { "content-type": "application/json" };
  const register = await fetch(rig.day + wallRoutes.displays, {
    method: "POST", headers: { ...json, ...rig.otp() },
    body: JSON.stringify({ op: "register", displayId: "personal", name: "Screen", audience: "personal", ceiling: "personal" }),
  });
  expect(register.status).toBe(200);
  const { challenge } = await register.json() as { challenge: string };
  const paired = await fetch(listener + wallRoutes.pair, {
    method: "POST", headers: { ...wall, ...json }, body: JSON.stringify({ challenge }),
  });
  expect(paired.status).toBe(204);
  const cookie = paired.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error("Missing display credential");
  const session = await fetch(listener + wallRoutes.session, { headers: { ...wall, cookie } });
  expect(await session.json()).toMatchObject({ audience: "personal" });
  const day = rig.day + wallRoutes.catalog;
  const readDay = async () => {
    const response = await fetch(day);
    expect(response.status).toBe(200);
    return await response.json() as { version: string; revision: number };
  };
  const before = await readDay();
  const write = { method: "POST", body: JSON.stringify({ expectedVersion: before.version, change: projectChange("P1") }) };
  for (const init of [{}, write]) {
    expect((await fetch(day, { ...init, headers: { ...json, cookie } })).status).toBe(403);
    expect((await fetch(listener + wallRoutes.catalog, { ...init, headers: { ...json, ...wall, cookie } })).status).toBe(404);
  }
  expect(await readDay()).toEqual(before);
  expect((await fetch(day, { ...write, headers: json })).status).toBe(200);
  expect(await readDay()).toMatchObject({ revision: before.revision + 1, records: [{ id: "P1" }] });
});
