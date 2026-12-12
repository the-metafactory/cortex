import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type { LiveWorkRun } from "../../../desk-api/wire/live-work";
import { createLiveWorkIdentity } from "../desk/live-work-identity";
import { createRangerPlacement } from "../desk/sources/ranger-placement";
import fixture from "./fixtures/ranger-placement-v1.json";

const initial = Date.parse(fixture.generatedAt);
const principal = "local";
function rig() {
  const db = new Database(":memory:");
  const identify = createLiveWorkIdentity(db, principal);
  db.close();
  let now = initial;
  const projection = createRangerPlacement(principal, identify, () => now);
  const update = (observations: unknown[], runs?: LiveWorkRun[], at = now) =>
    projection.update({ placement: { ...fixture, generatedAt: new Date(at).toISOString(), observations }, generatedAt: at, runs });
  const snapshot = () => projection.snapshot(principal);
  return { projection, identify, update, snapshot, tick(ms = 1) { now += ms; } };
}

function source(state: string) {
  const row = fixture.observations.find(item => item.state === state);
  if (!row) throw Error("Missing producer fixture");
  return row;
}

test("Ranger fixture retains separate decisions and recovery stages under installation identities", () => {
  const { projection, identify, update, snapshot } = rig();
  expect(update(fixture.observations)).toBe(true);
  const result = snapshot();
  expect(result.coverage).toBe("ready");
  expect(result.observations.map<string>(row => row.state).sort()).toEqual(fixture.observations.map(row => row.state).sort());
  const assigned = result.observations.find(row => row.runId === identify("ranger", "run", "attempt-0"));
  expect(assigned?.sessionId).toBe(identify("ranger", "session", "session-0"));
  expect(assigned?.targets[0]).toMatchObject({ decision: "selected", alias: "Atlas", ageMs: 10 });
  const refused = result.observations.find(row => row.state === "refused");
  expect(refused).not.toHaveProperty("runId");
  expect(refused).not.toHaveProperty("sessionId");
  const serialized = JSON.stringify(result);
  for (const row of fixture.observations) {
    for (const id of [row.requestId, row.attemptId, row.sessionId, row.revision]) if (id) expect(serialized).not.toContain(id);
  }
  expect(projection.snapshot("another")).toMatchObject({ coverage: "unavailable", observations: [] });
  expect(update(fixture.observations)).toBe(false);
});

test("missing, stale and contradictory feed generations require fresh reconciliation", () => {
  const { projection, update, snapshot, tick } = rig();
  expect(snapshot().coverage).toBe("unavailable");
  expect(update([])).toBe(true);
  expect(snapshot()).toMatchObject({ coverage: "ready", observations: [] });
  expect(update(fixture.observations)).toBe(true);
  expect(snapshot().coverage).toBe("unavailable");
  update([]);
  expect(snapshot().coverage).toBe("unavailable");
  tick();
  update(fixture.observations);
  expect(snapshot().coverage).toBe("ready");
  projection.update(undefined);
  update(fixture.observations);
  expect(snapshot().coverage).toBe("unavailable");
  tick();
  update(fixture.observations);
  expect(snapshot().coverage).toBe("ready");
  tick(300_000);
  expect(snapshot().coverage).toBe("unavailable");
  update([], undefined, initial);
  expect(snapshot().coverage).toBe("unavailable");
});

test("principal waits use the matching Live work key exactly once, dependencies get none", () => {
  const { identify, update, snapshot, tick } = rig();
  const run: LiveWorkRun = {
    id: identify("ranger", "run", "attempt-0"), sessionId: identify("ranger", "session", "session-0"),
    source: "ranger", state: "waiting", waitingOn: "principal", attentionKey: "ranger:example/project#7",
  };
  update(fixture.observations, [run]);
  expect(snapshot().observations.filter(row => row.attentionKey)).toHaveLength(1);
  expect(snapshot().observations[0]?.attentionKey).toBe(run.attentionKey);
  tick();
  update(fixture.observations, [{ ...run, waitingOn: "other", attentionKey: undefined }]);
  expect(snapshot().observations.some(row => row.attentionKey)).toBe(false);
  tick();
  update(fixture.observations, [{ ...run, sessionId: "another" }]);
  expect(snapshot().coverage).toBe("unavailable");
});

test("unknown fields, duplicate identities and unsupported claims cannot confer success", () => {
  const verified = source("verified");
  const assigned = source("assigned");
  for (const rows of [
    [verified, verified], [verified, { ...verified, requestId: "b".repeat(64) }],
    [{ ...verified, receipt: "unknown" }], [{ ...verified, adopted: undefined }],
    [{ ...verified, revision: undefined }], [{ ...verified, sessionId: undefined }],
    [{ ...verified, generation: 0 }], [{ ...verified, state: "cancelled" }],
    [{ ...assigned, receipt: "validated" }], [{ ...assigned, privateNote: "private" }],
    [{ ...assigned, targets: [{ decision: "selected", alias: "/private/path" }] }],
    [{ ...source("refused"), sessionId: "fabricated" }],
  ]) {
    const { update, snapshot } = rig();
    update(rows);
    expect(snapshot().coverage).toBe("unavailable");
  }
});

test("session handover, generation changes and revision mismatches cannot transfer evidence", () => {
  const pending = source("awaiting-verification");
  const approved = { ...pending, state: "verified", adopted: true, verified: true };
  for (const change of [{ revision: "a".repeat(64) }, { generation: 4 }, { sessionId: "new" }, { attemptId: "new" }]) {
    const { update, snapshot, tick } = rig();
    update([pending]);
    expect(snapshot().coverage).toBe("ready");
    tick();
    update([{ ...approved, ...change }]);
    expect(snapshot().coverage).toBe("unavailable");
  }
  const { update, snapshot, tick } = rig();
  update([pending]);
  tick();
  update([approved]);
  expect(snapshot().observations[0]?.verified).toBe(true);
  tick();
  const handed = { ...pending, sessionId: "next", state: "unknown", receipt: "unknown", revision: undefined };
  update([handed]);
  expect(snapshot().observations[0]?.verified).toBeUndefined();
  expect(snapshot().coverage).toBe("ready");
  tick();
  update([{ ...approved, sessionId: "next" }]);
  expect(snapshot().coverage).toBe("unavailable");
  tick();
  update([{ ...source("assigned"), requestId: "a".repeat(64), attemptId: "retry", sessionId: "new", generation: 4 }]);
  expect(snapshot().coverage).toBe("ready");
});

test("sample and project budget expiry are independent from freshness of the reading", () => {
  const { update, snapshot, tick } = rig();
  const budget = { freshness: "fresh", readAt: initial - 30, validUntil: initial + 200, resetsAt: initial + 5000, spentUsd: 11, limitUsd: 50 };
  const row = { ...source("assigned"), slot: "held", cleanup: "pending", budget };
  update([row]);
  expect(snapshot().observations[0]).toMatchObject({ slot: "held", cleanup: "pending", budget: { ageMs: 30, spentUsd: 11 } });
  tick(110);
  expect(snapshot().observations[0]?.targets[0]).not.toHaveProperty("ageMs");
  expect(snapshot().observations[0]?.budget?.freshness).toBe("fresh");
  tick(100);
  const expired = snapshot().observations[0]?.budget;
  expect(expired).toMatchObject({ freshness: "expired", ageMs: 240 });
  expect(expired).not.toHaveProperty("spentUsd");
});

test("an attempt cannot reroute, reclaim an earlier request or borrow a retired session", () => {
  const first = source("assigned");
  const next = { ...first, requestId: "c".repeat(64), sessionId: "replacement" };
  for (const stale of [first, { ...next, requestId: "b".repeat(64), sessionId: first.sessionId },
    { ...next, targets: [{ alias: "Elsewhere", decision: "selected" }] }]) {
    const { update, snapshot, tick } = rig();
    update([first]);
    tick();
    update([next]);
    expect(snapshot().coverage).toBe("ready");
    tick();
    update([stale]);
    expect(snapshot().coverage).toBe("unavailable");
  }
});

test("cancellation and a failed receipt cannot turn into verified success through replay", () => {
  const approved = source("verified");
  for (const state of ["cancelled", "failed"] as const) {
    const { update, snapshot, tick } = rig();
    update([{ ...approved, state, revision: undefined, adopted: undefined, verified: undefined }]);
    expect(snapshot().observations[0]?.state).toBe(state);
    tick();
    update([approved]);
    expect(snapshot().coverage).toBe("unavailable");
  }
});

test("a session belonging to a different current Ranger attempt cannot certify an unrelated request", () => {
  const { identify, update, snapshot } = rig();
  const row = source("verified");
  update([row], [{
    id: identify("ranger", "run", "another"), sessionId: identify("ranger", "session", "session-5"),
    source: "ranger", state: "dormant",
  }]);
  expect(snapshot().coverage).toBe("unavailable");
});

test("changing a request cannot replace a revision or erase a terminal attempt", () => {
  const pending = source("awaiting-verification");
  const replacement = { ...pending, requestId: "c".repeat(64), state: "verified", revision: "a".repeat(64), verified: true, adopted: true };
  for (const state of ["awaiting-verification", "cancelled", "failed"]) {
    for (const sessionId of [pending.sessionId, "replacement"]) {
      const { update, snapshot, tick } = rig();
      update([state === pending.state ? pending : { ...pending, state, revision: undefined, adopted: undefined }]);
      expect(snapshot().coverage).toBe("ready");
      tick();
      update([{ ...replacement, sessionId }]);
      expect(snapshot().coverage).toBe("unavailable");
    }
  }
});

test("a reserved job that Ranger did not send keeps its identity, unlike a pre-admission refusal", () => {
  const { update, snapshot, tick } = rig();
  const assigned = source("assigned");
  update([{ ...assigned, state: "refused" }, source("refused")]);
  expect(snapshot().coverage).toBe("ready");
  expect(snapshot().observations.filter(row => row.sessionId)).toHaveLength(1);
  tick();
  update([{ ...assigned, requestId: "d".repeat(64) }]);
  expect(snapshot().observations[0]?.state).toBe("assigned");
});
