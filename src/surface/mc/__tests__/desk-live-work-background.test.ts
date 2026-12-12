import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { natsServerBinary, startServer as startBroker, waitFor } from "../../../bus/__tests__/two-domain-broker";
import { createDispatchTaskCompletedEvent, createDispatchTaskPostEvent, createDispatchTaskStartedEvent } from "../../../bus/dispatch-events";
import { createRunLedgerFunnel } from "../../../bus/run-ledger-funnel";
import { createSurfaceRouter } from "../../../bus/surface-router";
import { createSystemBusProcessEvent } from "../../../bus/system-events";
import type { Envelope } from "../../../bus/myelin/envelope-validator";
import { startMyelinRuntime, type MyelinRuntime } from "../../../bus/myelin/runtime";
import type { MyelinSubscriber } from "../../../bus/myelin/subscriber";
import type { AgentConfig } from "../../../common/types/config";
import type { LiveWorkSnapshot } from "../../../desk-api/wire/live-work";
import type { StudioThinking } from "../../../desk-api/wire/studio";
import { DEFAULT_CONFIG } from "../config";
import { initDatabase } from "../db/init";
import { createBackgroundLiveWork } from "../desk/live-work-background";
import { createLiveWorkIdentity } from "../desk/live-work-identity";
import { createLiveWorkProjection } from "../desk/live-work-projection";
import { startServer } from "../server";

const PRINCIPAL = "principal@example.invalid";
const BUS_PRINCIPAL = "example";
const STACK = "sample";
const PREFIX = `local.${BUS_PRINCIPAL}.${STACK}.`;
const PRIVATE_TEXT = "synthetic private payload";
const PROCESS_ATTEMPT = "df9b95bb-87fa-4ba0-8144-6afab5b10378";
const STUDIO_RUN = "deda6c46-df57-475c-8486-bd5059910535";

function dispatchAttempt(startedAt: number) {
  return {
    source: { principal: BUS_PRINCIPAL, agent: STACK, instance: "cortex" },
    taskId: crypto.randomUUID(), attemptId: crypto.randomUUID(), agentId: "sample-worker",
    startedAt: new Date(startedAt),
  };
}

describe("Desk Live work background", () => {
  let now = 0;
  let close: (() => Promise<void>) | undefined;

  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  async function boot(readStudio?: () => Promise<StudioThinking>, nativeRuntime?: MyelinRuntime, capacity?: number) {
    now = Date.parse("2026-01-01T00:10:00Z");
    const db = initDatabase(":memory:");
    const projection = createLiveWorkProjection({
      principal: PRINCIPAL, clock: {
        now: () => now,
        schedule: (at, callback) => {
          const timer = setTimeout(callback, at - now);
          timer.unref();
          return () => clearTimeout(timer);
        },
      },
    });
    const server = startServer({
      ...DEFAULT_CONFIG, port: 0,
      governance: { principals: [PRINCIPAL, "other@example.invalid"], localPrincipal: PRINCIPAL },
    }, db, { liveWork: projection.access });
    let connection: ((connected: boolean) => void) | undefined;
    let studioPoll: (() => void) | undefined;
    let deadline: { at: number; check: () => void } | undefined;
    let publications = 0;
    const runtime: MyelinRuntime = nativeRuntime ?? {
      enabled: true,
      onEnvelope: () => ({ unregister: () => undefined }),
      publish: () => Promise.resolve(),
      stop: () => Promise.resolve(),
      subscribe: subject => {
        expect([PREFIX + "dispatch.task.*", PREFIX + "system.bus.process", PREFIX + "execution.run.finished"]).toContain(subject);
        return Promise.resolve({} as MyelinSubscriber);
      },
      watchConnection: listener => {
        connection = listener;
        listener(true);
        return () => { connection = undefined; };
      },
    };
    const router = createSurfaceRouter(runtime);
    await router.start();
    const provider = createBackgroundLiveWork({
      principal: PRINCIPAL, busPrincipal: BUS_PRINCIPAL, stack: STACK, runtime, router, capacity,
      projection: { update: input => { publications++; projection.update(input); } },
      scheduleCapacityCheck: (at, check) => {
        deadline = { at, check };
        return () => { deadline = undefined; };
      },
      identity: createLiveWorkIdentity(db, PRINCIPAL), readStudio, now: () => now,
      scheduleStudioRefresh: callback => {
        studioPoll = callback;
        return () => { studioPoll = undefined; };
      },
    });
    close = async () => {
      await provider.stop();
      await router.stop();
      projection.dispose();
      server.stop(true);
      db.close();
    };
    await provider.start();

    function send(event: Envelope, subject = PREFIX + event.type): Promise<void> {
      return router.dispatch(event, subject, "primary");
    }

    const ledger = createRunLedgerFunnel({
      principal: BUS_PRINCIPAL, stack: STACK,
      publish: send,
      log: line => { throw new Error(line); },
    });

    function processEvent(outcome: "started" | "completed" | "failed", startedAt: number, attemptId = PROCESS_ATTEMPT): Envelope {
      const event = createSystemBusProcessEvent({
        source: { principal: BUS_PRINCIPAL, agent: STACK, instance: "cortex" },
        process: PRIVATE_TEXT, reason: PRIVATE_TEXT, startedAt: new Date(startedAt), attemptId, outcome,
      });
      return { ...event, timestamp: new Date(now).toISOString() };
    }

    async function request(principal?: string): Promise<Response> {
      return fetch(`http://127.0.0.1:${server.port}/api/desk/live-work`, {
        headers: principal ? { "cf-access-authenticated-user-email": principal } : undefined,
      });
    }

    async function get(principal?: string): Promise<LiveWorkSnapshot> {
      const response = await request(principal);
      expect(response.status).toBe(200);
      return await response.json() as LiveWorkSnapshot;
    }

    return {
      get, request, send, processEvent, ledger,
      setConnected: (connected: boolean) => connection?.(connected),
      pollStudio: () => studioPoll?.(),
      publications: () => publications,
      deadline: () => deadline?.at,
      runCapacityCheck: () => {
        const check = deadline?.check;
        deadline = undefined;
        check?.();
      },
    };
  }

  it("reconciles an exact process attempt and ledger replay through HTTP and handles silence, outage and expiry", async () => {
    const { get, request, send, processEvent, ledger, setConnected } = await boot();
    const started = now;
    const event = processEvent("started", started);
    expect(await get()).toMatchObject({ sources: expect.arrayContaining([{ source: "cortex", state: "ready" }]), runs: [] });

    await send(event, "local.other.sample.system.bus.process");
    await send({ ...event, source: "other.sample.cortex" });
    await send({ ...event, source: "example.other.cortex" });
    await send({ ...event, payload: { ...event.payload, spawned: false } });
    expect((await get()).runs).toEqual([]);
    await send(event);
    const working = await get();
    expect(working.runs).toEqual([{
      id: expect.any(String), sessionId: expect.any(String), source: "cortex", title: "Background job",
      state: "working", phase: "Running", startedAt: started, lastEvidenceAt: started,
    }]);
    expect(working.spotlightRunId).toBe(working.runs[0]?.id ?? "");
    expect(JSON.stringify(working)).not.toContain(PRIVATE_TEXT);
    expect(JSON.stringify(working)).not.toContain(PROCESS_ATTEMPT);
    expect((await request("stranger@example.invalid")).status).toBe(403);
    expect((await get("other@example.invalid")).runs).toEqual([]);

    now = started + 300_000;
    await send({ ...event, type: "system.agent.heartbeat", timestamp: new Date(now).toISOString() });
    expect((await get()).runs).toEqual([expect.objectContaining({ state: "dormant", lastEvidenceAt: started })]);

    now += 1;
    const finished = processEvent("completed", started);
    await send(finished);
    await ledger.render(finished, new AbortController().signal, PREFIX + finished.type);
    await ledger.render(finished, new AbortController().signal, PREFIX + finished.type);
    const completed = await get();
    expect(completed.runs).toEqual([expect.objectContaining({ id: working.runs[0]?.id, state: "completed", outcome: "succeeded", endedAt: now })]);

    await send(processEvent("started", now, "next-attempt"));
    setConnected(false);
    const unavailable = await get();
    expect(unavailable.sources).toContainEqual({ source: "cortex", state: "unavailable" });
    expect(unavailable.runs).toEqual([expect.objectContaining({ state: "completed" })]);
    now += 600_000;
    expect((await get()).runs).toEqual([]);
    setConnected(true);
    await ledger.render(finished, new AbortController().signal, PREFIX + finished.type);
    await send(event);
    expect(await get()).toMatchObject({ sources: expect.arrayContaining([{ source: "cortex", state: "ready" }]), runs: [] });
  });


  it("recovers from completion overflow at the latest omitted expiry without another event", async () => {
    const { get, send, processEvent, deadline, runCapacityCheck, setConnected } = await boot(undefined, undefined, 1);
    const startedAt = now;
    await send(processEvent("completed", startedAt));
    now += 100;
    await send(processEvent("completed", startedAt, "second-attempt"));
    expect((await get()).sources).toContainEqual({ source: "cortex", state: "unavailable" });
    expect(deadline()).toBe(startedAt + 600_000);

    now += 100;
    await send(processEvent("completed", startedAt, "third-attempt"));
    const recoveryAt = startedAt + 600_100;
    expect(deadline()).toBe(recoveryAt);
    now = recoveryAt;
    runCapacityCheck();
    const recovered = await get();
    expect(recovered.sources).toContainEqual({ source: "cortex", state: "ready" });
    expect(recovered.runs).toEqual([expect.objectContaining({ state: "completed", endedAt: startedAt + 200 })]);
    expect(deadline()).toBeUndefined();

    await send(processEvent("completed", now, "fourth-attempt"));
    expect(deadline()).toBe(startedAt + 600_200);
    setConnected(false);
    expect(deadline()).toBeUndefined();
    setConnected(true);
    expect((await get()).sources).toContainEqual({ source: "cortex", state: "unavailable" });
    expect(deadline()).toBe(startedAt + 600_200);
    now = startedAt + 600_200;
    runCapacityCheck();
    expect((await get()).sources).toContainEqual({ source: "cortex", state: "ready" });
    expect(deadline()).toBeUndefined();
  });

  it("keeps coverage unavailable when an unresolved dispatch was evicted until a new connection", async () => {
    const { get, send, deadline, setConnected } = await boot(undefined, undefined, 1);
    const queued = createDispatchTaskStartedEvent(dispatchAttempt(now));
    await send({ ...queued, type: "dispatch.task.dispatched", timestamp: new Date(now).toISOString() });
    await send(createDispatchTaskStartedEvent(dispatchAttempt(now)));
    const unavailable = await get();
    expect(unavailable.sources).toContainEqual({ source: "cortex", state: "unavailable" });
    expect(unavailable.runs).toEqual([]);
    expect(deadline()).toBeUndefined();

    now += 600_000;
    expect((await get()).sources).toContainEqual({ source: "cortex", state: "unavailable" });
    setConnected(false);
    await send({ ...queued, type: "dispatch.task.dispatched", timestamp: new Date(now).toISOString() });
    setConnected(true);
    const reconnected = await get();
    expect(reconnected.sources).toContainEqual({ source: "cortex", state: "ready" });
    expect(reconnected.runs).toEqual([]);
  });

  it("does not republish unchanged dispatch or ledger deliveries", async () => {
    const { send, ledger, publications } = await boot();
    const attempt = dispatchAttempt(now);
    const started = createDispatchTaskStartedEvent(attempt);
    await send(started);
    const startedPublications = publications();
    await send(started);
    await send({ ...started, type: "dispatch.task.received" });
    expect(publications()).toBe(startedPublications);

    const finished = createDispatchTaskCompletedEvent({ ...attempt, completedAt: new Date(now) });
    await send(finished);
    const completedPublications = publications();
    await ledger.render(finished, new AbortController().signal, PREFIX + finished.type);
    await send(finished);
    expect(publications()).toBe(completedPublications);
  });

  it("joins a queued Studio run by its run UUID and keeps dispatch activity and cancellation on the attempt", async () => {
    const { get, send, processEvent } = await boot(() => Promise.resolve({
      kind: "ready",
      dailyRuns: { local: 3, cloud: 0 },
      runs: [{
        runUuid: STUDIO_RUN, status: "queued", queuedAt: new Date(now).toISOString(),
        params: { thread: PRIVATE_TEXT, mode: PRIVATE_TEXT }, policy: null, startedAt: null, reason: PRIVATE_TEXT,
      }],
    }));
    const snapshot = await get();
    expect(snapshot.runs).toEqual([expect.objectContaining({ title: "Studio thinking", state: "dormant", phase: "Queued" })]);

    const process = processEvent("failed", now);
    const ledger = { ...process, type: "execution.run.finished", payload: {
      producer: "ranger", ran: { kind: "job", ref: PRIVATE_TEXT }, run_id: "unrelated", outcome: "failed",
      started_at: process.timestamp, ended_at: process.timestamp, detail_ref: PRIVATE_TEXT,
    } };
    await send(ledger);
    expect((await get()).runs).toEqual(snapshot.runs);
    await send({ ...ledger, payload: { ...ledger.payload, run_id: STUDIO_RUN } });
    expect((await get()).runs).toEqual([expect.objectContaining({ id: snapshot.runs[0]?.id, state: "completed", outcome: "failed" })]);

    const dispatchedAt = now;
    const dispatch = { ...process, type: "dispatch.task.started", payload: {
      attempt_id: "dispatch-attempt", task_id: "dispatch-task", started_at: process.timestamp, input: PRIVATE_TEXT,
    } };
    await send({ ...dispatch, type: "dispatch.task.received", payload: { task_id: "dispatch-task" } });
    expect((await get()).runs.some(run => run.title === "Dispatch")).toBe(false);
    await send({ ...dispatch, type: "dispatch.task.received" });
    expect((await get()).runs.some(run => run.title === "Dispatch")).toBe(false);
    await send({ ...dispatch, type: "dispatch.task.dispatched" });
    const queued = (await get()).runs.find(run => run.title === "Dispatch");
    expect(queued).toMatchObject({ state: "dormant", phase: "Queued" });
    await send(dispatch);
    const started = (await get()).runs.find(run => run.title === "Dispatch");
    expect(started).toMatchObject({ id: queued?.id, state: "dormant", phase: "Starting", startedAt: dispatchedAt });
    now += 240_000;
    await send({ ...dispatch, type: "dispatch.task.post", timestamp: new Date(now).toISOString(), payload: { ...dispatch.payload, body: PRIVATE_TEXT } });
    const activityAt = now;
    now += 60_000;
    expect((await get()).runs.find(run => run.id === started?.id)).toMatchObject({ state: "working", lastEvidenceAt: activityAt, activity: "Published an update" });
    await send({ ...dispatch, type: "dispatch.task.aborted", payload: { ...dispatch.payload, aborted_at: new Date(now).toISOString(), error: PRIVATE_TEXT } });
    const cancelled = await get();
    expect(cancelled.runs.filter(run => run.title === "Dispatch")).toEqual([
      expect.objectContaining({ id: started?.id, state: "completed", outcome: "cancelled" }),
    ]);
    expect(JSON.stringify(cancelled)).not.toContain(PRIVATE_TEXT);
    await send({ ...dispatch, payload: { ...dispatch.payload, attempt_id: "second-attempt", started_at: new Date(now).toISOString() } });
    expect((await get()).runs.filter(run => run.title === "Dispatch")).toEqual([
      expect.objectContaining({ id: expect.not.stringContaining(started?.id ?? ""), state: "dormant", phase: "Starting" }),
      expect.objectContaining({ id: started?.id, state: "completed", outcome: "cancelled" }),
    ]);
  });

  it("takes the matching direct terminal session after a ledger-first completion and disregards replays", async () => {
    const { get, send, ledger } = await boot();
    const attempt = dispatchAttempt(now);
    const start = createDispatchTaskStartedEvent({ ...attempt, ccSessionId: "initial-session" });
    await send(start);
    const starting = (await get()).runs[0];
    now += 50;
    const finished = createDispatchTaskCompletedEvent({ ...attempt, completedAt: new Date(now), ccSessionId: "replacement-session" });
    await ledger.render(finished, new AbortController().signal, PREFIX + finished.type);
    const ledgerOnly = (await get()).runs[0];
    expect(ledgerOnly).toMatchObject({ id: starting?.id, sessionId: starting?.sessionId, state: "completed", endedAt: now });
    await send(finished);
    const resolved = (await get()).runs;
    expect(resolved).toMatchObject([{ id: starting?.id, state: "completed", endedAt: now }]);
    expect(resolved[0]?.sessionId).not.toBe(starting?.sessionId);

    await send(start);
    await send({ ...finished, payload: { ...finished.payload, cc_session_id: "initial-session" } });
    await ledger.render(finished, new AbortController().signal, PREFIX + finished.type);
    await send(finished);
    expect((await get()).runs).toEqual(resolved);
  });

  it("withdraws a confirmed Studio completion when a complete queue snapshot omits it", async () => {
    const budgets = { local: 3, cloud: 0 };
    let reading: StudioThinking = { kind: "ready", dailyRuns: budgets, runs: [] };
    const { get, pollStudio } = await boot(() => Promise.resolve(reading));
    const finishedAt = new Date(now).toISOString();
    reading = {
      kind: "ready", dailyRuns: budgets, runs: [{
        runUuid: STUDIO_RUN, status: "succeeded", startedAt: finishedAt, finishedAt,
        params: { thread: PRIVATE_TEXT }, policy: "local", reason: null,
      }],
    };
    pollStudio();
    expect((await get()).runs).toEqual([expect.objectContaining({ state: "completed", outcome: "succeeded", endedAt: now })]);

    now += 1_000;
    reading = { kind: "unavailable", reason: "Synthetic queue failure" };
    pollStudio();
    expect((await get()).runs).toEqual([expect.objectContaining({ state: "completed" })]);

    reading = { kind: "ready", dailyRuns: budgets, runs: [] };
    pollStudio();
    expect((await get()).runs).toEqual([]);
  });

  it("keeps bus-backed runs readable when the optional Studio queue is unavailable", async () => {
    const { get, send, processEvent } = await boot(() => Promise.resolve({ kind: "unavailable", reason: PRIVATE_TEXT }));
    await send(processEvent("started", now));
    const snapshot = await get();
    expect(snapshot.sources).toContainEqual({ source: "cortex", state: "ready" });
    expect(snapshot.runs).toEqual([expect.objectContaining({ title: "Background job", state: "working" })]);
    expect(JSON.stringify(snapshot)).not.toContain(PRIVATE_TEXT);
  });

  it.skipIf(natsServerBinary === null)("receives live lifecycle and disconnects from a synthetic NATS broker through HTTP", async () => {
    const root = await mkdtemp(join(tmpdir(), "desk-live-work-bus-"));
    let broker: Awaited<ReturnType<typeof startBroker>> | undefined;
    let runtime: MyelinRuntime | undefined;
    try {
      broker = await startBroker(root, "background");
      const config = { nats: { url: broker.url, name: "background-test", subjects: [PREFIX + "dispatch.task.*"] } } as AgentConfig;
      runtime = await startMyelinRuntime(config, { principal: BUS_PRINCIPAL, stack: STACK });
      const { get } = await boot(undefined, runtime);
      expect((await get()).sources).toContainEqual({ source: "cortex", state: "ready" });
      const attempt = dispatchAttempt(now);
      await runtime.publish(createDispatchTaskStartedEvent(attempt));
      await waitFor("dispatch start through Live work", async () => (await get()).runs.some(run => run.state === "dormant"));
      now += 10_000;
      const activityAt = now;
      const post = createDispatchTaskPostEvent({
        ...attempt, text: PRIVATE_TEXT, taskSource: { surface: "web", channel: "sample", thread: "", user: "" },
      });
      await runtime.publish({ ...post, timestamp: new Date(now).toISOString() });
      await waitFor("dispatch activity through Live work", async () =>
        (await get()).runs.some(run => run.state === "working" && run.lastEvidenceAt === activityAt));
      now += 10_000;
      const finished = createDispatchTaskCompletedEvent({ ...attempt, completedAt: new Date(now), resultSummary: PRIVATE_TEXT });
      const publish = runtime.publishOnSubject?.bind(runtime);
      if (!publish) throw new Error("Synthetic runtime has no subject publisher");
      const ledger = createRunLedgerFunnel({ principal: BUS_PRINCIPAL, stack: STACK, publish, log: line => { throw new Error(line); } });
      for (let delivery = 0; delivery < 2; delivery++) {
        await ledger.render(finished, new AbortController().signal, PREFIX + finished.type);
      }
      await waitFor("ledger finish through Live work", async () => (await get()).runs.some(run => run.state === "completed"));
      expect((await get()).runs).toEqual([expect.objectContaining({ state: "completed", outcome: "succeeded" })]);

      const pending = createDispatchTaskStartedEvent({ ...attempt, attemptId: crypto.randomUUID() });
      await runtime.publish(pending);
      await waitFor("a second starting dispatch", async () => (await get()).runs.some(run => run.state === "dormant"));
      await broker.stop();
      await waitFor("unavailable Cortex coverage", async () => (await get()).sources.some(source => source.source === "cortex" && source.state === "unavailable"));
      expect((await get()).runs).toEqual([expect.objectContaining({ state: "completed" })]);
      now += 600_000;
      expect((await get()).runs).toEqual([]);
      broker = await broker.restart();
      await waitFor("live Cortex coverage after reconnect", async () => (await get()).sources.some(source => source.source === "cortex" && source.state === "ready"));
      expect((await get()).runs).toEqual([]);
    } finally {
      await close?.();
      close = undefined;
      await runtime?.stop();
      await broker?.stop();
      await rm(root, { recursive: true, force: true });
    }
  });

});
