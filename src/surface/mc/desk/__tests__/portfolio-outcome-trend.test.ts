import { DESK_API_VERSION } from "../../../../desk-api/api-version";
import { expect, test } from "bun:test";
import type { OutcomeTrendRequest, OutcomeTrendWorkspace } from "../../../../desk-api";
import { DESK_OUTCOME_TREND_PATH } from "../../../../desk-api/routes";
import { initDatabase } from "../../db/init";
import { catalogFixture } from "../fixtures/wall-catalog";
import { outcomeTrend } from "../portfolio-outcome-trend";

const context = {
  principal: "owner@example.invalid",
  desk: { enabled: true, projectEdits: true, displayName: "", topN: 5, rangerUrl: "", areas: [], sources: [] },
};

function scenario(db: ReturnType<typeof initDatabase>) {
  let now = new Date(2026, 11, 15, 23, 59, 0).getTime();
  const use = (input?: Parameters<typeof outcomeTrend>[3]) => outcomeTrend(db, context, now, input);
  const read = (input?: Parameters<typeof outcomeTrend>[3]) => {
    const result = use(input);
    if ("error" in result) throw new Error(result.error);
    return result;
  };
  const request = (action: OutcomeTrendRequest["action"]) => ({ requestId: crypto.randomUUID(), edit: { approved: true as const, expectedVersion: read().version, action } });
  const act = (action: OutcomeTrendRequest["action"]) => read(request(action));
  const open = () => {
    const openingId = crypto.randomUUID();
    act({ kind: "open", openingId });
    return openingId;
  };
  const score = (openingId: string, score: "helped" | "missed", upkeepMinutes: number | null = null, unsupportedClaim = false) =>
    act({ kind: "score", openingId, score, upkeepMinutes, unsupportedClaim });
  const rollover = () => { now = new Date(2026, 11, 16, 0, 1, 0).getTime(); };
  return { use, read, request, act, open, score, rollover };
}

test("trend separates daily upkeep, unknowns and filed issues from the ongoing maturity decision", () => {
  using db = initDatabase(":memory:");
  const { act, open, read, request, rollover, score, use } = scenario(db);
  const empty = read();
  expect(empty.dayStartedAt).toBe(new Date(2026, 11, 15).getTime());
  expect(empty.trend).toMatchObject({ outcome: "situational-awareness", goal: "G11", helped: null, missed: null, unknown: null, upkeepMinutes: null });
  const first = open();
  const afterOpen = read();
  expect(act({ kind: "open", openingId: first }).version).toBe(afterOpen.version);
  expect(afterOpen.trend).toMatchObject({ helped: 0, missed: 0, unknown: 1, upkeepMinutes: null });
  score(first, "helped", 2);
  score(open(), "helped", 0);
  const unknown = open();
  const issue = { kind: "counterevidence", repository: "fixture/Desk", number: 21, day: empty.day } as const;
  const file = request(issue);
  const filed = read(file);
  expect(filed.trend).toMatchObject({ helped: 2, missed: 0, unknown: 1, upkeepMinutes: null, proposal: null });
  expect(filed.trend.counterevidence).toMatchObject([{ repository: "fixture/desk", number: 21, day: empty.day }]);
  expect(act({ ...issue, repository: "fixture/desk" }).version).toBe(filed.version);
  expect(read(file).receipt).toMatchObject({ replayed: true });
  expect(use({ ...file, edit: { ...file.edit, action: { ...issue, number: 22 } } })).toEqual({ error: "conflict" });
  const unsupported = score(unknown, "helped", 4, true);
  expect(unsupported.trend).toMatchObject({ helped: 3, upkeepMinutes: 6, proposal: null });
  const eligible = score(unknown, "helped", 4);
  const advance = request({ kind: "confirm", proposalId: eligible.trend.proposal?.id ?? "" });
  expect(eligible.trend).toMatchObject({ maturity: "provisional", proposal: { target: "advanced" } });
  rollover();
  const tomorrow = read();
  expect(tomorrow.trend).toMatchObject({ helped: null, upkeepMinutes: null, counterevidence: [], proposal: { target: "advanced" } });
  expect(use(advance)).toEqual({ error: "conflict" });
  expect(use(request({ ...issue, day: tomorrow.day }))).toEqual({ error: "conflict" });
  const delayed = open();
  const confirmation = request({ kind: "confirm", proposalId: read().trend.proposal?.id ?? "" });
  expect(read(confirmation).trend).toMatchObject({ maturity: "advanced", proposal: null });
  const miss = request({ kind: "score", openingId: delayed, score: "missed", upkeepMinutes: 5, unsupportedClaim: false });
  const after = read(miss);
  expect(after.trend).toMatchObject({ maturity: "advanced", missed: 1, upkeepMinutes: 5, proposal: { target: "provisional" } });
  expect(read(confirmation).receipt?.replayed).toBe(true);
  expect(act({ kind: "confirm", proposalId: after.trend.proposal?.id ?? "" }).trend).toMatchObject({ maturity: "provisional", proposal: null });
  expect(read(miss)).toMatchObject({ trend: { maturity: "provisional", proposal: null }, receipt: { replayed: true } });
  expect(outcomeTrend(db, { ...context, principal: "other@example.invalid" }, after.dayStartedAt)).toMatchObject({ trend: { openings: [], maturity: "provisional" } });
});

test("fresh Helped openings after adverse evidence can advance across local days", () => {
  using db = initDatabase(":memory:");
  const { open, read, request, rollover, score } = scenario(db);
  const empty = read();
  const attempt = request({ kind: "open", openingId: crypto.randomUUID() });
  db.run("CREATE TRIGGER reject_trend BEFORE INSERT ON desk_strategy_receipts BEGIN SELECT RAISE(ABORT, 'receipt unavailable'); END");
  expect(() => read(attempt)).toThrow("receipt unavailable");
  expect(read()).toEqual(empty);
  db.run("DROP TRIGGER reject_trend");
  expect(read(attempt).receipt?.replayed).toBe(false);
  const older = open();
  score(open(), "missed");
  score(open(), "helped");
  score(open(), "helped", 0, true);
  const firstFresh = open();
  score(older, "helped");
  score(firstFresh, "helped");
  score(open(), "helped");
  expect(read().trend).toMatchObject({ helped: 5, missed: 1, proposal: null });
  rollover();
  score(open(), "helped");
  expect(read().trend).toMatchObject({ helped: 1, missed: 0, maturity: "provisional", proposal: { target: "advanced" } });
});

test("editing upkeep on a previously recorded Missed does not propose reversion", () => {
  using db = initDatabase(":memory:");
  const { act, open, read, score } = scenario(db);
  const earlier = open();
  score(earlier, "missed", 1);
  for (let index = 0; index < 3; index++) score(open(), "helped", 1);
  act({ kind: "confirm", proposalId: read().trend.proposal?.id ?? "" });
  expect(score(earlier, "missed", 3).trend).toMatchObject({ maturity: "advanced", missed: 1, upkeepMinutes: 6, proposal: null });
});

test("versioned trend HTTP authorizes the local principal and persists opening receipts", async () => {
  const fixture = await catalogFixture();
  try {
    const call = (body?: unknown, id = crypto.randomUUID(), headers: Record<string, string> = {}) =>
      fetch(new URL(DESK_OUTCOME_TREND_PATH, fixture.projectsUrl()), {
        method: body ? "POST" : "GET", headers: { "content-type": "application/json", "x-request-id": id, ...headers }, body: JSON.stringify(body),
      });
    const initial = await call();
    expect(initial.status).toBe(200);
    expect(initial.headers.get("cache-control")).toBe("no-store");
    expect(initial.headers.get("x-desk-api-version")).toBe(DESK_API_VERSION);
    const { canRecord, version } = await initial.json() as OutcomeTrendWorkspace;
    expect(canRecord).toBe(false);
    const action = { kind: "open", openingId: crypto.randomUUID() };
    const body = { approved: true, expectedVersion: version, action };
    expect((await call(body)).status).toBe(403);
    fixture.restart(undefined, fixture.home, true);
    const denied: Record<string, string>[] = [{ authorization: "Bearer display" }, { origin: "https://other.invalid" }, { cookie: "__Host-cortex-wall=display" }];
    for (const headers of denied) {
      expect((await call(body, undefined, headers)).status).toBe(403);
    }
    expect((await call({ ...body, approved: false })).status).toBe(400);
    const id = crypto.randomUUID();
    expect((await call(body, id)).status).toBe(200);
    fixture.restart(undefined, fixture.home, true);
    const replay = await call(body, id);
    expect(replay.status).toBe(200);
    let current = await replay.json() as OutcomeTrendWorkspace;
    expect(current).toMatchObject({ canRecord: true, trend: { unknown: 1 }, receipt: { requestId: id, replayed: true } });
    const apply = async (action: OutcomeTrendRequest["action"]) => {
      const response = await call({ approved: true, expectedVersion: current.version, action });
      expect(response.status).toBe(200);
      current = await response.json() as OutcomeTrendWorkspace;
    };
    const helped = (openingId: string) => apply({ kind: "score", openingId, score: "helped", unsupportedClaim: false, upkeepMinutes: 1 });
    await helped(action.openingId);
    for (let index = 0; index < 2; index++) {
      const openingId = crypto.randomUUID();
      await apply({ kind: "open", openingId });
      await helped(openingId);
    }
    expect(current.trend).toMatchObject({ maturity: "provisional", helped: 3, upkeepMinutes: 3, proposal: { target: "advanced" } });
    await apply({ kind: "confirm", proposalId: current.trend.proposal?.id ?? "" });
    expect(current.trend).toMatchObject({ maturity: "advanced", proposal: null });
    const openingId = crypto.randomUUID();
    await apply({ kind: "open", openingId });
    await apply({ kind: "score", openingId, score: "missed", unsupportedClaim: false, upkeepMinutes: null });
    expect(current.trend).toMatchObject({ maturity: "advanced", missed: 1, upkeepMinutes: null, proposal: { target: "provisional" } });
    await apply({ kind: "confirm", proposalId: current.trend.proposal?.id ?? "" });
    expect(current.trend).toMatchObject({ maturity: "provisional", proposal: null });
  } finally {
    await fixture.close();
  }
});
