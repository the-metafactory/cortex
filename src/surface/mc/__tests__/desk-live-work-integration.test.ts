import { afterEach, expect, it, setSystemTime } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSurfaceRouter } from "../../../bus/surface-router";
import { createSystemBusProcessEvent } from "../../../bus/system-events";
import type { MyelinRuntime } from "../../../bus/myelin/runtime";
import type { MyelinSubscriber } from "../../../bus/myelin/subscriber";
import { DESK_API_VERSION } from "../../../desk-api/api-version";
import { DESK_LIVE_WORK_PATH } from "../../../desk-api/routes";
import type { LiveWorkRun, LiveWorkSnapshot } from "../../../desk-api/wire/live-work";
import { createBackgroundLiveWork } from "../desk/live-work-background";
import { createLiveWorkIdentity } from "../desk/live-work-identity";
import type { LiveWorkProgress, LiveWorkProgressRelease } from "../desk/live-work-progress";
import type { LiveWorkSessionProvider } from "../desk/live-work-sessions";
import { startMissionControl } from "../embed";
import { connectWebSocket } from "./fixtures/websocket-client";

const OWNER = "owner@example.invalid";
const OTHER = "other@example.invalid";
const DENIED = "denied@example.invalid";
const NOW = Date.parse("2026-01-01T00:20:00Z");
const FINISHED = NOW - 8 * 60_000;
const SIGNAL = '{"type":"desk.live-work.changed","version":1}';
const PRIVATE_TEXT = "Synthetic unreleased transcript";
const PARENT_RUN = "native-codex-attempt";
const PARENT_SESSION = "native-codex-session";
const CHILD_RUN = "native-soma-child";
const CHILD_SESSION = "native-soma-session";
const PROCESS_ATTEMPT = "df9b95bb-87fa-4ba0-8144-6afab5b10378";
const iso = (at: number) => new Date(at).toISOString();

type Publish = Parameters<LiveWorkSessionProvider["subscribe"]>[0];

const cleanup: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  try {
    for (const dispose of cleanup.splice(0).reverse()) await dispose();
  } finally {
    setSystemTime();
  }
});

function sessionProvider(source: LiveWorkSessionProvider["source"]) {
  let listener: Publish | undefined;
  const provider: LiveWorkSessionProvider = {
    source, principal: OWNER,
    subscribe(publish) {
      listener = publish;
      return () => { listener = undefined; };
    },
  };
  return {
    provider,
    publish(reading: Parameters<Publish>[0]) {
      if (!listener) throw new Error(`Expected ${source} provider subscription`);
      listener(reading);
    },
  };
}

function socket(url: string, headers?: Record<string, string>) {
  const client = connectWebSocket(url, headers);
  cleanup.push(client.close);
  return client;
}

function findRun(snapshot: LiveWorkSnapshot, source: LiveWorkRun["source"], state: LiveWorkRun["state"]) {
  const matches = snapshot.runs.filter(run => run.source === source && run.state === state);
  expect(matches).toHaveLength(1);
  return matches[0]!;
}

function counts(run: LiveWorkRun) {
  const criteria = run.criteria ?? [];
  return {
    total: criteria.length,
    passed: criteria.filter(criterion => criterion.state === "passed" && criterion.evidence !== undefined).length,
    pending: criteria.filter(criterion => criterion.state === "pending").length,
    dropped: criteria.filter(criterion => criterion.state === "dropped").length,
    deferred: criteria.filter(criterion => criterion.state === "deferred").length,
  };
}

async function isolatedConfig() {
  const dir = await mkdtemp(join(tmpdir(), "desk-live-work-integration-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const configPath = join(dir, "mc.yaml");
  await Bun.write(configPath, `port: 0
governance:
  principals: [${OWNER}, ${OTHER}]
  local_principal: ${OWNER}
hooks:
  rawEventsDir: ${join(dir, "events")}
`);
  return { configPath, dbPath: join(dir, "mc.db") };
}

it("serves scoped Live work across all five adapters and preserves legacy Desk transport", async () => {
  setSystemTime(NOW);
  const config = await isolatedConfig();

  let rangerFailed = false;
  let rangerAttempt = "native-ranger-first";
  const ranger = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request) {
      if (new URL(request.url).pathname !== "/api/state") return new Response(null, { status: 404 });
      if (rangerFailed) return new Response(null, { status: 503 });
      return Response.json({
        liveWorkVersion: 1, generatedAt: iso(Date.now()), refreshError: null, maps: [],
        current: [{ attemptId: rangerAttempt, sessionId: "ranger-worker-session", repo: "example/demo", nodeId: "5",
          status: "running", phase: "review", lastEvidenceAt: iso(NOW) }],
        needsYou: [{ attemptId: "native-ranger-wait", sessionId: "ranger-ruling-session", repo: "example/demo", nodeId: "9",
          title: "Choose release approach", url: "https://github.com/example/demo/issues/9",
          status: "parked", waitingOn: "principal", lastEvidenceAt: iso(NOW - 15 * 60_000) }],
      });
    },
  });
  cleanup.push(() => { ranger.stop(true); });

  const codex = sessionProvider("codex");
  const claude = sessionProvider("claude");
  const soma = sessionProvider("soma");
  const receipts = new Map<string, NonNullable<ReturnType<LiveWorkProgressRelease["verification"]>>>();
  const labels = new Map([["opens", "Opens"], ["fits", "Fits"], ["legacy", "Legacy layout"], ["print", "Print"], ["child", "Child check"]]);
  const releaseLiveWorkProgress: LiveWorkProgressRelease = {
    criterionLabel: (_context, ref) => labels.get(ref),
    verification: (_context, ref) => receipts.get(ref),
    activity: () => undefined,
    openSession: () => undefined,
  };
  const mc = await startMissionControl({
    ...config, releaseLiveWorkProgress,
    liveWorkSessionProviders: [codex.provider, claude.provider, soma.provider],
    desk: { enabled: true, displayName: "Fixture", topN: 5, rangerUrl: `http://127.0.0.1:${ranger.port}`, areas: [], sources: [] },
  });
  cleanup.push(mc.stop);
  const projection = mc.liveWorkForPrincipal(OWNER);
  if (!projection) throw new Error("Expected local Live work projection");
  const identify = createLiveWorkIdentity(mc.db, OWNER);
  receipts.set("opens", {
    principal: OWNER, source: "codex", runId: identify("codex", "run", PARENT_RUN),
    sessionId: identify("codex", "session", PARENT_SESSION), criterionId: "opens",
    outcome: "passed", summary: "Browser test passed",
  });
  receipts.set("child", {
    principal: OWNER, source: "soma", runId: identify("soma", "run", CHILD_RUN),
    sessionId: identify("soma", "session", CHILD_SESSION), criterionId: "child",
    outcome: "passed", summary: "Child check passed",
  });

  const runtime: MyelinRuntime = {
    enabled: true,
    onEnvelope: () => ({ unregister: () => undefined }),
    publish: () => Promise.resolve(),
    stop: () => Promise.resolve(),
    subscribe: () => Promise.resolve({} as MyelinSubscriber),
    watchConnection(listener) { listener(true); return () => undefined; },
  };
  const router = createSurfaceRouter(runtime);
  cleanup.push(() => router.stop());
  await router.start();
  const background = createBackgroundLiveWork({
    principal: OWNER, busPrincipal: "example", stack: "sample", projection, identity: identify, runtime, router,
  });
  cleanup.push(background.stop);
  await background.start();
  const processEvent = createSystemBusProcessEvent({
    source: { principal: "example", agent: "sample", instance: "cortex" },
    process: PRIVATE_TEXT, reason: PRIVATE_TEXT, startedAt: new Date(FINISHED - 1_000),
    attemptId: PROCESS_ATTEMPT, outcome: "failed",
  });
  await router.dispatch({ ...processEvent, timestamp: iso(FINISHED) }, "local.example.sample.system.bus.process", "primary");

  const url = `http://127.0.0.1:${mc.port}`;
  const ws = `ws://127.0.0.1:${mc.port}`;
  const scoped = `${ws}/ws/desk/live-work`;
  const auth = (principal: string) => ({ "Cf-Access-Authenticated-User-Email": principal });
  const request = (principal = OWNER) => fetch(url + DESK_LIVE_WORK_PATH, { headers: auth(principal) });
  async function read(principal = OWNER): Promise<LiveWorkSnapshot> {
    const response = await request(principal);
    expect(response.status).toBe(200);
    expect(response.headers.get("x-desk-api-version")).toBe(DESK_API_VERSION);
    const body = await response.text();
    for (const secret of [PARENT_RUN, PARENT_SESSION, CHILD_RUN, CHILD_SESSION, PRIVATE_TEXT, rangerAttempt, PROCESS_ATTEMPT]) {
      expect(body).not.toContain(secret);
    }
    return JSON.parse(body) as LiveWorkSnapshot;
  }

  const legacy = socket(`${ws}/ws`);
  const other = socket(scoped, auth(OTHER));
  const wall = socket(scoped, { Origin: url });
  const denied = socket(scoped, auth(DENIED));
  expect(await Promise.all([legacy.opened(), other.opened(), wall.opened(), denied.opened()])).toEqual([true, true, true, false]);
  await legacy.waitForFrames(1);
  expect(JSON.parse(legacy.frames[0] ?? "{}")).toMatchObject({ type: "connected" });
  expect((await request(DENIED)).status).toBe(403);

  const progress: LiveWorkProgress = { criteria: [
    { id: "opens", labelRef: "opens", state: "passed", verificationRef: "opens" },
    { id: "fits", labelRef: "fits", state: "passed", verificationRef: "unverified" },
    { id: "legacy", labelRef: "legacy", state: "dropped" },
    { id: "print", labelRef: "print", state: "deferred" },
  ] };
  const working = { state: "working", revision: 1, lastEvidenceAt: NOW } as const;
  const parentInput = { ...working, runId: PARENT_RUN, sessionId: PARENT_SESSION,
    interacting: true, phase: "Verify", projectId: "demo-project", project: "Demo", progress, transcript: PRIVATE_TEXT };
  codex.publish({ state: "ready", observations: [parentInput] });
  claude.publish({ state: "ready", observations: [
    { ...working, runId: "native-claude-old", sessionId: "native-claude-session", lastEvidenceAt: NOW - 300_000 },
  ] });
  soma.publish({ state: "ready", observations: [
    { ...working, runId: CHILD_RUN, sessionId: CHILD_SESSION, parent: { source: "codex", runId: PARENT_RUN },
      projectId: "demo-project", projectSource: "codex", progress: { criteria: [
        { id: "child", labelRef: "child", state: "passed", verificationRef: "child" },
      ] } },
  ] });

  await wall.waitForFrames(1);
  const initial = await read();
  expect(initial.version).toBe(1);
  expect(initial.sources).toEqual([
    { source: "codex", state: "ready" },
    { source: "claude", state: "ready" },
    { source: "soma", state: "ready" },
    { source: "ranger", state: "ready" },
    { source: "cortex", state: "ready" },
  ]);
  expect(initial.runs).toHaveLength(6);
  expect((await read(OTHER)).runs).toEqual([]);
  const parent = findRun(initial, "codex", "working");
  const child = findRun(initial, "soma", "working");
  const firstAttempt = findRun(initial, "ranger", "working");
  const wait = findRun(initial, "ranger", "waiting");
  const completion = findRun(initial, "cortex", "completed");
  expect(initial.spotlightRunId).toBe(parent.id);
  expect(parent).toMatchObject({ phase: "Verify", interacting: true });
  expect(parent.criteria?.[0]).toMatchObject({ id: "opens", evidence: { summary: "Browser test passed" } });
  expect(counts(parent)).toEqual({ total: 4, passed: 1, pending: 1, dropped: 1, deferred: 1 });
  expect(child).toMatchObject({ parentRunId: parent.id, projectId: parent.projectId });
  expect(counts(child)).toEqual({ total: 1, passed: 1, pending: 0, dropped: 0, deferred: 0 });
  expect(findRun(initial, "claude", "dormant").criteria).toBeUndefined();
  expect(wait).toMatchObject({ waitingOn: "principal", attentionKey: "ranger:example/demo#9" });
  expect(completion).toMatchObject({ outcome: "failed", endedAt: FINISHED });

  await wall.close();
  claude.publish({ state: "unavailable" });
  rangerFailed = true;
  const fallback = await read();
  expect(fallback.sources).toEqual(initial.sources.map(coverage =>
    coverage.source === "claude" || coverage.source === "ranger" ? { ...coverage, state: "unavailable" } : coverage));
  expect(fallback.runs).toEqual([parent, child, completion]);

  const foreignOrigin = socket(scoped, { Origin: "https://foreign.example.invalid" });
  expect(await foreignOrigin.opened()).toBe(false);
  const reconnect = socket(scoped, { Origin: url });
  expect(await reconnect.opened()).toBe(true);
  rangerFailed = false;
  rangerAttempt = "native-ranger-retry";
  setSystemTime(NOW + 1);
  const recovered = await read();
  await reconnect.waitForFrames(1);
  const retry = findRun(recovered, "ranger", "working");
  expect(retry.id).not.toBe(firstAttempt.id);
  expect(retry.sessionId).toBe(firstAttempt.sessionId);
  expect(recovered.runs.map(run => run.id)).not.toContain(firstAttempt.id);
  expect(findRun(recovered, "ranger", "waiting").id).toBe(wait.id);
  expect(findRun(recovered, "codex", "working").id).toBe(parent.id);

  setSystemTime(FINISHED + 599_999);
  expect(findRun(await read(), "cortex", "completed").id).toBe(completion.id);
  const beforeExpiry = reconnect.frames.length;
  setSystemTime(FINISHED + 600_000);
  expect((await read()).runs.map(run => run.id)).not.toContain(completion.id);
  await reconnect.waitForFrames(beforeExpiry + 1);
  const beforeStale = reconnect.frames.length;
  setSystemTime(NOW + 300_000);
  const silent = await read();
  await reconnect.waitForFrames(beforeStale + 1);
  expect(silent.spotlightRunId).toBeNull();
  expect(findRun(silent, "codex", "dormant").id).toBe(parent.id);
  expect(findRun(silent, "ranger", "waiting")).toEqual(wait);

  const deskResponse = await fetch(`${url}/api/desk`);
  expect(deskResponse.status).toBe(200);
  const desk = await deskResponse.json() as { items: { key: string }[] };
  expect(desk.items.filter(item => item.key === "ranger:example/demo#9")).toHaveLength(1);
  expect(wall.frames.every(frame => frame === SIGNAL)).toBe(true);
  expect(reconnect.frames.every(frame => frame === SIGNAL)).toBe(true);
  expect(other.frames).toEqual([]);
  expect(denied.frames).toEqual([]);
  expect(legacy.frames).not.toContain(SIGNAL);
});

it("notifies scoped clients of completion expiry without a snapshot read or source event", async () => {
  setSystemTime(NOW);
  const codex = sessionProvider("codex");
  const mc = await startMissionControl({ ...await isolatedConfig(), liveWorkSessionProviders: [codex.provider] });
  cleanup.push(mc.stop);
  const wall = socket(`ws://127.0.0.1:${mc.port}/ws/desk/live-work`);
  expect(await wall.opened()).toBe(true);

  const deadline = NOW + 600;
  codex.publish({ state: "ready", observations: [{
    revision: 1, runId: PARENT_RUN, sessionId: PARENT_SESSION, state: "completed",
    lastEvidenceAt: deadline - 600_000, endedAt: deadline - 600_000, outcome: "succeeded",
  }] });
  await wall.waitForFrames(1);
  expect(wall.frames).toEqual([SIGNAL]);

  setSystemTime(deadline);
  await wall.waitForFrames(2);
  expect(wall.frames).toEqual([SIGNAL, SIGNAL]);
  const response = await fetch(`http://127.0.0.1:${mc.port}${DESK_LIVE_WORK_PATH}`);
  expect(response.status).toBe(200);
  const snapshot = await response.json() as LiveWorkSnapshot;
  expect(snapshot.runs).toEqual([]);
});
