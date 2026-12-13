import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import type { DeskView, PortfolioPlanResponse } from "../../../../desk-api";
import { DESK_PORTFOLIO_PLAN_PATH } from "../../../../desk-api/routes";
import { loadBalanceState, saveBalanceState } from "../balance-store";
import { enablePlanning } from "../fixtures/portfolio-plan";
import { catalogFixture } from "../fixtures/wall-catalog";
import { mirrorWeek } from "../mirror";
import { localDay } from "../time";

test("planning and Desk agree by area ID even when planning reads a reordered profile first", async () => {
  const areas = ["a", "b", "c"].map(id => ({ id, label: id.toUpperCase(), color: "blue", repos: [], goals: [] }));
  const fixture = await catalogFixture(areas);
  try {
    await enablePlanning(fixture);
    async function read<T>(path: string) {
      const response = await fetch(new URL(path, fixture.projectsUrl()));
      expect(response.status).toBe(200);
      return await response.json() as T;
    }
    async function compare(expected: Record<string, [string, number, number]>) {
      const plan = await read<PortfolioPlanResponse>(DESK_PORTFOLIO_PLAN_PATH);
      const desk = await read<DeskView>("/api/desk");
      for (const rows of [desk.mirror?.balance?.areas, plan.balance]) {
        assert(rows);
        expect(rows).toHaveLength(Object.keys(expected).length);
        expect(Object.fromEntries(rows.map(row => [row.areaId, [row.areaTitle, row.completions, row.actualShare]]))).toEqual(expected);
      }
      return desk.mirror;
    }
    await read<DeskView>("/api/desk");
    const state = loadBalanceState(fixture.database());
    assert(state);
    const week = mirrorWeek(Date.now());
    const complete = (id: string, date = week.from) => state.log.push({
      areaId: "area:" + id, taskId: "task-" + state.log.length, title: "Draft", effort: 1, date,
    });
    complete("b", localDay(week.start - 1));
    saveBalanceState(fixture.database(), state);
    await compare({ "area:a": ["A", 0, 0], "area:b": ["B", 0, 0], "area:c": ["C", 0, 0] });
    complete("a");
    for (let i = 0; i < 24; i++) complete("c");
    saveBalanceState(fixture.database(), state);
    await compare({ "area:a": ["A", 1, 0.04], "area:b": ["B", 0, 0], "area:c": ["C", 24, 0.96] });
    areas.reverse();
    const first = areas[0];
    assert(first);
    first.label = "Revised C";
    complete("b");
    saveBalanceState(fixture.database(), state);
    fixture.restart(undefined, fixture.home, true);
    await compare({ "area:a": ["A", 1, 1 / 26], "area:b": ["B", 1, 1 / 26], "area:c": ["Revised C", 24, 24 / 26] });
    areas.shift();
    fixture.restart(undefined, fixture.home, true);
    const mirror = await compare({ "area:a": ["A", 1, 1 / 26], "area:b": ["B", 1, 1 / 26] });
    expect(mirror?.unallocatedEffortShare).toBe(24 / 26);
  } finally {
    await fixture.close();
  }
});
