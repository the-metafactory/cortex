import { afterEach, describe, expect, it } from "bun:test";
import type { LiveWorkRun, LiveWorkSnapshot } from "../../../desk-api/wire/live-work";
import { DEFAULT_CONFIG } from "../config";
import { initDatabase } from "../db/init";
import { MAX_SNAPSHOT_ITEMS, completionDeadline } from "../desk/live-work";
import { MAX_ATTEMPT_HISTORIES, createLiveWorkProjection } from "../desk/live-work-projection";
import { startServer } from "../server";
import example from "./fixtures/desk-live-work-v1.json";

const PRINCIPAL = "principal@example.invalid";
const FIXTURE = example as LiveWorkSnapshot;

function controlledClock(now: number) {
  const callbacks = new Map<() => void, number>();
  return {
    now: () => now,
    schedule(at: number, callback: () => void) {
      callbacks.set(callback, at);
      return () => { callbacks.delete(callback); };
    },
    moveTo(to: number) { now = to; },
    advance(to: number) {
      now = to;
      for (const [callback, at] of callbacks) {
        if (at <= now) {
          callbacks.delete(callback);
          callback();
        }
      }
    },
    get scheduled() { return callbacks.size; },
  };
}

type WorkingRun = Extract<LiveWorkRun, { state: "working" }>;
const working = (id: string, details: Partial<WorkingRun> = {}): WorkingRun =>
  ({ id, source: "codex", sessionId: "session", state: "working", lastEvidenceAt: FIXTURE.observedAt, ...details });

describe("Desk Live work lifecycle", () => {
  const cleanup: (() => void)[] = [];

  afterEach(() => {
    for (const dispose of cleanup.splice(0).reverse()) dispose();
  });

  function start(archiveCapacity?: number) {
    const clock = controlledClock(FIXTURE.observedAt);
    const changes: { principal: string; at: number }[] = [];
    const projection = createLiveWorkProjection({
      principal: PRINCIPAL, clock, archiveCapacity, onChange: principal => changes.push({ principal, at: clock.now() }),
    });
    const db = initDatabase(":memory:");
    cleanup.push(projection.dispose, () => db.close());
    const server = startServer({
      ...DEFAULT_CONFIG, port: 0, governance: { principals: [PRINCIPAL], localPrincipal: PRINCIPAL },
    }, db, { liveWork: projection.access });
    cleanup.push(() => server.stop(true));

    return {
      clock, changes, projection,
      update(source: LiveWorkRun["source"], revision: number, runs?: readonly LiveWorkRun[], factRevision = revision) {
        projection.update({
          principal: PRINCIPAL, source, revision, state: "ready",
          ...(runs && { observations: runs.map(run => ({ revision: factRevision, run })) }),
        });
      },
      outage(source: LiveWorkRun["source"], revision: number, authorizedCompletedRunIds?: readonly string[]) {
        projection.update({ principal: PRINCIPAL, source, revision, state: "unavailable", authorizedCompletedRunIds });
      },
      async get(): Promise<LiveWorkSnapshot> {
        const response = await fetch(`http://127.0.0.1:${server.port}/api/desk/live-work`);
        expect(response.status).toBe(200);
        return response.json() as Promise<LiveWorkSnapshot>;
      },
    };
  }

  it("publishes all agreed clock transitions without source events or GET calls", async () => {
    const rig = start();
    for (const { source, state } of FIXTURE.sources) {
      if (state === "ready") rig.update(source, 1, FIXTURE.runs.filter(run => run.source === source));
    }
    expect(await rig.get()).toEqual(FIXTURE);
    rig.changes.length = 0;

    rig.clock.advance(10119999);
    expect(rig.changes).toHaveLength(0);
    rig.clock.advance(10120000);
    expect(rig.changes).toEqual([{ principal: PRINCIPAL, at: 10120000 }]);
    expect((await rig.get()).runs.map(({ id }) => id)).toEqual(["alpha", "beta", "gamma", "delta"]);

    rig.clock.advance(10280000);
    expect(rig.changes.at(-1)?.at).toBe(10280000);
    expect((await rig.get()).runs.find(({ id }) => id === "beta")).toMatchObject({ state: "dormant" });

    rig.clock.advance(10290000);
    expect(rig.changes.map(change => change.at)).toEqual([10120000, 10280000, 10290000]);
    expect(await rig.get()).toMatchObject({ spotlightRunId: null, runs: [
      { id: "gamma", state: "waiting", waitingOn: "principal" },
      { id: "alpha", state: "dormant" },
      { id: "beta", state: "dormant" },
      { id: "delta", state: "dormant" },
    ] });
    expect(rig.clock.scheduled).toBe(0);

    rig.update("codex", 2, [working("alpha", { lastEvidenceAt: rig.clock.now(), interacting: true })]);
    expect((await rig.get()).spotlightRunId).toBe("alpha");
    expect(rig.clock.scheduled).toBe(1);
    rig.projection.dispose();
    rig.clock.advance(10590000);
    expect(rig.clock.scheduled).toBe(0);
    expect(rig.changes.map(change => change.at)).toEqual([10120000, 10280000, 10290000, 10290000]);
    expect((await rig.get()).runs).toEqual([]);
  });

  it("uses explicit attempt links across reporters and sessions, and stable spotlight ordering", async () => {
    const rig = start();
    const first = working("a", { title: "Shared title", lastEvidenceAt: 9999999, interacting: true });
    const other = working("b", { title: "Shared title" });
    rig.update("codex", 1, [other, first]);
    expect((await rig.get()).spotlightRunId).toBe("a");

    rig.update("soma", 1, [
      { ...first, sessionId: "handover", interacting: false },
      working("retry", { source: "soma", title: "Shared title", parentRunId: "a" }),
      working("same-title", { source: "soma", title: "Shared title", project: "Unlinked" }),
    ], 2);
    const snapshot = await rig.get();
    expect(snapshot.spotlightRunId).toBe("b");
    expect(snapshot.runs.find(({ id }) => id === "a")?.sessionId).toBe("handover");
    expect(snapshot.runs.find(({ id }) => id === "retry")?.parentRunId).toBe("a");
    expect(snapshot.runs.find(({ id }) => id === "same-title")?.project).toBeUndefined();
    expect(snapshot.runs).toHaveLength(4);
  });

  it("omits ambiguous, dangling or cyclic relationships", async () => {
    const rig = start();
    rig.update("codex", 1, [
      working("a", { parentRunId: "b" }),
      working("b", { parentRunId: "a" }),
      working("c", { parentRunId: "missing" }),
      working("d", { parentRunId: "a", projectId: "p1", project: "Demo" }),
    ]);
    rig.update("soma", 1, [working("d", { parentRunId: "c", projectId: "p2", project: "Second" })]);
    for (const run of (await rig.get()).runs) {
      expect(run.parentRunId).toBeUndefined();
      expect(run.projectId).toBeUndefined();
    }
  });

  it("ignores presence-only, duplicate and stale observations, including after omission", async () => {
    const rig = start();
    const first = working("a");
    rig.update("codex", 1, [first], 4);
    rig.clock.advance(10010000);
    rig.update("codex", 2);
    rig.update("codex", 2, [working("other")], 8);
    rig.update("codex", 3, [working("a", { lastEvidenceAt: rig.clock.now() })], 3);
    expect(rig.changes).toHaveLength(1);
    rig.clock.advance(10300000);
    expect((await rig.get()).runs).toMatchObject([{ id: "a", state: "dormant", lastEvidenceAt: 10000000 }]);

    rig.update("codex", 4, []);
    rig.update("codex", 5, [first], 4);
    expect((await rig.get()).runs).toHaveLength(0);

    rig.update("codex", 6, [working("a", { lastEvidenceAt: rig.clock.now() })]);
    rig.update("codex", 7, [{ id: "a", source: "codex", sessionId: "session", state: "waiting", waitingOn: "principal" }]);
    rig.clock.advance(11000000);
    expect((await rig.get()).runs).toMatchObject([{ id: "a", state: "waiting", waitingOn: "principal" }]);
  });

  it("retains terminal outcomes without reopening an attempt on old reports or coverage loss", async () => {
    const rig = start();
    rig.update("codex", 1, [working("a", { title: "Released activity" })]);
    const terminal = { id: "a", source: "codex", sessionId: "session", state: "completed", endedAt: rig.clock.now(), outcome: "failed" } as const;
    rig.update("soma", 1, [terminal], 2);
    expect((await rig.get()).runs).toMatchObject([{ id: "a", state: "completed", outcome: "failed" }]);

    rig.update("soma", 2, [{ ...terminal, outcome: "succeeded" }], 3);
    expect((await rig.get()).runs).toMatchObject([{ id: "a", state: "completed", outcome: "failed" }]);

    rig.clock.advance(10600000);
    expect((await rig.get()).runs).toHaveLength(0);
    rig.outage("soma", 3);
    expect((await rig.get()).runs).toHaveLength(0);

    rig.update("codex", 2, [working("a", { lastEvidenceAt: rig.clock.now() }), working("retry", { lastEvidenceAt: rig.clock.now() })], 4);
    expect((await rig.get()).runs).toMatchObject([{ id: "retry", state: "working" }]);
    rig.outage("codex", 3);
    rig.update("codex", 4);
    expect((await rig.get()).runs).toHaveLength(0);
  });

  it("accepts a first terminal report older than an omitted working observation", async () => {
    const rig = start();
    rig.update("codex", 1, [working("a")], 2);
    rig.update("codex", 2, []);
    expect((await rig.get()).runs).toEqual([]);

    const terminal = {
      id: "a", source: "codex", sessionId: "session", state: "completed", endedAt: rig.clock.now(), outcome: "failed",
    } as const;
    rig.update("soma", 1, [terminal], 1);
    expect((await rig.get()).runs).toEqual([terminal]);

    rig.update("codex", 3, [working("a"), working("retry")], 3);
    expect((await rig.get()).runs).toEqual([
      working("retry"), { ...terminal, lastEvidenceAt: rig.clock.now() },
    ]);
  });

  for (const reporter of ["codex", "soma"] as const) {
    for (const omit of [false, true]) {
      it(`uses current handover facts for an older completion from ${reporter} ${omit ? "after omission" : "while observed"}`, async () => {
        const rig = start();
        const parent = working("parent");
        const current = working("a", { sessionId: "handover", title: "Current activity" });
        const old = {
          id: current.id, source: current.source, sessionId: "original", parentRunId: parent.id, projectId: "old-project",
          project: "Old project", title: "Old activity", milestones: ["Old milestone"],
          openSession: "/mc/?desk=conversation&conversation=00000000-0000-0000-0000-000000000001",
        };
        rig.update("codex", 1, [working(current.id, old), parent], 1);
        rig.update("codex", 2, [current, parent], 2);
        if (omit) rig.update("codex", 3, [parent]);

        const endedAt = rig.clock.now();
        const completed = { ...old, state: "completed", endedAt, outcome: "failed" } satisfies LiveWorkRun;
        rig.update(reporter, 4, reporter === "codex" ? [completed, parent] : [completed], 1);
        const currentDetails = reporter === "soma" && !omit
          ? { title: current.title, lastEvidenceAt: current.lastEvidenceAt }
          : {};
        expect((await rig.get()).runs).toEqual([parent, {
          id: current.id, source: current.source, sessionId: current.sessionId, state: "completed",
          endedAt, outcome: "failed", ...currentDetails,
        }]);
      });
    }
  }

  for (const reporter of ["codex", "soma"] as const) {
    it(`retains a delayed completion through repeated and stale reports from ${reporter}`, async () => {
      const rig = start();
      const activity = working("a");
      const terminal = {
        id: activity.id, source: activity.source, sessionId: activity.sessionId, state: "completed",
        endedAt: rig.clock.now(), outcome: "failed",
      } as const;
      rig.update("codex", 1, [activity], 3);
      rig.update("codex", 2, []);
      rig.update(reporter, 3, [terminal], 1);
      expect((await rig.get()).runs).toEqual([terminal]);
      rig.changes.length = 0;

      rig.update(reporter, 4, [terminal], 1);
      rig.update(reporter, 5, [activity], 2);
      rig.update(reporter, 6, [{ ...terminal, outcome: "succeeded" }], 2);
      expect((await rig.get()).runs).toEqual([terminal]);
      expect(rig.changes).toEqual([]);

      rig.update(reporter, 7, []);
      rig.update(reporter, 8, [terminal], 1);
      expect((await rig.get()).runs).toEqual([]);

      rig.update("codex", 9, [activity], 4);
      rig.update(reporter, 10, [terminal], 1);
      rig.update(reporter, 11, [terminal], 4);
      expect((await rig.get()).runs).toEqual([]);
      expect(rig.changes).toHaveLength(1);
    });
  }

  for (const difference of ["none", "time", "outcome"] as const) {
    it(`only preserves a delayed completion after reporter loss when confirmation matches its ${difference === "none" ? "time and outcome" : difference}`, async () => {
      const rig = start();
      const current = working("a", { sessionId: "current", title: "Current details" });
      const terminal = {
        id: current.id, source: current.source, sessionId: "earlier", state: "completed",
        endedAt: rig.clock.now(), outcome: "failed",
      } as const;
      rig.update("codex", 1, [current], 3);
      rig.update("soma", 1, [terminal], 1);
      const expected = {
        ...terminal, sessionId: current.sessionId, title: current.title, lastEvidenceAt: current.lastEvidenceAt,
      };
      expect((await rig.get()).runs).toEqual([expected]);

      const confirmation = {
        ...terminal, sessionId: "different", title: "Confirmation details",
        endedAt: difference === "time" ? terminal.endedAt - 1 : terminal.endedAt,
        outcome: difference === "outcome" ? "succeeded" : terminal.outcome,
      } satisfies LiveWorkRun;
      rig.update("ranger", 1, [confirmation], 1);
      rig.outage("soma", 2);
      expect((await rig.get()).runs).toEqual(difference === "none" ? [expected] : []);

      rig.outage("ranger", 2);
      rig.update("claude", 1, [terminal], 1);
      expect((await rig.get()).runs).toEqual([]);
    });
  }

  for (const firstReporter of ["codex", "soma"] as const) {
    it(`counts duplicate attempts once when ${firstReporter} reports them first`, async () => {
      const rig = start();
      const runs = Array.from({ length: 1_100 }, (_, index) => working(`shared-${index}`));
      const secondReporter = firstReporter === "codex" ? "soma" : "codex";
      rig.update(firstReporter, 1, runs);
      rig.update(secondReporter, 1, runs);

      const snapshot = await rig.get();
      expect(snapshot.sources.filter(({ source }) => source === "codex" || source === "soma"))
        .toEqual([{ source: "codex", state: "ready" }, { source: "soma", state: "ready" }]);
      expect(snapshot.runs).toHaveLength(runs.length);
      expect(new Set(snapshot.runs.map(({ id }) => id))).toEqual(new Set(runs.map(({ id }) => id)));
    });
  }

  it("accounts for the largest detail payload per attempt and keeps the per-source limit", async () => {
    const rig = start();
    const runs = Array.from({ length: 800 }, (_, index) => working(`shared-${index}`));
    const withDetails = (run: WorkingRun) => ({ ...run, milestones: ["first", "second"] });
    rig.update("codex", 1, runs.map((run, index) => index < 400 ? withDetails(run) : run));
    rig.update("soma", 1, runs.map((run, index) => index >= 400 ? withDetails(run) : run));
    const aggregated = await rig.get();
    expect(aggregated.sources.find(({ source }) => source === "soma")?.state).toBe("unavailable");
    expect(aggregated.runs).toHaveLength(runs.length);

    rig.update("ranger", 1, runs.map(withDetails));
    const oversized = await rig.get();
    expect(oversized.sources.find(({ source }) => source === "ranger")?.state).toBe("unavailable");
    expect(oversized.runs).toEqual(aggregated.runs);
  });

  for (const previouslyObserved of [false, true]) {
    it(`excludes ${previouslyObserved ? "overdue retained" : "already expired incoming"} completions from the aggregate budget`, async () => {
      const rig = start();
      const terminal = {
        id: "expired-0", source: "claude", sessionId: "session", state: "completed",
        endedAt: rig.clock.now(), outcome: "failed",
      } as const;
      const completions = Array.from({ length: 1_100 }, (_, index) => ({ ...terminal, id: `expired-${index}` }));
      if (previouslyObserved) rig.update("claude", 1, completions);
      rig.clock.moveTo(completionDeadline(terminal.endedAt));

      const active = Array.from({ length: 1_100 }, (_, index) =>
        working(`active-${index}`, { lastEvidenceAt: rig.clock.now() }));
      rig.update("codex", 1, active);
      if (!previouslyObserved) rig.update("claude", 1, completions);
      const snapshot = await rig.get();
      expect(snapshot.sources.filter(({ source }) => source === "codex" || source === "claude")
        .map(({ state }) => state)).toEqual(["ready", "ready"]);
      expect(snapshot.runs).toHaveLength(active.length);

      rig.update("claude", 2, [working(terminal.id, { source: "claude", lastEvidenceAt: rig.clock.now() })]);
      expect((await rig.get()).runs).toEqual(snapshot.runs);
    });
  }

  it("recovers a strict source with fresh work alongside a newer expired completion", async () => {
    const rig = start();
    const terminal = {
      id: "finished", source: "codex", sessionId: "session", state: "completed",
      endedAt: rig.clock.now(), outcome: "succeeded",
    } as const;
    const publish = (revision: number, terminalRevision: number, active?: WorkingRun) => {
      rig.projection.update({
        principal: PRINCIPAL, source: "codex", revision, state: "ready", strictReleaseRevisions: true,
        observations: [{ revision: terminalRevision, run: terminal }, ...(active ? [{ revision: 1, run: active }] : [])],
      });
    };
    publish(1, 1);
    expect((await rig.get()).runs).toEqual([terminal]);
    rig.outage("codex", 2);
    rig.clock.advance(completionDeadline(terminal.endedAt));
    const active = working("active", { lastEvidenceAt: rig.clock.now() });

    publish(3, 1, active);
    const replay = await rig.get();
    expect(replay.sources).toContainEqual({ source: "codex", state: "unavailable" });
    expect(replay.runs).toEqual([]);

    publish(4, 3, active);
    const recovered = await rig.get();
    expect(recovered.sources).toContainEqual({ source: "codex", state: "ready" });
    expect(recovered.runs).toEqual([active]);
    expect(recovered.spotlightRunId).toBe(active.id);

    publish(5, 3, active);
    expect(await rig.get()).toEqual(recovered);

    publish(6, 2, active);
    const stale = await rig.get();
    expect(stale.sources).toContainEqual({ source: "codex", state: "unavailable" });
    expect(stale.runs).toEqual([]);
  });

  it("reports unavailable and rejects all replays once the attempt archive is full", async () => {
    const rig = start(1);
    const old = working("old");
    rig.update("codex", 1, [old]);
    const batchSize = Math.floor(MAX_SNAPSHOT_ITEMS / 2);
    const batches = Math.ceil(MAX_ATTEMPT_HISTORIES / batchSize);
    for (let batchIndex = 0; batchIndex < batches; batchIndex++) {
      const count = Math.min(batchSize, MAX_ATTEMPT_HISTORIES - batchIndex * batchSize);
      const batch = Array.from({ length: count }, (_, index) => working(`batch-${batchIndex}-${index}`));
      rig.update("codex", 2 + batchIndex, batch);
    }
    const ready = await rig.get();
    expect(ready.sources.find(({ source }) => source === "codex")?.state).toBe("ready");
    expect(ready.runs.length).toBeGreaterThan(0);
    expect(rig.clock.scheduled).toBe(1);
    rig.update("codex", 2 + batches, [working("overflow")]);

    const exhausted = await rig.get();
    expect(exhausted.sources.every(({ state }) => state === "unavailable")).toBe(true);
    expect(exhausted.runs).toEqual([]);
    expect(exhausted.spotlightRunId).toBeNull();
    expect(rig.clock.scheduled).toBe(0);

    const changes = rig.changes.length;
    rig.update("codex", 3 + batches, [old], 1);
    rig.update("soma", 1, [working("new", { source: "soma" })]);
    expect(await rig.get()).toEqual(exhausted);
    expect(rig.changes).toHaveLength(changes);
  });

  it("rejects stale activity and replacement completions after history is evicted", async () => {
    const rig = start();
    const terminal = {
      id: "finished", source: "codex", sessionId: "session", state: "completed", endedAt: rig.clock.now(), outcome: "failed",
    } as const;
    const waiting = {
      id: "obsolete-wait", source: "codex", sessionId: "latest", state: "waiting", waitingOn: "principal",
    } as const;
    rig.update("codex", 1, [terminal, waiting], 2);
    expect((await rig.get()).runs).toEqual([waiting, terminal]);

    const withdrawn = working("withdrawn", { source: "claude" });
    rig.update("claude", 1, [withdrawn]);
    rig.outage("claude", 2);
    rig.update("claude", 3);
    rig.clock.advance(terminal.endedAt + 600_000);

    const batchSize = Math.floor(MAX_SNAPSHOT_ITEMS / 2);
    const batchCount = Math.ceil((MAX_ATTEMPT_HISTORIES + 1) / batchSize);
    const firstBatchRevision = 2;
    for (let batchIndex = 0; batchIndex < batchCount; batchIndex++) {
      const batch = Array.from({ length: batchSize }, (_, index) =>
        working(`batch-${batchIndex}-${index}`, { lastEvidenceAt: rig.clock.now() }));
      rig.update("codex", firstBatchRevision + batchIndex, batch);
    }

    const retry = working("retry", { lastEvidenceAt: rig.clock.now() });
    const nextRevision = firstBatchRevision + batchCount;
    rig.update("codex", nextRevision, [waiting], 2);
    expect((await rig.get()).runs).toEqual([]);
    rig.update("codex", nextRevision + 1, [working(terminal.id, { lastEvidenceAt: rig.clock.now() }), retry]);
    expect(await rig.get()).toMatchObject({ spotlightRunId: retry.id, runs: [retry] });
    rig.update("soma", 1, [{ ...terminal, endedAt: rig.clock.now(), outcome: "succeeded" }], 9);
    expect((await rig.get()).runs).toEqual([retry]);

    rig.update("soma", 2, [
      { ...waiting, source: "soma", sessionId: "collision" },
      { ...withdrawn, lastEvidenceAt: rig.clock.now() },
    ], 9);
    expect((await rig.get()).runs).toEqual([retry]);

    const lateCompletion = { ...terminal, id: waiting.id, endedAt: rig.clock.now() } as const;
    rig.update("soma", 3, [lateCompletion], 1);
    expect((await rig.get()).runs).toEqual([retry, { ...lateCompletion, sessionId: waiting.sessionId }]);
  });

  it("withholds conflicting sessions after the canonical reporter omits an attempt", async () => {
    const rig = start();
    const canonical = working("a", { sessionId: "canonical", interacting: true });
    const conflicting = { ...canonical, sessionId: "conflicting" };
    rig.update("codex", 1, [canonical], 7);
    rig.update("soma", 1, [conflicting], 7);
    expect((await rig.get()).runs).toEqual([canonical]);

    rig.update("codex", 2, []);
    expect(await rig.get()).toMatchObject({ runs: [], spotlightRunId: null });
    rig.update("soma", 2, [conflicting], 7);
    expect((await rig.get()).runs).toEqual([]);
    rig.update("soma", 3, [conflicting], 8);
    expect((await rig.get()).runs).toEqual([conflicting]);
  });

  it("rejects a replay of omitted current activity when another reporter retains only an older revision", async () => {
    const rig = start();
    const activity = working("a", { interacting: true });
    rig.update("codex", 1, [activity], 1);
    rig.update("soma", 1, [activity], 1);
    rig.update("codex", 2, [activity], 2);
    rig.update("codex", 3, []);
    expect((await rig.get()).runs).toEqual([]);

    rig.update("codex", 4, [activity], 2);
    expect(await rig.get()).toMatchObject({ runs: [], spotlightRunId: null });
    rig.update("codex", 5, [activity], 3);
    expect((await rig.get()).spotlightRunId).toBe(activity.id);
  });

  it("rejects relabelled and third-party observations after the owner withdraws authorization", async () => {
    const rig = start();
    const active = working("active");
    const withdrawn = {
      id: "withdrawn", source: "codex", sessionId: "original", state: "completed",
      endedAt: rig.clock.now(), outcome: "failed",
    } as const;
    const retained = { ...withdrawn, id: "retained" };
    rig.update("codex", 1, [active, withdrawn, { ...retained, title: "Released while ready" }], 2);

    const collision = { ...withdrawn, source: "soma", sessionId: "replacement", outcome: "succeeded" } as const;
    rig.update("soma", 1, [collision], 3);
    expect((await rig.get()).runs).toEqual([active, { ...retained, title: "Released while ready" }, withdrawn]);

    rig.outage("codex", 2, [retained.id]);
    rig.update("soma", 2, [collision], 1);
    expect((await rig.get()).runs).toEqual([retained]);

    rig.update("codex", 3);
    rig.update("soma", 3, [{ ...active, sessionId: "replayed" }, withdrawn, { ...retained, title: "Replayed detail" }], 9);
    expect((await rig.get()).runs).toEqual([retained]);

    rig.update("codex", 4, [active], 2);
    expect((await rig.get()).runs).toEqual([]);
    rig.update("codex", 5, [active], 3);
    expect((await rig.get()).runs).toEqual([active]);
  });

  it("only resolves relationships and project labels from the canonical session", async () => {
    const rig = start();
    const canonical = working("a", { sessionId: "canonical" });
    const linked = { ...canonical, parentRunId: "parent", projectId: "project" };
    rig.update("codex", 1, [canonical, working("parent")]);
    rig.update("soma", 1, [{ ...linked, sessionId: "conflicting", project: "Conflicting label" }]);
    expect((await rig.get()).runs.find(run => run.id === canonical.id)).toEqual(canonical);

    rig.update("ranger", 1, [linked]);
    expect((await rig.get()).runs.find(run => run.id === canonical.id)).toEqual(linked);
  });

  it("uses fresh links and the canonical session for equal revisions", async () => {
    const rig = start();
    const first = working("first", { source: "ranger", sessionId: "canonical", parentRunId: "parent", projectId: "p1" });
    rig.update("ranger", 1, [first, working("parent", { source: "ranger" })]);
    rig.update("soma", 1, [{ ...first, sessionId: "conflicting" }]);
    expect((await rig.get()).runs.find(run => run.id === "first")).toMatchObject({
      sessionId: "canonical", parentRunId: "parent", projectId: "p1",
    });

    rig.update("ranger", 2, [
      working("first", { source: "ranger", sessionId: "handover" }),
      working("parent", { source: "ranger" }),
    ]);
    const updated = (await rig.get()).runs.find(run => run.id === "first");
    expect(updated?.sessionId).toBe("handover");
    expect(updated?.parentRunId).toBeUndefined();
    expect(updated?.projectId).toBeUndefined();
  });

  for (const terminalFirst of [true, false]) {
    it(`preserves first terminal facts across reporters with terminal arriving ${terminalFirst ? "first" : "second"}`, async () => {
      const rig = start();
      rig.update("codex", 1);
      const terminal = { id: "a", source: "codex", sessionId: "session", state: "completed", endedAt: rig.clock.now() - 1, outcome: "cancelled" } as const;
      const complete = () => rig.update("soma", 1, [terminal], 1);
      const live = () => rig.update("codex", 2, [working("a")], 2);
      if (terminalFirst) {
        complete();
        live();
      } else {
        live();
        complete();
      }
      expect((await rig.get()).runs).toMatchObject([terminal]);
      rig.outage("soma", 2);
      expect((await rig.get()).runs).toHaveLength(0);

      rig.update("ranger", 1, [{ ...terminal, endedAt: rig.clock.now(), outcome: "succeeded" }], 3);
      expect((await rig.get()).runs).toEqual([]);
      rig.update("ranger", 2, [terminal], 3);
      expect((await rig.get()).runs).toMatchObject([terminal]);
      rig.clock.advance(terminal.endedAt + 600_000);
      expect((await rig.get()).runs).toHaveLength(0);
    });
  }

  it("keeps only explicitly authorized minimal completions during coverage loss", async () => {
    const rig = start();
    const terminal = {
      id: "complete", source: "codex", sessionId: "session", state: "completed", endedAt: rig.clock.now(), outcome: "cancelled",
    } as const;
    rig.update("codex", 1, [{ ...terminal, title: "Released activity", projectId: "p1" }, working("active")]);
    rig.outage("codex", 2, [terminal.id, "active", "unknown"]);
    const snapshot = await rig.get();
    expect(snapshot.sources[0]).toEqual({ source: "codex", state: "unavailable" });
    expect(snapshot.runs).toEqual([terminal]);
    expect(snapshot.spotlightRunId).toBeNull();

    rig.update("codex", 3, []);
    expect((await rig.get()).runs).toHaveLength(0);
    expect(rig.clock.scheduled).toBe(0);
  });

  it("keeps the first non-owner session at equal revisions until the owner supplies one", async () => {
    const rig = start();
    rig.update("codex", 1, [working("parent"), working("other")]);
    rig.update("soma", 1, [working("a", { sessionId: "first", parentRunId: "parent" })], 7);
    expect((await rig.get()).runs.find(run => run.id === "a")).toMatchObject({ sessionId: "first", parentRunId: "parent" });

    rig.update("claude", 1, [working("a", { sessionId: "conflicting", parentRunId: "other" })], 7);
    const correlated = (await rig.get()).runs.find(run => run.id === "a");
    expect(correlated?.sessionId).toBe("first");
    expect(correlated?.parentRunId).toBe("parent");

    rig.update("codex", 2, [working("a", { sessionId: "canonical" })], 7);
    expect((await rig.get()).runs.find(run => run.id === "a")).toMatchObject({ sessionId: "canonical" });
  });

  it("retains an authorized minimum completion confirmed by another reporter when the owner goes offline", async () => {
    const rig = start();
    rig.update("codex", 1, [working("a")]);
    const terminal = {
      id: "a", source: "codex", sessionId: "session", state: "completed", endedAt: rig.clock.now(), outcome: "failed",
    } as const;
    rig.update("soma", 1, [{ ...terminal, title: "Released activity" }], 2);
    rig.outage("codex", 2, ["a"]);
    expect((await rig.get()).runs).toEqual([terminal]);

    rig.clock.advance(terminal.endedAt + 600_000);
    expect((await rig.get()).runs).toHaveLength(0);
  });

  it("withholds source content and strips parent links on coverage loss, even across reporters", async () => {
    const rig = start();
    rig.update("codex", 1, [working("a")]);
    rig.update("soma", 1, [working("a", { title: "Released activity" }), working("b", { source: "soma", parentRunId: "a" })], 2);
    rig.projection.update({
      principal: "other@example.invalid", source: "soma", revision: 2, state: "unavailable",
    });
    expect((await rig.get()).spotlightRunId).toBe("a");

    rig.outage("codex", 2);
    const unavailable = await rig.get();
    expect(unavailable.sources[0]).toEqual({ source: "codex", state: "unavailable" });
    expect(unavailable.runs).toMatchObject([{ id: "b", state: "working" }]);
    expect(unavailable.runs[0]?.parentRunId).toBeUndefined();
    rig.update("codex", 3);
    expect((await rig.get()).runs.map(({ id }) => id)).toEqual(["b"]);
  });
});
