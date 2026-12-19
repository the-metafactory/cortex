import { expect, test } from "bun:test";
import { get } from "node:http";
import { DeskSchema } from "../../../common/types/config";
import type { DeskView, WeekPreview } from "../../../desk-api";
import { serveDeskRead } from "../api/desk";
import { initDatabase } from "../db/init";
import { saveBalanceState } from "../desk/balance-store";
import { SourceCache } from "../desk/sources/command";
import { acquireStudioLock } from "../desk/studio/write-lock";
import { mailDesk } from "./desk-mail-fixtures";
import { serveSnapshot } from "./desk-snapshot-fixture";
import { balanceSyncFixture, syncFixtureState } from "./fixtures/desk-balance-sync-fixture";

const now = new Date(2027, 2, 8, 7).getTime();

test("a slow cold source can finish after the listener's default idle timeout and refresh from cache", async () => {
  const command = [process.execPath, "-e", 'await Bun.sleep(12000); console.log(JSON.stringify({ events: [] }))'];
  const { sources } = DeskSchema.parse({ sources: [{ id: "slow", command, everySeconds: 300, timeoutSeconds: 20 }] });
  const db = initDatabase(":memory:");
  const { server, read } = serveSnapshot(db, { ...mailDesk(undefined), sources }, () => now);
  try {
    const base = "http://127.0.0.1:" + String(server.port) + "/api/desk";
    expect((await fetch(base + "/contract")).status).toBe(200);
    const text = await new Promise<string>((resolve, reject) => {
      const request = get(base, { agent: false }, response => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => { body += chunk; });
        response.on("error", reject);
        response.on("end", () => {
          if (response.statusCode !== 200) return reject(new Error("Cold Desk read failed"));
          resolve(body);
        });
      });
      request.on("error", reject);
    });
    const cold = JSON.parse(text) as DeskView;
    expect(cold.sources).toContainEqual({ id: "slow", ok: true });
    expect((await read()).weekRevision).toBe(cold.weekRevision);
  } finally {
    server.stop(true);
    db.close();
  }
}, 30000);

test("a reader beyond the response budget gets a no-store 503 and can refresh after the source completes", async () => {
  const stack = await balanceSyncFixture();
  stack.runtime.options.sources = mailDesk(undefined).sources;
  stack.runtime.sourceCache = new SourceCache(async () => {
    await Bun.sleep(80);
    return JSON.stringify({ events: [] });
  });
  try {
    const response = await serveDeskRead(stack.db, stack.runtime, undefined, 5);
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toMatchObject({ ok: false, error: expect.stringContaining("Refresh") });
    const refresh = await serveDeskRead(stack.db, stack.runtime, undefined);
    expect(refresh.status).toBe(200);
    expect((await refresh.json() as DeskView).weekRevision).toBeDefined();
  } finally {
    await stack.close();
  }
});

test("a held Studio lock returns partial priority without suggestions until a new Week revision", async () => {
  const stack = await balanceSyncFixture();
  const state = syncFixtureState();
  const area = state.outline.children[0]!;
  area.children = [{ ...area.children[0]!, estimateMinutes: 30 }];
  saveBalanceState(stack.db, state);
  const command = ["printf", "%s", JSON.stringify({
    capabilities: ["calendar"], events: [],
    calendarCoverage: { from: "2027-03-06T00:00:00Z", to: "2027-03-17T00:00:00Z", status: "complete", provenance: "fixture", calendars: [{ id: "test", name: "Test" }] },
  })];
  const { sources, myDay, weekPreview } = DeskSchema.parse({
    myDay: { dayOff: { workingDays: [1, 2, 3, 4, 5] } }, weekPreview: { start: "08:00", end: "17:00" },
    sources: [{ id: "test", command, everySeconds: 300 }],
  });
  const release = await acquireStudioLock(stack.directory);
  if (!release) throw new Error("Fixture could not hold Studio lock");
  const { server, read } = serveSnapshot(stack.db, { ...stack.runtime.options, sources, myDay, weekPreview }, () => now);
  const preview = (view: DeskView) => fetch("http://127.0.0.1:" + String(server.port) + "/api/desk/week/preview?revision=" + String(view.weekRevision));
  try {
    let first: DeskView;
    try {
      first = await read();
      expect(first.myDay?.studioStatus).toBe("unavailable");
      expect(first.myDay?.priority?.coverage).toBe("partial");
      const held = await (await preview(first)).json() as WeekPreview;
      expect(held.gaps).toContain("priority");
      expect(held.held).toContainEqual({ id: "task", reason: "unranked" });
      expect(held.suggestions).toEqual([]);
    } finally { await release(); }
    const next = await read();
    expect(next.myDay?.studioStatus).toBe("synced");
    expect(next.myDay?.priority?.coverage).toBe("complete");
    expect(next.weekRevision).not.toBe(first.weekRevision);
    expect((await preview(first)).status).toBe(409);
    const ready = await (await preview(next)).json() as WeekPreview;
    expect(ready.gaps).not.toContain("priority");
    expect(ready.suggestions).toMatchObject([{ id: "task", minutes: 30 }]);
  } finally {
    server.stop(true);
    await stack.close();
  }
});
