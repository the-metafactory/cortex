import { afterEach, beforeEach, expect, it, mock } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DESK_LIVE_WORK_PATH } from "../../../desk-api/routes";
import type { LiveWorkSnapshot } from "../../../desk-api/wire/live-work";
import type { LiveWorkSessionProvider } from "../desk/live-work-sessions";
import { WORKING_MS } from "../desk/live-work";
import { startMissionControl, type MissionControlHandle } from "../embed";

const principal = "owner@example.invalid";
const otherPrincipal = "other@example.invalid";
let dir: string;
let handle: MissionControlHandle | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "desk-live-work-sessions-"));
});

afterEach(async () => {
  await handle?.stop();
  handle = undefined;
  rmSync(dir, { recursive: true, force: true });
});

type Publish = Parameters<LiveWorkSessionProvider["subscribe"]>[0];

function provider(source: LiveWorkSessionProvider["source"], owner = principal) {
  let emit: Publish | undefined;
  const stop = mock(() => {});
  const subscribe = mock((publish: Publish) => {
    emit = publish;
    return stop;
  });
  return { source, principal: owner, subscribe, stop, publish: (reading: Parameters<Publish>[0]) => emit?.(reading) };
}

async function start(providers: LiveWorkSessionProvider[]) {
  const configPath = join(dir, "mc.yaml");
  writeFileSync(configPath, `port: 0
governance:
  principals: [${principal}]
  local_principal: ${principal}
hooks:
  rawEventsDir: ${join(dir, "unused")}
`);
  handle = await startMissionControl({ configPath, dbPath: join(dir, "mc.db"), liveWorkSessionProviders: providers });
  const address = `http://127.0.0.1:${handle.port}${DESK_LIVE_WORK_PATH}`;
  return async (): Promise<LiveWorkSnapshot> => {
    const response = await fetch(address);
    expect(response.status).toBe(200);
    return response.json() as Promise<LiveWorkSnapshot>;
  };
}

it("projects authorized standalone sessions and explicit child links through the embedded Desk route", async () => {
  const codex = provider("codex");
  const claude = provider("claude");
  const soma = provider("soma");
  const unauthorized = provider("soma", otherPrincipal);
  const get = await start([codex, claude, soma, unauthorized]);
  expect(unauthorized.subscribe).not.toHaveBeenCalled();
  expect((await get()).sources.every(({ state }) => state === "unavailable")).toBe(true);
  const now = Date.now();
  const working = { revision: 1, state: "working", lastEvidenceAt: now, runId: "private-run-id", sessionId: "private-session-id" } as const;
  const projectId = "private-project-id";
  const unpublished = "unreleased session data";
  const main = { ...working, projectId, interacting: true, phase: "Verify", title: "Example review", transcript: unpublished };
  codex.publish({ state: "ready", observations: [main] });
  claude.publish({ state: "ready", observations: [
    { ...working, title: main.title, startedAt: now - WORKING_MS, lastEvidenceAt: now - WORKING_MS },
  ] });
  soma.publish({ state: "ready", observations: [
    { ...working, projectId, projectSource: "codex", activity: "Checking the layout", parent: { source: "codex", runId: working.runId } },
    { ...working, runId: "orphan", parent: { source: "claude", runId: "unreleased-parent-id" } },
  ] });
  const snapshot = await get();
  const parent = snapshot.runs.find(run => run.source === "codex");
  const child = snapshot.runs.find(run => run.activity === "Checking the layout");
  const orphan = snapshot.runs.find(run => run.source === "soma" && !run.activity);
  const old = snapshot.runs.find(run => run.source === "claude");
  expect(snapshot.spotlightRunId).toBe(parent?.id ?? null);
  expect(parent).toMatchObject({ source: "codex", phase: "Verify", interacting: true });
  expect(child).toMatchObject({ source: "soma", parentRunId: parent?.id, projectId: parent?.projectId, activity: "Checking the layout" });
  expect(orphan).toMatchObject({ source: "soma" });
  expect(orphan?.parentRunId).toBeUndefined();
  expect(old).toMatchObject({ source: "claude", state: "dormant" });
  expect(old?.parentRunId).toBeUndefined();
  expect(snapshot.runs).toHaveLength(4);
  expect(new Set(snapshot.runs.map(run => run.id)).size).toBe(4);
  expect(JSON.stringify(snapshot)).not.toContain("private-");
  expect(JSON.stringify(snapshot)).not.toContain(unpublished);

  codex.publish({ state: "unavailable" });
  claude.publish({ state: "ready", observations: [] });
  const afterOutage = await get();
  expect(afterOutage.sources).toContainEqual({ source: "codex", state: "unavailable" });
  expect(afterOutage.sources).toContainEqual({ source: "claude", state: "ready" });
  expect(afterOutage.runs).toHaveLength(2);
  expect(afterOutage.runs.every(run => run.source === "soma" && !run.parentRunId)).toBe(true);
  expect(afterOutage.spotlightRunId).not.toBe(parent?.id ?? null);
  await handle?.stop();
  handle = undefined;
  expect(codex.stop).toHaveBeenCalledTimes(1);
  expect(claude.stop).toHaveBeenCalledTimes(1);
  expect(soma.stop).toHaveBeenCalledTimes(1);
});

it("preserves a run through handover and restart and assigns a retry its own identity", async () => {
  const codex = provider("codex");
  const get = await start([codex]);
  const first = {
    revision: 1, state: "working", lastEvidenceAt: Date.now(), runId: "attempt-1", sessionId: "session-1",
  } as const;
  codex.publish({ state: "ready", observations: [first] });
  const before = (await get()).runs[0]!;
  const handover = { ...first, revision: 2, sessionId: "session-2" };
  const retry = { ...handover, revision: 1, runId: "attempt-2" };
  codex.publish({ state: "ready", observations: [handover, retry] });
  const updated = (await get()).runs;
  const continued = updated.find(run => run.id === before.id);
  expect(updated).toHaveLength(2);
  expect(continued?.sessionId).not.toBe(before.sessionId);
  expect(updated.every(run => run.sessionId === continued?.sessionId)).toBe(true);

  await handle?.stop();
  handle = undefined;
  const getAfterRestart = await start([codex]);
  codex.publish({ state: "ready", observations: [handover, retry] });
  expect((await getAfterRestart()).runs).toEqual(updated);
});

it("keeps a malformed source unavailable without affecting valid providers", async () => {
  const codex = provider("codex");
  const claude = provider("claude");
  const get = await start([codex, claude]);
  const working = {
    revision: 1, state: "working", lastEvidenceAt: Date.now(), runId: "run", sessionId: "session",
  } as const;
  claude.publish({ state: "ready", observations: [working] });
  codex.publish({ state: "ready", observations: [working, working] });
  expect(await get()).toMatchObject({
    sources: expect.arrayContaining([{ source: "codex", state: "unavailable" }, { source: "claude", state: "ready" }]),
    runs: [{ source: "claude", state: "working" }],
  });
});

it("expires working evidence at five minutes while keeping an explicit wait visible", async () => {
  const codex = provider("codex");
  const claude = provider("claude");
  const get = await start([codex, claude]);
  const deadline = Date.now() + 1_500;
  const active = { revision: 1, runId: "attempt", sessionId: "session", lastEvidenceAt: deadline - WORKING_MS } as const;
  codex.publish({ state: "ready", observations: [{ ...active, state: "working", interacting: true }] });
  claude.publish({ state: "ready", observations: [{ ...active, state: "waiting", waitingOn: "principal" }] });
  expect((await get()).spotlightRunId).toEqual(expect.any(String));
  await Bun.sleep(Math.max(0, deadline - Date.now()) + 10);
  const expired = await get();
  expect(expired).toMatchObject({
    spotlightRunId: null,
    runs: [
      { source: "claude", state: "waiting", waitingOn: "principal" },
      { source: "codex", state: "dormant" },
    ],
  });
  expect(expired.runs[1]).not.toHaveProperty("interacting");
});

it("keeps only the confirmed outcome that the provider still authorizes during an outage", async () => {
  const codex = provider("codex");
  const get = await start([codex]);
  const ended = {
    revision: 1, state: "completed", outcome: "cancelled", endedAt: Date.now(),
    sessionId: "session", title: "Released only while online",
  } as const;
  codex.publish({ state: "ready", observations: [
    { ...ended, runId: "retained" },
    { ...ended, runId: "revoked", outcome: "succeeded" },
  ] });
  const retained = (await get()).runs.find(run => run.state === "completed" && run.outcome === "cancelled")!;
  codex.publish({ state: "unavailable", authorizedCompletedRunIds: ["retained"] });
  const snapshot = await get();
  expect(snapshot.sources).toContainEqual({ source: "codex", state: "unavailable" });
  expect(snapshot.runs).toEqual([{
    id: retained.id, sessionId: retained.sessionId, source: "codex", state: "completed",
    endedAt: ended.endedAt, outcome: "cancelled",
  }]);
});

it("withdraws all source details on conflicting or stale release revisions and accepts a newer release", async () => {
  const codex = provider("codex");
  const soma = provider("soma");
  const get = await start([codex, soma]);
  const active = { revision: 1, state: "working", sessionId: "session", lastEvidenceAt: Date.now() } as const;
  codex.publish({ state: "ready", observations: [{ ...active, runId: "parent" }] });
  const child = { ...active, runId: "child" };
  const released = {
    ...child,
    title: "Synthetic title",
    activity: "Synthetic activity",
    parent: { source: "codex", runId: "parent" },
  } as const;
  soma.publish({ state: "ready", observations: [released] });
  const first = (await get()).runs.find(run => run.source === "soma");
  expect(first).toMatchObject({ title: released.title, activity: released.activity, parentRunId: expect.any(String) });
  soma.publish({ state: "ready", observations: [released] });
  expect((await get()).runs.find(run => run.source === "soma")).toEqual(first);

  soma.publish({ state: "ready", observations: [child] });
  const conflicted = await get();
  expect(conflicted.sources).toContainEqual({ source: "soma", state: "unavailable" });
  expect(conflicted.runs.map(run => run.source)).toEqual(["codex"]);

  soma.publish({ state: "ready", observations: [{ ...child, revision: 2 }] });
  const withdrawn = (await get()).runs.find(run => run.source === "soma");
  expect(withdrawn).toMatchObject({ id: first?.id });
  for (const field of ["title", "activity", "parentRunId"]) expect(withdrawn).not.toHaveProperty(field);
  soma.publish({ state: "ready", observations: [released] });
  const stale = await get();
  expect(stale.sources).toContainEqual({ source: "soma", state: "unavailable" });
  expect(stale.runs.map(run => run.source)).toEqual(["codex"]);
});

it("requires a new release revision after omission and outage", async () => {
  const codex = provider("codex");
  const get = await start([codex]);
  const active = {
    revision: 1, state: "working", runId: "attempt", sessionId: "session", lastEvidenceAt: Date.now(),
  } as const;
  for (const [revision, withdrawal] of [
    [1, { state: "ready", observations: [] }],
    [2, { state: "unavailable" }],
  ] satisfies [number, Parameters<Publish>[0]][]) {
    const ready = { state: "ready", observations: [{ ...active, revision }] } as const;
    codex.publish(ready);
    expect((await get()).runs).toHaveLength(1);
    codex.publish(withdrawal);
    expect(await get()).toMatchObject({
      sources: expect.arrayContaining([{ source: "codex", state: withdrawal.state }]),
      runs: [],
    });
    codex.publish(ready);
    expect(await get()).toMatchObject({
      sources: expect.arrayContaining([{ source: "codex", state: "unavailable" }]),
      runs: [],
    });
  }
  codex.publish({ state: "ready", observations: [{ ...active, revision: 3 }] });
  expect((await get()).runs).toHaveLength(1);
});

it.each([
  { state: "unknown", authorizedCompletedRunIds: ["confirmed"] },
  { state: "unavailable", authorizedCompletedRunIds: ["confirmed", null] },
  { state: "unavailable", authorizedCompletedRunIds: ["confirmed", "confirmed"] },
  { state: "unavailable", authorizedCompletedRunIds: "confirmed" },
  { state: "unavailable", authorizedCompletedRunIds: ["confirmed"], observations: [] },
])("withdraws every outcome on a malformed outage reading %#", async malformed => {
  const codex = provider("codex");
  const get = await start([codex]);
  codex.publish({ state: "ready", observations: [{
    revision: 1, state: "completed", outcome: "succeeded", endedAt: Date.now(),
    runId: "confirmed", sessionId: "session",
  }] });
  expect((await get()).runs).toHaveLength(1);
  codex.publish(malformed as unknown as Parameters<Publish>[0]);
  expect(await get()).toMatchObject({
    sources: expect.arrayContaining([{ source: "codex", state: "unavailable" }]),
    runs: [],
  });
});
