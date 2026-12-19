import { expect, test } from "bun:test";
import { join } from "node:path";
import { get } from "node:http";
import { DeskSchema } from "../../../common/types/config";
import type { DeskView, WeekPreview } from "../../../desk-api";
import { handleGetDesk, serveDeskRead } from "../api/desk";
import { handleWeekPreview } from "../api/desk-week";
import { attentionChange } from "../desk/attention-period";
import { saveBalanceState } from "../desk/balance-store";
import { SourceCache } from "../desk/sources/command";
import { acquireStudioLock } from "../desk/studio/write-lock";
import { mailDesk } from "./desk-mail-fixtures";
import { serveSnapshot } from "./desk-snapshot-fixture";
import { balanceSyncFixture, syncFixtureState } from "./fixtures/desk-balance-sync-fixture";

const now = new Date(2027, 2, 8, 7).getTime();

test("a slow cold source can finish after the listener's default idle timeout and refresh from cache", async () => {
  const stack = await balanceSyncFixture();
  const calls = join(stack.root, "calls");
  const command = [process.execPath, "-e", 'import { appendFileSync } from "node:fs"; appendFileSync(process.argv.at(-1), "x"); await Bun.sleep(12000); console.log(JSON.stringify({ events: [] }))', calls];
  const { sources } = DeskSchema.parse({ sources: [{ id: "slow", command, everySeconds: 300, timeoutSeconds: 20 }] });
  const { server, read } = serveSnapshot(stack.db, { ...mailDesk(undefined), sources }, () => now);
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
    expect(await Bun.file(calls).text()).toBe("x");
  } finally {
    server.stop(true);
    await stack.close();
  }
}, 30000);

test("a reader beyond the response budget gets a no-store 503 and can refresh after the source completes", async () => {
  const stack = await balanceSyncFixture();
  const { db, runtime } = stack;
  runtime.now = () => now;
  runtime.options.sources = mailDesk(undefined).sources;
  const calendar = (title: string) => JSON.stringify({ events: [{
    id: "fixture", calendar: "Work", title, start: new Date(now + 600000).toISOString(), end: new Date(now + 900000).toISOString(),
  }] });
  runtime.sourceCache = new SourceCache(async () => calendar("Original"));
  const attention = () => attentionChange(db, { phase: "work", until: now + 3600000 }, "preview", now);
  const preview = (view: DeskView) => handleWeekPreview(new Request("http://localhost/api/desk/week/preview?revision=" + String(view.weekRevision)), db, runtime);
  const release = Promise.withResolvers<string>();
  try {
    const first = await (await serveDeskRead(db, runtime, undefined)).json() as DeskView;
    expect(preview(first).status).toBe(200);
    expect(attention()).toMatchObject({ frame: { commitments: ["Original"] } });
    runtime.sourceCache = new SourceCache(() => release.promise);
    const pending: Promise<Response>[] = [];
    const response = await serveDeskRead(db, runtime, undefined, 5, (...args) => {
      const read = handleGetDesk(...args);
      pending.push(read);
      return read;
    });
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toMatchObject({ ok: false, error: expect.stringContaining("Refresh") });
    release.resolve(calendar("Updated"));
    expect(pending).toHaveLength(1);
    const settled = await Promise.allSettled(pending);
    expect(preview(first).status).toBe(200);
    expect(attention()).toMatchObject({ frame: { commitments: ["Original"] } });
    expect(settled).toMatchObject([{ status: "rejected", reason: { name: "AbortError" } }]);
    const refresh = await serveDeskRead(db, runtime, undefined);
    expect(refresh.status).toBe(200);
    const next = await refresh.json() as DeskView;
    expect(next.weekRevision).not.toBe(first.weekRevision);
    expect(preview(first).status).toBe(409);
    expect(preview(next).status).toBe(200);
    expect(attention()).toMatchObject({ frame: { commitments: ["Updated"] } });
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
