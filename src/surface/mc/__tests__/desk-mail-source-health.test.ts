import { expect, it } from "bun:test";
import { DEFAULT_CONFIG } from "../config";
import { initDatabase } from "../db/init";
import type { DeskView } from "../desk/types";
import { startServer } from "../server";
import { mailDesk, NOW } from "./desk-mail-fixtures";

it("keeps each mailbox's health and cached mail distinct across Desk refreshes", async () => {
  let now = NOW;
  const source = (id: string) => ({ id, command: ["sh", "-c", ""], everySeconds: 60, timeoutSeconds: 1 });
  const first = source("one");
  const second = source("two");
  const db = initDatabase(":memory:");
  const server = startServer({ ...DEFAULT_CONFIG, hostname: "127.0.0.1", port: 0 }, db, {
    desk: { ...mailDesk(undefined), sources: [first, second] }, deskNow: () => now,
  });
  const read = async () => {
    const response = await fetch(`http://127.0.0.1:${server.port}/api/desk`);
    expect(response.status).toBe(200);
    const view: DeskView = await response.json();
    expect(JSON.stringify(view)).not.toContain("private-diagnostic");
    return view;
  };
  const deliver = (account: string) => ["printf", "%s", JSON.stringify({ items: [{
    kind: "mail", account, id: account, from: { address: `${account}@example.org` }, subject: account,
    receivedAt: new Date(now).toISOString(), unread: true,
  }] })];
  const fail = (code: number) => ["sh", "-c", `echo private-diagnostic >&2; exit ${code}`];
  const refresh = async (one: string[], two: string[], errors: [string | null, string | null], revisions: [number | null, number | null]) => {
    first.command = one;
    second.command = two;
    now += 60_000;
    const expected = revisions.flatMap((minute, i) => minute === null ? [] : [{
      key: i ? "mail:two" : "mail:one",
      freshness: errors[i] ? "stale" as const : "fresh" as const,
      sourceRevision: new Date(NOW + minute * 60_000).toISOString(),
    }]);
    const until = Date.now() + 5000;
    let view = await read();
    while (Date.now() < until && (view.sources.some((s, i) => (s.error ?? null) !== errors[i]) ||
      expected.some(row => !view.items.some(item => item.key === row.key && item.sourceRevision === row.sourceRevision)))) {
      await Bun.sleep(20);
      view = await read();
    }
    expect(view.sources).toEqual(errors.map((error, i) => ({ id: i ? "two" : "one", ok: !error, ...(error ? { error } : {}) })));
    const mail = view.items.filter(i => i.kind === "mail").sort((a, b) => a.source.localeCompare(b.source));
    expect(mail.map(({ key, freshness, sourceRevision }) => ({ key, freshness, sourceRevision }))).toEqual(expected);
  };
  try {
    await refresh(deliver("one"), deliver("two"), [null, null], [0, 0]);
    await refresh(fail(23), deliver("two"), ["exited 23", null], [0, 1]);
    await refresh(fail(25), fail(24), ["exited 25", "exited 24"], [0, 1]);
    await refresh(["printf", "%s", '{"items":[]}'], fail(26), [null, "exited 26"], [null, 1]);
    await refresh(["sleep", "5"], deliver("two"), ["timed out after 1 s", null], [null, 4]);
    await refresh(deliver("one"), deliver("two"), [null, null], [5, 5]);
  } finally {
    server.stop(true);
    db.close();
  }
}, 15000);
