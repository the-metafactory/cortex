import { afterEach, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LiveWorkRun, LiveWorkSnapshot } from "../../../desk-api/wire/live-work";
import { DEFAULT_LOCAL_PRINCIPAL } from "../api/networks-admission";
import { startMissionControl } from "../embed";
import { DEFAULT_CONFIG } from "../config";
import { initDatabase } from "../db/init";
import { createLiveWorkProjection } from "../desk/live-work-projection";
import { startServer } from "../server";
import type { Config } from "../types";
import type { RefreshLiveWork } from "../ws/desk-live-work";

const PRINCIPAL = "principal@example.invalid";
const OTHER_PRINCIPAL = "other@example.invalid";
const SIGNAL = '{"type":"desk.live-work.changed","version":1}';
const NOW = 10_000_000;
const ACTIVE: Extract<LiveWorkRun, { state: "working" }> = {
  id: "demo", sessionId: "session", source: "cortex", state: "working", lastEvidenceAt: NOW,
};

const cleanup: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

function start(config: Partial<Config> = {}, refreshLiveWork?: RefreshLiveWork) {
  let now = NOW;
  const transitions = new Map<() => void, number>();
  const projection = createLiveWorkProjection({
    principal: PRINCIPAL,
    onChange: principal => server.notifyLiveWorkChange(principal),
    clock: {
      now: () => now,
      schedule(at, callback) {
        transitions.set(callback, at);
        return () => { transitions.delete(callback); };
      },
    },
  });
  const db = initDatabase(":memory:");
  const server = startServer({
    ...DEFAULT_CONFIG,
    port: 0,
    governance: { principals: [PRINCIPAL, OTHER_PRINCIPAL], localPrincipal: PRINCIPAL },
    ...config,
  }, db, { liveWork: projection.access, refreshLiveWork });
  cleanup.push(() => db.close(), projection.dispose, () => server.stop(true));
  const http = `http://127.0.0.1:${server.port}`;
  const url = `ws://127.0.0.1:${server.port}/ws/desk/live-work`;
  return {
    server, http, url,
    update(revision: number, run?: LiveWorkRun) {
      projection.update(run
        ? { principal: PRINCIPAL, source: "cortex", revision, state: "ready", observations: [{ revision, run }] }
        : { principal: PRINCIPAL, source: "cortex", revision, state: "unavailable" });
    },
    advance(at: number) {
      now = at;
      for (const [callback, deadline] of transitions) {
        if (deadline > now) continue;
        transitions.delete(callback);
        callback();
      }
    },
    async snapshot(): Promise<LiveWorkSnapshot> {
      const response = await fetch(`${http}/api/desk/live-work`);
      expect(response.status).toBe(200);
      return response.json() as Promise<LiveWorkSnapshot>;
    },
  };
}

function socket(url: string, headers?: Record<string, string>) {
  const Socket = WebSocket as unknown as new (url: string, options: { headers?: Record<string, string> }) => WebSocket;
  const ws = new Socket(url, { headers });
  cleanup.push(() => ws.close());
  const frames: string[] = [];
  ws.addEventListener("message", (event: MessageEvent<unknown>) => frames.push(String(event.data)));
  const opened = new Promise<boolean>(resolve => {
    ws.addEventListener("open", () => resolve(true), { once: true });
    ws.addEventListener("error", () => resolve(false), { once: true });
  });
  return { ws, frames, opened };
}

async function until(done: () => boolean): Promise<void> {
  const deadline = performance.now() + 2_000;
  while (!done() && performance.now() < deadline) await Bun.sleep(5);
  expect(done()).toBe(true);
}

it("scopes v1 invalidations to one authorized principal and leaves legacy MC clients working", async () => {
  const rig = start({ ws: { ...DEFAULT_CONFIG.ws, maxClients: 3 } });
  const wall = socket(rig.url, { Origin: rig.http });
  const other = socket(rig.url, { "Cf-Access-Authenticated-User-Email": OTHER_PRINCIPAL });
  const legacy = socket(rig.url.replace("/desk/live-work", ""));
  expect(await Promise.all([wall.opened, other.opened, legacy.opened])).toEqual([true, true, true]);
  await until(() => legacy.frames.length > 0);
  const handshake = legacy.frames[0]!;
  expect(handshake).toContain('"type":"connected"');
  expect(rig.server.wsRegistry.size).toBe(1);
  const health = await fetch(`${rig.http}/health`);
  expect(await health.json()).toMatchObject({ wsClients: 3 });
  const overLimit = [socket(rig.url), socket(rig.url.replace("/desk/live-work", ""))];
  expect(await Promise.all(overLimit.map(client => client.opened))).toEqual([false, false]);

  rig.server.wsRegistry.broadcast({ type: "ping" });
  wall.ws.send('{"type":"ping"}');
  wall.ws.send('{"type":"subscribe","assignmentIds":[]}');
  rig.update(1, ACTIVE);
  rig.update(2, { ...ACTIVE, activity: "Checking the preview" });
  rig.update(3, {
    ...ACTIVE, activity: "Checking the preview",
    criteria: [{ id: "sample", label: "Open preview", state: "passed", evidence: { summary: "Preview opened" } }],
  });
  await until(() => wall.frames.length > 0);
  expect(wall.frames).toEqual([SIGNAL]);
  expect(other.frames).toEqual([]);
  expect(legacy.frames).toEqual([handshake, '{"type":"ping"}']);
  const snapshot = await rig.snapshot();
  expect(snapshot.runs[0]).toMatchObject({ activity: "Checking the preview", criteria: [{ state: "passed" }] });

  rig.update(4, snapshot.runs[0]);
  await Bun.sleep(60);
  expect(wall.frames).toEqual([SIGNAL]);

  rig.advance(NOW + 300_000);
  await until(() => wall.frames.length === 2);
  expect((await rig.snapshot()).runs[0]).toMatchObject({ state: "dormant" });

  rig.update(5, {
    ...ACTIVE, state: "completed", endedAt: NOW + 300_000, outcome: "succeeded",
  });
  await until(() => wall.frames.length === 3);
  expect((await rig.snapshot()).runs[0]).toMatchObject({ state: "completed", outcome: "succeeded" });

  rig.advance(NOW + 900_000);
  await until(() => wall.frames.length === 4);
  expect((await rig.snapshot()).runs).toEqual([]);

  rig.update(6);
  await until(() => wall.frames.length === 5);
  expect((await rig.snapshot()).sources).toContainEqual({ source: "cortex", state: "unavailable" });
  expect(wall.frames).toEqual(Array<string>(5).fill(SIGNAL));
  expect(other.frames).toEqual([]);
  expect(legacy.frames).toEqual([handshake, '{"type":"ping"}']);
});

it("rechecks authority on reconnect and releases the subscriber refresh on close", async () => {
  const refreshes: AbortSignal[] = [];
  const rig = start({}, (principal, signal) => {
    expect(principal).toBe(PRINCIPAL);
    refreshes.push(signal);
  });
  const first = socket(rig.url);
  expect(await first.opened).toBe(true);
  const second = socket(rig.url);
  expect(await second.opened).toBe(true);
  expect(refreshes).toHaveLength(1);
  first.ws.close();
  second.ws.close();
  await until(() => refreshes[0]?.aborted === true);

  const denied = [
    socket(rig.url, { Origin: "https://foreign.example.invalid" }),
    socket(rig.url, { Origin: "null" }),
    socket(rig.url, { Host: "foreign.example.invalid" }),
    socket(rig.url, { "Cf-Access-Authenticated-User-Email": "denied@example.invalid" }),
  ];
  expect(await Promise.all(denied.map(client => client.opened))).toEqual([false, false, false, false]);
  expect(refreshes).toHaveLength(1);

  const reconnected = socket(rig.url, { Origin: rig.http });
  expect(await reconnected.opened).toBe(true);
  expect(refreshes).toHaveLength(2);
  rig.update(1, ACTIVE);
  await until(() => reconnected.frames.length > 0);
  expect(reconnected.frames).toEqual([SIGNAL]);
  for (const client of denied) expect(client.frames).toEqual([]);

  rig.server.stop(true);
  expect(refreshes[1]?.aborted).toBe(true);
});

it("does not upgrade the scoped subscription on a non-loopback bind", async () => {
  const rig = start({ hostname: "0.0.0.0" });
  const wall = socket(rig.url, { "Cf-Access-Authenticated-User-Email": PRINCIPAL });
  expect(await wall.opened).toBe(false);
});

it("delivers the production embed projection change through its scoped socket", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mc-live-work-signal-"));
  cleanup.push(() => { rmSync(dir, { recursive: true, force: true }); });
  const configPath = join(dir, "mc.yaml");
  await Bun.write(configPath, `port: 0\nhooks:\n  rawEventsDir: ${join(dir, "events")}\n`);
  const handle = await startMissionControl({ configPath, dbPath: join(dir, "mc.db") });
  cleanup.push(handle.stop);
  const wall = socket(`ws://127.0.0.1:${handle.port}/ws/desk/live-work`);
  expect(await wall.opened).toBe(true);
  const projection = handle.liveWorkForPrincipal(DEFAULT_LOCAL_PRINCIPAL);
  expect(projection).toBeDefined();
  projection?.update({
    principal: DEFAULT_LOCAL_PRINCIPAL, source: "cortex", revision: 1, state: "ready",
    observations: [{ revision: 1, run: { ...ACTIVE, lastEvidenceAt: Date.now() } }],
  });
  await until(() => wall.frames.length > 0);
  expect(wall.frames).toEqual([SIGNAL]);
});
