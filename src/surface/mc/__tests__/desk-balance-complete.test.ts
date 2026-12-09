import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { balanceSyncFixture, SYNC_NOW } from "./fixtures/desk-balance-sync-fixture";
import { findNode, type OutlineNode } from "../../../balance";
import { loadBalanceState, saveBalanceState } from "../desk/balance-store";
import { loadMeta, syncBalance } from "../desk/balance-sync";
import { composeDesk, type DeskOptions } from "../desk/compose";
import { changeMyDay } from "../desk/my-day";
import { handleDeskMyDay } from "../api/desk-my-day";
import { HandledLedger } from "../desk/actions";
import { SourceCache, SourceCheckRequestSchema, type CommandRunner, type DeskSourceConfig } from "../desk/sources/command";
import { SourceChecks, spawnCheck } from "../desk/source-checks";
import { localDay } from "../desk/time";

const ROW = "ext:tana:n1";
const todo = (over: Record<string, unknown> = {}) => ({ kind: "todo", id: "n1", title: "Call the garage", ...over });
const printed = (items: unknown) => JSON.stringify({ items });

const SCRIPT = `#!/bin/sh
dir="$1"
printf '%s\\t%s\\n' "$2" "$(cat)" >> "$dir/calls"
code=$(cat "$dir/exit" 2>/dev/null || echo 0)
if [ "$code" = hang ]; then sleep 5; fi
if [ "$code" != 0 ]; then
  echo "" >&2
  echo "Tana refused the check ($code)" >&2
  echo "second line" >&2
  exit "$code"
fi
`;

describe("Desk runs a source's complete command when its Balance row is done", () => {
  let stack: Awaited<ReturnType<typeof balanceSyncFixture>>;
  let dir: string;
  let listing: () => string;
  let desk: DeskOptions;
  let cache: SourceCache;
  let checks: SourceChecks;
  let at: number;
  const literal = "; touch pwned $(id)";

  beforeEach(async () => {
    stack = await balanceSyncFixture();
    dir = await mkdtemp(join(tmpdir(), "desk-source-check-"));
    await writeFile(join(dir, "complete"), SCRIPT);
    await chmod(join(dir, "complete"), 0o755);
    listing = () => printed([todo()]);
    const tana: DeskSourceConfig = { id: "tana", command: ["tana"], area: "personal", group: "From Tana", complete: [join(dir, "complete"), dir, literal], everySeconds: 300, timeoutSeconds: 1 };
    desk = { ...stack.runtime.options, studio: undefined, areas: [...stack.runtime.options.areas, { id: "personal", label: "Personal", color: "", repos: [], goals: [] }], sources: [tana] };
    const runner: CommandRunner = () => { try { return Promise.resolve(listing()); } catch (err) { return Promise.reject(err instanceof Error ? err : new Error(String(err))); } };
    cache = new SourceCache(runner);
    at = SYNC_NOW;
    checks = new SourceChecks(spawnCheck, () => at);
  });
  afterEach(async () => {
    await stack.close();
    await rm(dir, { recursive: true, force: true });
  });

  const exitWith = (code: number | "hang") => writeFile(join(dir, "exit"), String(code));
  const calls = async (): Promise<{ arg: string; stdin: unknown }[]> => {
    const text = await readFile(join(dir, "calls"), "utf8").catch(() => "");
    return text.split("\n").filter(Boolean).map(line => {
      const [arg = "", stdin = ""] = line.split("\t");
      return { arg, stdin: JSON.parse(stdin) as unknown };
    });
  };
  const refresh = async (ok = true) => {
    at += 60_000;
    if (!ok) listing = () => { throw new Error("exited 1: sign in again"); };
    const readings = await cache.read(desk.sources, at, true);
    syncBalance(stack.db, desk, at, undefined, readings);
    await checks.kick(stack.db, desk, readings);
    return readings;
  };
  const row = (): OutlineNode | null => {
    const state = loadBalanceState(stack.db);
    return state ? findNode(state.outline, ROW) : null;
  };
  const confirmToday = () => {
    const state = loadBalanceState(stack.db);
    if (!state) throw new Error("Balance was not saved");
    state.dayState = { date: localDay(at), confirmed: [ROW], closed: false };
    saveBalanceState(stack.db, state);
  };
  const completeThroughMyDay = async () => {
    confirmToday();
    changeMyDay({ db: stack.db, desk, now: at, date: localDay(at), requestId: crypto.randomUUID(), command: { op: "done", id: ROW } });
    expect(row()?.done).toBe(true);
    await checks.kick(stack.db, desk);
  };
  const reported = async () => {
    const view = await composeDesk(stack.db, desk, undefined, { sourceCache: cache, now: at });
    return { source: view.sources.find(s => s.id === "tana"), systems: view.systems.filter(line => line.includes("tana")) };
  };

  test("completing a synced row through My day runs the command at once, without a shell, with the check request on stdin", async () => {
    await refresh();
    await completeThroughMyDay();
    const [call, ...more] = await calls();
    expect(more).toEqual([]);
    expect(call?.arg).toBe(literal);
    expect(existsSync(join(dir, "pwned"))).toBe(false);
    const request = SourceCheckRequestSchema.parse(call?.stdin);
    expect(request).toEqual({ action: "check", source: "tana", id: "n1", requestId: request.requestId });
    expect(request.requestId).toMatch(/^[0-9a-f-]{36}$/);
  });

  test("the POST /api/desk/my-day route starts the command after it marks the row done", async () => {
    await refresh();
    confirmToday();
    const runtime = { options: desk, ledger: new HandledLedger(), sourceChecks: checks };
    const response = await handleDeskMyDay(new Request("http://localhost/api/desk/my-day", { method: "POST", body: JSON.stringify({ date: localDay(at), requestId: crypto.randomUUID(), command: { op: "done", id: ROW } }) }), stack.db, runtime, undefined, at);
    expect(response.status).toBe(200);
    expect(row()?.done).toBe(true);
    const settled = () => stack.db.query<{ status: string }, []>("SELECT status FROM desk_source_checks").get()?.status === "checked";
    for (let i = 0; i < 100 && !settled(); i += 1) await Bun.sleep(20);
    expect(settled()).toBe(true);
    expect((await calls()).map(call => call.stdin)).toMatchObject([{ action: "check", source: "tana", id: "n1" }]);
  });

  test("an outline completion, like any other path that marks the row done, also runs the command", async () => {
    await refresh();
    changeMyDay({ db: stack.db, desk, now: at, date: localDay(at), requestId: crypto.randomUUID(), command: { op: "outline-complete", id: ROW, revision: loadMeta(stack.db).revision, confirm: true } });
    expect(row()?.done).toBe(true);
    await checks.kick(stack.db, desk);
    expect(await calls()).toHaveLength(1);
  });

  test("after the command exits 0 it does not run again for that completion", async () => {
    await refresh();
    await completeThroughMyDay();
    listing = () => printed([]);
    await refresh();
    await refresh();
    expect(await calls()).toHaveLength(1);
    expect(row()).toBeNull();
    expect((await reported()).source).toEqual({ id: "tana", ok: true });
  });

  test("a reading taken before the check exited 0 does not reopen the row", async () => {
    await refresh();
    const before = await cache.read(desk.sources, at + 1, true);
    at += 1_000;
    await completeThroughMyDay();
    syncBalance(stack.db, desk, at, undefined, before);
    expect(row()?.done).toBe(true);
  });

  for (const [name, code, line] of [["exits non-zero", 3, "Tana refused the check (3)"], ["times out", "hang", "timed out after 1 s"]] as const) {
    test(`a command that ${name} keeps the row done, reports the source failing and runs again with the same requestId after the next successful run`, async () => {
      await refresh();
      await exitWith(code);
      await completeThroughMyDay();
      expect(row()?.done).toBe(true);
      const failing = await reported();
      expect(failing.source).toEqual({ id: "tana", ok: false, error: `could not check off a todo: ${line}` });
      expect(failing.systems).toContain(`The tana source could not check off a todo: ${line}`);
      await exitWith(0);
      await checks.kick(stack.db, desk);
      expect(await calls()).toHaveLength(1);
      checks = new SourceChecks(spawnCheck, () => at);
      await refresh();
      const [first, second, ...more] = await calls();
      expect(more).toEqual([]);
      expect(second?.stdin).toEqual(first?.stdin);
      expect(row()?.done).toBe(true);
      expect((await reported()).source).toEqual({ id: "tana", ok: true });
    }, 15_000);
  }

  test("a failed reading of the source does not retry the check", async () => {
    await refresh();
    await exitWith(1);
    await completeThroughMyDay();
    await refresh(false);
    expect(await calls()).toHaveLength(1);
    expect(row()?.done).toBe(true);
  });

  test("a pending check keeps the row done while the source still lists it, until three failures; then the row reopens and the failure stays reported", async () => {
    await refresh();
    await exitWith(1);
    await completeThroughMyDay();
    await refresh();
    expect(row()?.done).toBe(true);
    await refresh();
    expect(row()?.done).toBe(true);
    expect(await calls()).toHaveLength(3);
    await refresh();
    expect(row()?.done).toBeUndefined();
    expect(await calls()).toHaveLength(3);
    expect((await reported()).source).toMatchObject({ ok: false, error: "could not check off a todo: Tana refused the check (1)" });
    await refresh();
    expect(await calls()).toHaveLength(3);
    await exitWith(0);
    changeMyDay({ db: stack.db, desk, now: at, date: localDay(at), requestId: crypto.randomUUID(), command: { op: "outline-complete", id: ROW, revision: loadMeta(stack.db).revision, confirm: true } });
    await checks.kick(stack.db, desk);
    const all = await calls();
    expect(all).toHaveLength(4);
    expect(SourceCheckRequestSchema.parse(all[3]?.stdin).requestId).not.toBe(SourceCheckRequestSchema.parse(all[0]?.stdin).requestId);
    expect((await reported()).source).toEqual({ id: "tana", ok: true });
  });

  test("a row reopened by hand drops its pending check", async () => {
    await refresh();
    await exitWith(1);
    await completeThroughMyDay();
    changeMyDay({ db: stack.db, desk, now: at, date: localDay(at), requestId: crypto.randomUUID(), command: { op: "outline-reopen", id: ROW, revision: loadMeta(stack.db).revision, confirm: true } });
    await refresh();
    expect(await calls()).toHaveLength(1);
    expect((await reported()).source).toEqual({ id: "tana", ok: true });
  });

  test("a row reopened by hand after three failures drops its check and its failure", async () => {
    await refresh();
    await exitWith(1);
    await completeThroughMyDay();
    await refresh();
    await refresh();
    expect(await calls()).toHaveLength(3);
    expect(row()?.done).toBe(true);
    changeMyDay({ db: stack.db, desk, now: at, date: localDay(at), requestId: crypto.randomUUID(), command: { op: "outline-reopen", id: ROW, revision: loadMeta(stack.db).revision, confirm: true } });
    await checks.kick(stack.db, desk);
    expect((await reported()).source).toEqual({ id: "tana", ok: true });
  });

  test("kicks that overlap run a check once", async () => {
    await refresh();
    await exitWith(1);
    confirmToday();
    changeMyDay({ db: stack.db, desk, now: at, date: localDay(at), requestId: crypto.randomUUID(), command: { op: "done", id: ROW } });
    await Promise.all([checks.kick(stack.db, desk), checks.kick(stack.db, desk), checks.kick(stack.db, desk)]);
    expect(await calls()).toHaveLength(1);
  });

  test("a source without complete runs nothing, and its done row stays done until the next successful run", async () => {
    desk.sources = desk.sources.map(({ complete: _complete, ...source }) => source);
    await refresh();
    await completeThroughMyDay();
    expect(await calls()).toEqual([]);
    expect(row()?.done).toBe(true);
    await refresh();
    expect(await calls()).toEqual([]);
    expect(row()?.done).toBeUndefined();
  });
});
