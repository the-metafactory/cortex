import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LiveWorkSnapshot } from "../../../desk-api";
import type { PlacementSnapshot } from "../../../desk-api/wire/placement";
import type { DeskView } from "../desk/types";
import { startMissionControl, type MissionControlHandle } from "../embed";

const PRINCIPAL = "principal@example.invalid";
const OTHER = "other@example.invalid";
const NODE_URL = "https://github.com/example/demo/issues/9";
const SENSITIVE = "fixture private transcript";
const NOW = Date.now() - 1_000;
const FIVE_MINUTES = 5 * 60 * 1000;
const iso = (at: number) => new Date(at).toISOString();

const current = {
  attemptId: "node-first-try",
  sessionId: "session-first-try",
  repo: "example/demo",
  nodeId: "5",
  title: SENSITIVE,
  status: "running",
  phase: "review",
  prNumber: 42,
  prLabel: "PR #42",
  startedAt: iso(NOW - 500),
  lastEvidenceAt: iso(NOW - 200),
  prompt: SENSITIVE,
};

const ruling = {
  attemptId: "node-awaiting-ruling",
  sessionId: "session-awaiting-ruling",
  key: "example/demo#1",
  repo: "example/demo",
  nodeId: "9",
  title: "Choose release approach",
  url: NODE_URL,
  status: "parked",
  endedAt: iso(NOW - FIVE_MINUTES - 5_000),
  lastEvidenceAt: iso(NOW - FIVE_MINUTES - 5_000),
  reason: { class: "blocked", detail: SENSITIVE },
  waitingOn: "principal",
};

const otherWait = {
  ...current,
  attemptId: "node-awaiting-dependency",
  sessionId: "session-awaiting-dependency",
  nodeId: "10",
  phase: SENSITIVE,
  prLabel: "MR !42",
  waitingOn: "other",
};

const placementPath = "/api/desk/placement";
const assignment = {
  requestId: "a".repeat(64), attemptId: current.attemptId, sessionId: current.sessionId, generation: 3,
  mode: "default", state: "assigned", receipt: "unknown", targets: [{ decision: "selected", alias: "Atlas" }],
};

const fixture = {
  placement: undefined as unknown,
  liveWorkVersion: 1 as number | undefined,
  generatedAt: iso(NOW),
  refreshError: null as string | null,
  current: [current, otherWait],
  needsYou: [ruling],
  maps: [],
};

describe("Mission Control Ranger Live work", () => {
  let dir: string;
  let mc: MissionControlHandle | undefined;
  let ranger: ReturnType<typeof Bun.serve> | undefined;
  let body: typeof fixture;
  let requests: number;
  let rangerPort: number | undefined;
  let fixtureResponse: (() => Response) | undefined;

  function listen(port: number) {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port,
      fetch(req) {
        if (req.method !== "GET" || new URL(req.url).pathname !== "/api/state") return new Response(null, { status: 404 });
        requests++;
        return fixtureResponse?.() ?? Response.json(body);
      },
    });
    ranger = server;
    rangerPort = server.port;
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "mc-live-ranger-"));
    mc = undefined;
    body = structuredClone(fixture);
    requests = 0;
    fixtureResponse = undefined;
    listen(0);
  });

  afterEach(async () => {
    try {
      await mc?.stop();
    } finally {
      ranger?.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  async function start(rangerUrl = `http://127.0.0.1:${rangerPort}`) {
    const configPath = join(dir, "mc.yaml");
    writeFileSync(configPath, `port: 0
governance:
  principals: [${PRINCIPAL}, ${OTHER}]
  local_principal: ${PRINCIPAL}
hooks:
  rawEventsDir: ${join(dir, "events")}
`);
    mc = await startMissionControl({
      configPath,
      dbPath: join(dir, "mc.db"),
      desk: {
        enabled: true,
        displayName: "Fixture",
        topN: 5,
        rangerUrl,
        areas: [],
        sources: [],
      },
    });
  }

  async function get(path = "/api/desk/live-work", init?: RequestInit) {
    return fetch(`http://127.0.0.1:${mc?.port}${path}`, init);
  }

  async function snapshot() {
    const response = await get();
    expect(response.status).toBe(200);
    return await response.json() as LiveWorkSnapshot;
  }

  async function placement() {
    const response = await get(placementPath);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    return await response.json() as PlacementSnapshot;
  }

  function publishPlacement(at: number, observations: unknown[]) {
    body.generatedAt = iso(at);
    body.placement = { version: 1, generatedAt: body.generatedAt, observations };
  }

  it("authorizes placement before reading Ranger and isolates it from strict Live work", async () => {
    await start();
    publishPlacement(NOW, [assignment]);
    const foreign = await get(placementPath, { headers: { origin: "https://elsewhere.invalid" } });
    expect(foreign.status).toBe(403);
    const denied = await get(placementPath, { headers: { "cf-access-authenticated-user-email": "unknown@example.invalid" } });
    expect(denied.status).toBe(403);
    expect(denied.headers.get("cache-control")).toBe("no-store");
    expect((await get(placementPath, { method: "POST" })).status).toBe(405);
    const other = await get(placementPath, { headers: { "cf-access-authenticated-user-email": OTHER } });
    expect(await other.json()).toMatchObject({ coverage: "unavailable", observations: [] });
    expect(requests).toBe(0);
    const reading = await placement();
    const live = await snapshot();
    expect(live).not.toHaveProperty("placement");
    expect(coverage(live)).toBe("ready");
    const run = live.runs.find(r => r.id === live.spotlightRunId)!;
    expect(reading).toMatchObject({ version: 1, coverage: "ready", observations: [{
      state: "assigned", runId: run.id, sessionId: run.sessionId,
    }] });
    for (const privateValue of [SENSITIVE, assignment.requestId, current.attemptId, current.sessionId, current.repo]) {
      expect(JSON.stringify(reading)).not.toContain(privateValue);
    }
  });

  it("refreshes placement on visible reads and withdraws stale, broken or unverified coverage", async () => {
    await start();
    expect((await placement()).coverage).toBe("unavailable");
    publishPlacement(NOW + 1, []);
    expect(await placement()).toMatchObject({ coverage: "ready", observations: [] });
    publishPlacement(NOW + 2, [{ ...assignment, log: SENSITIVE }]);
    expect(await placement()).toMatchObject({ coverage: "unavailable", observations: [] });
    expect(coverage(await snapshot())).toBe("ready");
    publishPlacement(NOW + 3, [assignment]);
    expect((await placement()).coverage).toBe("ready");
    body.refreshError = SENSITIVE;
    expect(await placement()).toMatchObject({ coverage: "unavailable", observations: [] });
    body.refreshError = null;
    expect((await placement()).coverage).toBe("unavailable");
    publishPlacement(NOW + 4, [assignment]);
    expect((await placement()).coverage).toBe("ready");
    ranger?.stop(true);
    expect(await placement()).toMatchObject({ coverage: "unavailable", observations: [] });
    if (!rangerPort) throw Error("fixture port missing");
    listen(rangerPort);
    expect((await placement()).coverage).toBe("unavailable");
    publishPlacement(NOW + 5, [assignment]);
    expect((await placement()).coverage).toBe("ready");
    publishPlacement(NOW - FIVE_MINUTES, []);
    expect((await placement()).coverage).toBe("unavailable");
  });

  it("keeps pre-attempt refusals without Live work and rejects replay after malformed entry coverage", async () => {
    await start();
    body.liveWorkVersion = undefined;
    publishPlacement(NOW, [{
      requestId: "b".repeat(64), mode: "named", state: "refused", receipt: "unknown",
      targets: [{ decision: "refused", reason: "busy" }],
    }]);
    expect(await placement()).toMatchObject({ coverage: "ready", observations: [{ state: "refused" }] });
    expect(coverage(await snapshot())).toBe("unavailable");
    body.liveWorkVersion = 1;
    body.current.push(current);
    publishPlacement(NOW + 2, [assignment]);
    expect((await placement()).coverage).toBe("unavailable");
    body.current.pop();
    publishPlacement(NOW + 1, [assignment]);
    expect((await placement()).coverage).toBe("unavailable");
    publishPlacement(NOW + 3, [assignment]);
    expect((await placement()).coverage).toBe("ready");
  });

  function coverage(value: LiveWorkSnapshot) {
    return value.sources.find(source => source.source === "ranger")?.state;
  }

  it("keeps attempt IDs distinct across retries and stable through source and MC reconnects", async () => {
    await start();
    const first = await snapshot();
    expect(coverage(first)).toBe("ready");
    expect(first.runs).toHaveLength(3);
    const working = first.runs.find(run => run.id === first.spotlightRunId);
    expect(working).toEqual({
      id: expect.stringMatching(/^[a-f0-9]{64}$/),
      sessionId: expect.stringMatching(/^[a-f0-9]{64}$/),
      source: "ranger", state: "working", worker: "Ranger", phase: "review", pullRequest: 42,
      lastEvidenceAt: NOW - 200, startedAt: NOW - 500,
    });
    expect(JSON.stringify(first)).not.toContain(SENSITIVE);
    expect(JSON.stringify(first)).not.toContain(NODE_URL);
    expect(JSON.stringify(first)).not.toContain(current.attemptId);

    const principalWaits = first.runs.filter(run => run.state === "waiting" && run.waitingOn === "principal");
    expect(principalWaits).toHaveLength(1);
    expect(principalWaits[0]).toMatchObject({ state: "waiting", waitingOn: "principal", attentionKey: "ranger:example/demo#9" });
    const dependency = first.runs.find(run => run.state === "waiting" && run.waitingOn === "other");
    expect(dependency).toBeDefined();
    expect(dependency).not.toHaveProperty("attentionKey");
    expect(dependency).not.toHaveProperty("phase");
    expect(dependency).not.toHaveProperty("pullRequest");
    const deskResponse = await get("/api/desk");
    expect(deskResponse.status).toBe(200);
    const desk = await deskResponse.json() as DeskView;
    const cards = desk.items.filter(item => item.key === "ranger:example/demo#9");
    expect(cards).toHaveLength(1);
    expect(cards[0]?.detail.links).toEqual([expect.objectContaining({ url: NODE_URL })]);

    expect((await snapshot()).runs).toEqual(first.runs);
    body.current[0] = { ...current, attemptId: "node-second-try", sessionId: "session-second-try" };
    expect(coverage(await snapshot())).toBe("unavailable");
    body.generatedAt = iso(NOW + 1);
    const retried = await snapshot();
    expect(retried.spotlightRunId).not.toBe(first.spotlightRunId);
    expect(retried.runs.some(run => run.id === working?.id)).toBe(false);

    ranger?.stop(true);
    const disconnected = await snapshot();
    expect(coverage(disconnected)).toBe("unavailable");
    expect(disconnected.runs).toEqual([]);
    expect(disconnected.spotlightRunId).toBeNull();

    if (!rangerPort) throw new Error("The fixture did not bind");
    listen(rangerPort);
    expect(coverage(await snapshot())).toBe("unavailable");
    body.generatedAt = iso(NOW + 2);
    expect((await snapshot()).runs).toEqual(retried.runs);
    await mc?.stop();
    mc = undefined;
    await start();
    expect((await snapshot()).runs).toEqual(retried.runs);
  });

  it("distinguishes a ready idle feed from an older, stale, or incomplete one", async () => {
    await start();
    body.current = [];
    body.needsYou = [];
    expect(coverage(await snapshot())).toBe("ready");

    body.liveWorkVersion = undefined;
    expect(coverage(await snapshot())).toBe("unavailable");
    body.liveWorkVersion = 1;
    body.generatedAt = iso(NOW - FIVE_MINUTES);
    expect(coverage(await snapshot())).toBe("unavailable");

    body.generatedAt = iso(NOW + 1);
    body.current = [{ ...current, attemptId: "" }];
    expect(coverage(await snapshot())).toBe("unavailable");

    body.generatedAt = iso(NOW + 2);
    body.current = [{ ...current, lastEvidenceAt: "" }];
    expect(coverage(await snapshot())).toBe("unavailable");
    body.generatedAt = iso(NOW + 3);
    body.current = [{
      ...current, startedAt: iso(NOW - FIVE_MINUTES - 10_000), lastEvidenceAt: iso(NOW - FIVE_MINUTES),
    }];
    const dormant = await snapshot();
    expect(coverage(dormant)).toBe("ready");
    expect(dormant.runs[0]?.state).toBe("dormant");
    expect(dormant.spotlightRunId).toBeNull();

    body.generatedAt = iso(NOW + 4);
    body.refreshError = SENSITIVE;
    const stale = await snapshot();
    expect(coverage(stale)).toBe("unavailable");
    expect(stale.runs).toEqual([]);
    expect(JSON.stringify(stale)).not.toContain(SENSITIVE);
    body.refreshError = null;
    expect(coverage(await snapshot())).toBe("unavailable");
    body.generatedAt = iso(NOW + 5);
    expect(coverage(await snapshot())).toBe("ready");
  });

  it("correlates an explicitly classified awaiting-merge entry with its exact Desk ruling", async () => {
    await start();
    const awaitingMerge = { ...ruling, status: "awaiting-merge" };
    body.current.push({ ...current, ...awaitingMerge, phase: "awaiting-merge", startedAt: ruling.endedAt });
    body.needsYou = [awaitingMerge];
    const merged = await snapshot();
    expect(coverage(merged)).toBe("ready");
    expect(merged.runs).toHaveLength(3);
    expect(merged.runs.find(run => run.state === "waiting" && run.waitingOn === "principal")).toMatchObject({
      attentionKey: "ranger:example/demo#9", phase: "awaiting-merge", pullRequest: 42,
    });

    const badTwins = [
      [],
      [{ ...awaitingMerge, attemptId: "another-attempt" }],
      [{ ...awaitingMerge, sessionId: "another-session" }],
      [{ ...awaitingMerge, repo: "example/another" }],
      [{ ...awaitingMerge, nodeId: "13" }],
      [{ ...awaitingMerge, waitingOn: "other" }],
      [awaitingMerge, { ...awaitingMerge, attemptId: "duplicate-subject" }],
    ];
    for (const [index, needsYou] of badTwins.entries()) {
      body.generatedAt = iso(NOW + index + 1);
      body.needsYou = needsYou;
      const rejected = await snapshot();
      expect(coverage(rejected)).toBe("unavailable");
      expect(rejected.runs).toEqual([]);
    }
  });

  it("advances the freshness watermark when a generation has invalid entry coverage", async () => {
    await start();
    expect(coverage(await snapshot())).toBe("ready");

    const invalidCoverage = [
      { needsYou: undefined },
      { current: Array.from({ length: 2_049 }, () => ({})) },
    ];
    for (const [index, update] of invalidCoverage.entries()) {
      body.generatedAt = iso(NOW + index * 2 + 1);
      fixtureResponse = () => Response.json({ ...body, ...update });
      expect(coverage(await snapshot())).toBe("unavailable");
      fixtureResponse = undefined;
      expect(coverage(await snapshot())).toBe("unavailable");
      body.generatedAt = iso(NOW + index * 2 + 2);
      expect(coverage(await snapshot())).toBe("ready");
    }
  });

  it("keeps the exact attention key for a dotted, nested GitLab repository", async () => {
    await start();
    body.current = [];
    body.needsYou = [{ ...ruling, repo: "gitlab:forge.example.invalid/release.tools/group/demo" }];
    const live = await snapshot();
    expect(live.runs[0]).toMatchObject({ attentionKey: "ranger:gitlab:forge.example.invalid/release.tools/group/demo#9" });
  });

  it("withdraws an oversized streamed body and invalid worker freshness flags", async () => {
    await start();
    fixtureResponse = () => new Response(new ReadableStream({
      start(controller) {
        const encoder = new TextEncoder();
        controller.enqueue(encoder.encode(JSON.stringify({ ...body, maps: undefined }).slice(0, -1) + ',"maps":[{"oversized":"'));
        controller.enqueue(encoder.encode("a".repeat(4 * 1024 * 1024)));
        controller.enqueue(encoder.encode('"}]}'));
        controller.close();
      },
    }), { headers: { "Content-Type": "application/json" } });
    expect(coverage(await snapshot())).toBe("unavailable");

    fixtureResponse = () => Response.json({ ...body, current: [{ ...current, stale: "invalid" }] });
    expect(coverage(await snapshot())).toBe("unavailable");
    fixtureResponse = undefined;
    body.generatedAt = iso(NOW + 1);
    expect(coverage(await snapshot())).toBe("ready");
  });

  it("avoids identity storage for a non-loopback URL", async () => {
    await start("https://ranger.example.invalid");
    expect(coverage(await snapshot())).toBe("unavailable");
    expect((await placement()).coverage).toBe("unavailable");
    expect(mc?.db.query("SELECT name FROM sqlite_master WHERE name = 'live_work_identity'").get()).toBeNull();
    expect(requests).toBe(0);
  });

  it("isolates an identity store failure from the Mission Control server", async () => {
    const db = new Database(join(dir, "mc.db"));
    db.run("CREATE TABLE live_work_identity (broken TEXT)");
    db.close();
    await start();
    expect((await get("/health")).status).toBe(200);
    expect(coverage(await snapshot())).toBe("unavailable");
    expect((await placement()).coverage).toBe("unavailable");
    expect(requests).toBe(0);
  });

  it("polls Ranger for a scoped subscriber before any HTTP snapshot and stops when it closes", async () => {
    await start();
    const wall = new WebSocket(`ws://127.0.0.1:${mc?.port}/ws/desk/live-work`);
    const frames: string[] = [];
    wall.addEventListener("message", (event: MessageEvent<unknown>) => frames.push(String(event.data)));
    const waitForFrames = async (count: number) => {
      const deadline = performance.now() + 5_000;
      while (frames.length < count && performance.now() < deadline) await Bun.sleep(10);
      expect(frames).toEqual(Array<string>(count).fill('{"type":"desk.live-work.changed","version":1}'));
    };
    try {
      await waitForFrames(1);
      expect(requests).toBe(1);
      publishPlacement(NOW + 1, [assignment]);
      await waitForFrames(2);
      expect(requests).toBe(2);
      expect((await placement()).coverage).toBe("ready");
      body.refreshError = "Fixture outage";
      await waitForFrames(3);
      expect(requests).toBe(4);
      expect(coverage(await snapshot())).toBe("unavailable");
    } finally {
      if (wall.readyState !== WebSocket.CLOSED) {
        const closed = new Promise<void>(resolve => {
          wall.addEventListener("close", () => resolve(), { once: true });
        });
        wall.close();
        await closed;
      }
    }
    const requestsOnClose = requests;
    await Bun.sleep(2_100);
    expect(requests).toBe(requestsOnClose);
  });

  it("binds the unpartitioned local feed to its own principal", async () => {
    await start();
    const other = await get(undefined, { headers: { "cf-access-authenticated-user-email": OTHER } });
    expect(other.status).toBe(200);
    expect(coverage(await other.json() as LiveWorkSnapshot)).toBe("unavailable");
    const unauthorized = await get(undefined, { headers: { "cf-access-authenticated-user-email": "unknown@example.invalid" } });
    expect(unauthorized.status).toBe(403);
    expect(requests).toBe(0);
    expect(coverage(await snapshot())).toBe("ready");
    expect(requests).toBe(1);
  });
});
