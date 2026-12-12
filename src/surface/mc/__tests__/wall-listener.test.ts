import { test, expect } from "bun:test";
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
