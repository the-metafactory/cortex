import assert from "node:assert/strict";
import type { OutcomeWorkspace, StrategyOutcome } from "../../../../desk-api";
import { DESK_OUTCOMES_PATH } from "../../../../desk-api/routes";
import { projectWallCatalog } from "../wall-catalog";
import { wallDisplay, wallNow } from "./wall-audience";
import { catalogFixture, publishChange } from "./wall-catalog";

export const trial: StrategyOutcome = {
  id: "reduce-handoffs", goal: "G1", title: "Fewer handoffs", criterion: "One handoff per report",
  trial: "Use a draft checklist", provisional: true,
};

export async function exercisePortfolioOutcomes() {
  const fixture = await catalogFixture();
  try {
    const goal = { id: "G1", kind: "goal", title: "Reporting", source: "soma", lifecycle: "active" };
    const source = { ...fixture.response, records: [goal] };
    await fixture.answer(source);
    const call = (body?: unknown, id: string = crypto.randomUUID(), headers: Record<string, string> = {}, suffix = "") =>
      fetch(new URL(DESK_OUTCOMES_PATH + suffix, fixture.projectsUrl()), {
        method: body ? "POST" : "GET", headers: { "Content-Type": "application/json", "X-Request-Id": id, ...headers },
        body: JSON.stringify(body),
      });
    const read = async (body?: unknown, id?: string) => {
      const response = await call(body, id);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "no-store");
      return await response.json() as OutcomeWorkspace;
    };
    assert.equal((await call()).status, 403);
    fixture.restart(undefined, fixture.home, true);
    const catalog = await fixture.view({ expectedVersion: (await fixture.view()).version, change: publishChange("G1") });
    const display = projectWallCatalog(wallDisplay("office"), catalog, wallNow);
    assert(display?.records.some(row => row.id === "G1"));
    const before = await read();
    assert.deepEqual(before.outcomes, []);
    assert.deepEqual(before.reviews, []);
    const add = { approved: true, expectedVersion: before.version, action: { kind: "add", outcomes: [trial] } };
    const denied: Record<string, string>[] = [
      { cookie: "__Host-cortex-wall=display" }, { authorization: "Bearer display" }, { origin: "https://other.invalid" },
    ];
    for (const headers of denied) {
      assert.equal((await call(undefined, undefined, headers)).status, 403);
      assert.equal((await call(add, undefined, headers)).status, 403);
    }
    assert.equal((await call(undefined, undefined, {}, "?goal=G1")).status, 400);
    assert.equal((await call(add, "invalid")).status, 400);
    assert.equal((await call(add, "00000000-0000-0000-0000-000000000000")).status, 400);
    assert.equal((await call(add, undefined, {}, "?goal=G1")).status, 400);
    assert.equal((await call(add, undefined, { "Content-Type": "text/plain" })).status, 415);
    assert.equal((await call({ ...add, approved: false })).status, 400);
    for (const change of [{ goal: "M1" }, { goal: "G2" }, { provisional: false }, { level: 1 }]) {
      assert.equal((await call({ ...add, action: { ...add.action, outcomes: [trial, { ...trial, id: "extra", ...change }] } })).status, 400);
    }
    assert.deepEqual(await read(), before);
    const id = crypto.randomUUID();
    const saved = await read(add, id);
    assert.deepEqual(saved.outcomes, [trial]);
    assert.deepEqual(saved.receipt, { requestId: id, replayed: false });
    assert.equal((await call(add)).status, 409);
    const review = { outcome: trial.id, result: "mixed", note: "Private finding", savedMinutes: null, upkeepMinutes: 0 };
    const edit = { approved: true, expectedVersion: saved.version, action: { kind: "review", review } };
    assert.equal((await call(edit, id)).status, 409);
    const reviewId = crypto.randomUUID();
    const recorded = await read(edit, reviewId);
    const at = recorded.reviews[0]?.at;
    assert(at && Number.isSafeInteger(at));
    assert.deepEqual(recorded.reviews, [{ ...review, at }]);
    fixture.restart(undefined, fixture.home, true);
    for (const [request, requestId] of [[edit, reviewId], [add, id]] as const) {
      assert.deepEqual(await read(request, requestId), { ...recorded, receipt: { requestId, replayed: true } });
    }
    const unchanged = await fixture.view();
    assert.deepEqual(unchanged, catalog);
    assert.deepEqual(projectWallCatalog(wallDisplay("office"), unchanged, wallNow), display);
    await fixture.answer(fixture.response);
    const removed = await read();
    assert.deepEqual(removed.outcomes, []);
    assert.deepEqual(removed.reviews, []);
    assert.equal((await call({ ...edit, expectedVersion: removed.version })).status, 400);
    await fixture.answer({ ...fixture.response, coverage: { missions: "ready", goals: "unavailable" } });
    assert.equal((await call()).status, 503);
    assert.equal((await call(edit, reviewId)).status, 503);
    await fixture.answer(source);
    assert.deepEqual((await read()).reviews, recorded.reviews);
    fixture.restart(["owner@example.invalid", "second@example.invalid"], fixture.home, true);
    assert.equal((await call()).status, 403);
    assert.equal((await call(edit, reviewId)).status, 403);
  } finally {
    await fixture.close();
  }
}
