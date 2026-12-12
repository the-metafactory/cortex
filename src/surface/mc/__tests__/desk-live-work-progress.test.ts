import { afterEach, describe, expect, it, mock } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DESK_LIVE_WORK_PATH } from "../../../desk-api/routes";
import type { LiveWorkRun, LiveWorkSnapshot } from "../../../desk-api/wire/live-work";
import { startMissionControl, type StartMissionControlOptions } from "../embed";
import { createLiveWorkIdentity } from "../desk/live-work-identity";
import type { LiveWorkSessionProvider } from "../desk/live-work-sessions";
import type { LiveWorkProgress, LiveWorkProgressRelease } from "../desk/live-work-progress";
import { omitRunProgress, readProgressReferences, releaseRunProgress } from "../desk/live-work-progress";
import { connectWebSocket } from "./fixtures/websocket-client";

const principal = "principal@example.invalid";
const privatePath = "/private/example/repo";
const transcript = "Unreleased transcript fixture";
const command = "--seed-private-sentinel";
const openSession = "/mc/?desk=conversation&conversation=00000000-0000-4000-8000-000000000001";
const href = "https://github.com/example/demo/pull/1";
const labels = new Map([["opens", "Opens"], ["fits", "Fits"], ["legacy", "Legacy layout"], ["print", "Print"]]);
const claim = {
  criteria: [
    { id: "a", labelRef: "opens", state: "passed", verificationRef: "opening" },
    { id: "b", labelRef: "fits", state: "passed", verificationRef: "sizing" },
    { id: "c", labelRef: "legacy", state: "dropped" },
    { id: "d", labelRef: "print", state: "deferred" },
  ],
  activityRef: "checking",
  openSessionRef: "session",
} satisfies LiveWorkProgress;

function working(id: string): LiveWorkRun {
  return { id, source: "codex", sessionId: "s0", state: "working", lastEvidenceAt: Date.now(), phase: "Verify" };
}

const receipts = new Map([
  ["opening", {
    principal, source: "codex", runId: "alpha", sessionId: "s0", criterionId: "a",
    outcome: "passed", summary: "Browser test passed", href,
  }],
  ["sizing", {
    principal, source: "codex", runId: "beta", sessionId: "s0", criterionId: "b",
    outcome: "failed", summary: "Sizing check failed", href: "https://example.invalid/unreleased",
  }],
] as const);

function releaseFor(overrides: Partial<LiveWorkProgressRelease> = {}): LiveWorkProgressRelease {
  return {
    criterionLabel: (context, ref) => context.principal === principal ? labels.get(ref) : undefined,
    verification: (_context, ref) => ref === "opening" || ref === "sizing" ? receipts.get(ref) : undefined,
    activity: (context, ref) => context.runId === "alpha" && ref === "checking" ? "Checking both display sizes" : undefined,
    openSession: (context, ref) => context.runId === "alpha" && ref === "session" ? openSession : undefined,
    ...overrides,
  };
}

describe("Desk Live work progress", () => {
  let mc: Awaited<ReturnType<typeof startMissionControl>> | undefined;
  let dir: string | undefined;
  let socket: ReturnType<typeof connectWebSocket> | undefined;

  afterEach(async () => {
    try {
      await socket?.close();
    } finally {
      socket = undefined;
      await mc?.stop();
    }
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  async function start(
    policy: LiveWorkProgressRelease,
    options: Pick<StartMissionControlOptions, "onLiveWorkChange" | "liveWorkSessionProviders"> = {},
  ) {
    dir = mkdtempSync(join(tmpdir(), "desk-live-work-progress-"));
    const configPath = join(dir, "mc.yaml");
    writeFileSync(configPath, `port: 0
governance:
  principals: [${principal}]
  local_principal: ${principal}
hooks:
  rawEventsDir: ${join(dir, "unused")}
`);
    mc = await startMissionControl({ configPath, dbPath: join(dir, "mc.db"), releaseLiveWorkProgress: policy, ...options });
    const projection = mc.liveWorkForPrincipal(principal);
    if (!projection) throw new Error("Expected an authorized Live work projection");
    const link = `http://127.0.0.1:${mc.port}${DESK_LIVE_WORK_PATH}`;
    return { projection, link, db: mc.db };
  }

  it("publishes one verified pass of four alongside separate child progress and ignores replay", async () => {
    const { projection, link } = await start(releaseFor());
    const parentRun = {
      ...working("alpha"),
      activity: privatePath,
      openSession: `javascript:${command}`,
      transcript,
    };
    const childRun = {
      ...working("beta"), parentRunId: "alpha", state: "completed", outcome: "succeeded", endedAt: Date.now(),
    } satisfies LiveWorkRun;
    const claimWithRawFields = { ...claim, criteria: claim.criteria.map(value => ({ ...value, transcript, command })) };
    const observations = [
      { revision: 1, run: parentRun, progress: claimWithRawFields },
      { revision: 1, run: childRun, progress: { criteria: [
        { id: "b", labelRef: "fits", state: "failed", verificationRef: "sizing" },
      ] } satisfies LiveWorkProgress },
      { revision: 1, run: working("gamma") },
    ];
    projection.update({ principal, source: "codex", state: "ready", revision: 1, observations });
    projection.update({ principal, source: "codex", state: "ready", revision: 2, observations });
    projection.update({
      principal: "denied@example.invalid", source: "codex", state: "ready", revision: 3,
      observations: [{ revision: 2, run: working("denied"), progress: claim }],
    });
    const response = await fetch(link);
    expect(response.status).toBe(200);
    const raw = await response.text();
    for (const forbidden of [privatePath, transcript, command, "example.invalid/unreleased", "verificationRef"]) {
      expect(raw).not.toContain(forbidden);
    }
    const { runs } = JSON.parse(raw) as LiveWorkSnapshot;
    expect(runs.find(run => run.id === "alpha")).toMatchObject({
      phase: "Verify", activity: "Checking both display sizes", openSession,
      criteria: [
        { id: "a", label: "Opens", state: "passed", evidence: { summary: "Browser test passed", href } },
        { id: "b", label: "Fits", state: "pending" },
        { id: "c", label: "Legacy layout", state: "dropped" },
        { id: "d", label: "Print", state: "deferred" },
      ],
    });
    expect(runs.find(run => run.id === "beta")?.criteria).toEqual([
      { id: "b", label: "Fits", state: "failed", evidence: { summary: "Sizing check failed" } },
    ]);
    expect(runs.find(run => run.id === "gamma")).toMatchObject({ phase: "Verify" });
    expect(runs.find(run => run.id === "gamma")?.criteria).toBeUndefined();
    expect(runs.some(run => run.id === "denied")).toBeFalse();
    expect((await fetch(link, { headers: { "cf-access-authenticated-user-email": "denied@example.invalid" } })).status).toBe(403);
  });

  it("releases session provider progress by exact opaque identity and rejects changed references on replay", async () => {
    const nativeRun = "synthetic-private-run";
    const nativeSession = "synthetic-private-session";
    type Publish = Parameters<LiveWorkSessionProvider["subscribe"]>[0];
    let publish: Publish | undefined;
    const denied = mock(() => () => {});
    const sessionProviders: LiveWorkSessionProvider[] = [
      { principal, source: "codex", subscribe: listener => { publish = listener; return () => {}; } },
      { principal: "denied@example.invalid", source: "claude", subscribe: denied },
    ];
    let revoked = false;
    const { projection, link, db } = await start(releaseFor({
      criterionLabel: (context, ref) => !revoked && context.runId === receipt.runId ? labels.get(ref) : undefined,
      verification: (_context, ref) => !revoked && ref === "opening" ? receipt : undefined,
      activity: () => undefined,
      openSession: () => undefined,
    }), { liveWorkSessionProviders: sessionProviders });
    const identify = createLiveWorkIdentity(db, principal);
    const receipt = {
      principal, source: "codex", runId: identify("codex", "run", nativeRun),
      sessionId: identify("codex", "session", nativeSession), criterionId: "a",
      outcome: "passed", summary: "Browser test passed", href,
    } as const;
    if (!publish) throw new Error("Expected the authorized session provider to subscribe");
    expect(denied).not.toHaveBeenCalled();
    const observed = {
      runId: nativeRun, sessionId: nativeSession, revision: 1,
      state: "working", lastEvidenceAt: Date.now(), phase: "Verify",
      activity: privatePath, transcript, command,
      progress: { ...claim, transcript },
    } as const;
    const socketUrl = new URL("/ws/desk/live-work", link);
    socketUrl.protocol = "ws:";
    socket = connectWebSocket(socketUrl);
    expect(await socket.opened()).toBe(true);
    const changed = '{"type":"desk.live-work.changed","version":1}';
    publish({ state: "ready", observations: [observed] });
    await socket.waitForFrames(1);
    expect(socket.frames).toEqual([changed]);
    const response = await fetch(link);
    expect(response.status).toBe(200);
    const raw = await response.text();
    const snapshot = JSON.parse(raw) as LiveWorkSnapshot;
    expect(snapshot.runs[0]).toMatchObject({
      id: receipt.runId, sessionId: receipt.sessionId,
      criteria: [
        { id: "a", state: "passed", evidence: { summary: receipt.summary, href } },
        { id: "b", state: "pending" },
        { id: "c", state: "dropped" },
        { id: "d", state: "deferred" },
      ],
    });
    for (const forbidden of [nativeRun, nativeSession, privatePath, transcript, command, "verificationRef"]) {
      expect(raw).not.toContain(forbidden);
    }

    revoked = true;
    const afterRevocation = await fetch(link).then(result => result.json()) as LiveWorkSnapshot;
    expect(afterRevocation.runs[0]?.criteria).toBeUndefined();
    expect(afterRevocation.runs[0]?.phase).toBe("Verify");
    await socket.waitForFrames(2);
    expect(socket.frames).toEqual([changed, changed]);

    revoked = false;
    const afterGrant = await fetch(link).then(result => result.json()) as LiveWorkSnapshot;
    expect(afterGrant.runs[0]?.criteria).toEqual(snapshot.runs[0]?.criteria);
    await socket.waitForFrames(3);
    expect(socket.frames).toEqual([changed, changed, changed]);

    revoked = true;
    projection.invalidateProgress();
    await socket.waitForFrames(4);
    expect(socket.frames).toEqual([changed, changed, changed, changed]);
    publish({ state: "ready", observations: [observed] });
    const withdrawn = await fetch(link).then(result => result.json()) as LiveWorkSnapshot;
    expect(withdrawn.runs[0]?.criteria).toBeUndefined();
    expect(withdrawn.runs[0]?.phase).toBe("Verify");

    publish({ state: "ready", observations: [{ ...observed, progress: { ...claim, openSessionRef: "replacement" } }] });
    const conflict = await fetch(link).then(result => result.json()) as LiveWorkSnapshot;
    expect(conflict.sources).toContainEqual({ source: "codex", state: "unavailable" });
    expect(conflict.runs).toEqual([]);
  });

  async function startWithReleasedProgress(policy: LiveWorkProgressRelease) {
    const changes: string[] = [];
    const { projection, link } = await start(policy, { onLiveWorkChange: changed => changes.push(changed) });
    const update = { principal, source: "codex", state: "ready", revision: 1, observations: [
      { revision: 1, run: working("alpha"), progress: claim },
    ] } as const;
    projection.update(update);
    expect((await fetch(link).then(response => response.text()))).toContain("Browser test passed");
    return { projection, link, changes, update };
  }

  it("revokes cached releases immediately and keeps them withdrawn after same-revision replay", async () => {
    let granted = true;
    const base = releaseFor();
    const { projection, link, changes, update } = await startWithReleasedProgress({
      criterionLabel: (context, ref) => granted ? base.criterionLabel(context, ref) : undefined,
      verification: (context, ref) => granted ? base.verification(context, ref) : undefined,
      activity: (context, ref) => granted ? base.activity?.(context, ref) : undefined,
      openSession: (context, ref) => granted ? base.openSession?.(context, ref) : undefined,
    });

    granted = false;
    const priorChanges = changes.length;
    projection.invalidateProgress();
    expect(changes.slice(priorChanges)).toEqual([principal]);
    projection.update(update);
    projection.update({ ...update, revision: 2 });
    const { runs } = await fetch(link).then(response => response.json()) as LiveWorkSnapshot;
    expect(runs).toEqual([update.observations[0].run]);
  });

  it("withdraws previously released details when the policy throws during an update", async () => {
    let broken = false;
    const base = releaseFor();
    const { projection, link, changes, update } = await startWithReleasedProgress({
      ...base,
      verification: (context, ref) => {
        if (broken) throw new Error(transcript);
        return base.verification(context, ref);
      },
    });

    broken = true;
    const priorChanges = changes.length;
    projection.update({ ...update, revision: 2 });
    expect(changes.slice(priorChanges)).toEqual([principal]);
    const { runs } = await fetch(link).then(response => response.json()) as LiveWorkSnapshot;
    expect(runs).toEqual([update.observations[0].run]);
  });

  it.each([
    { runId: "beta" }, { source: "soma" as const }, { criterionId: "b" },
    { principal: "denied@example.invalid" }, { sessionId: "older" }, { outcome: "failed" as const },
  ])("treats a mismatched verification as pending", mismatch => {
    const released = releaseRunProgress(working("alpha"), claim, principal, releaseFor({
      verification: () => ({ ...receipts.get("opening")!, ...mismatch }),
    }));
    expect(released.criteria?.[0]).toEqual({ id: "a", label: "Opens", state: "pending" });
    expect(released.criteria).toHaveLength(4);
  });

  it("ignores unreleased records, arbitrary claims, unsafe navigation and duplicate criteria", () => {
    const run = {
      ...working("alpha"),
      activity: privatePath,
      openSession: `javascript:${command}`,
      criteria: [{ id: "a", label: transcript, state: "passed" as const, evidence: { summary: privatePath } }],
    };
    const policy = releaseFor({
      verification: () => undefined,
      openSession: () => `${openSession}&path=${privatePath}`,
      activity: () => undefined,
    });
    const safeRun = omitRunProgress(run);
    const released = releaseRunProgress(safeRun, claim, principal, policy);
    expect(released.criteria?.[0]).toEqual({ id: "a", label: "Opens", state: "pending" });
    expect(released.activity).toBeUndefined();
    expect(released.openSession).toBeUndefined();
    expect(safeRun.criteria).toBeUndefined();
    expect(readProgressReferences({ activityRef: privatePath })).toEqual({});
    expect(releaseRunProgress(safeRun, claim, "denied@example.invalid", policy).criteria).toBeUndefined();
    expect(releaseRunProgress(safeRun, { criteria: [claim.criteria[0]!, claim.criteria[0]!] }, principal, policy).criteria).toBeUndefined();
  });
});
