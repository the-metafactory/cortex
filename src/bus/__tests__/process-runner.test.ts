/**
 * Generic `process` reflex code-handler tests.
 *
 * Axes:
 *  1. resolveArgv — fills declared params from payload/default, type-checks
 *     (int / string-enum), substitutes `{token}`; rejects missing/typed-wrong.
 *  2. loadProcessSpec — loads + validates a spec file; rejects a traversal
 *     name, a name/filename mismatch, and an undeclared argv token.
 *  3. createProcessRunner handler — exit 0 → started+completed; non-zero /
 *     spawn-throw / watchdog timeout → failed + THROWS (re-fireable);
 *     no-process-name / bad-spec → failed + RETURNS (deterministic, no throw);
 *     the spec name comes from target.process, NEVER the payload.
 */

import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync, rmSync, unlinkSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Envelope } from "../myelin/envelope-validator";
import type { MyelinRuntime } from "../myelin/runtime";
import type { FiredActivation } from "../reflex-activation-listener";
import type { ReflexTarget } from "../../common/types/cortex-config";
import { buildProcessEnv, CORTEX_PROCESS_FAILURE_FILE } from "../process-env";
import {
  createProcessRunner,
  loadProcessSpec,
  resolveArgv,
  type ProcessSpec,
  type Spawn,
} from "../process-runner";

const SOURCE = { principal: "jc", agent: "cortex", instance: "local" };

const SPEC: ProcessSpec = {
  name: "build-journal",
  cwd: "/abs/pulse",
  argv: ["bun", "examples/build-journal/run-journal.ts", "--llm", "--days", "{days}", "--post", "--deploy"],
  timeout_ms: 900_000,
  detach: false,
  params: { days: { type: "int", default: 7 } },
};

function target(over: Partial<ReflexTarget> = {}): ReflexTarget {
  return {
    target: "@jc/build-journal",
    capability: "process.run",
    assistant: "cortex",
    handler: "process",
    process: "build-journal",
    ...over,
  };
}

function activation(payload: unknown): FiredActivation {
  return {
    target: "@jc/build-journal",
    payload: payload as Record<string, unknown>,
    decisionId: "decision-1",
    correlationId: "00000000-0000-4000-8000-0000000000aa",
    classification: "local",
  };
}

function fakeRuntime() {
  const published: Envelope[] = [];
  const runtime = {
    enabled: true,
    onEnvelope() { return { unregister: () => {} }; },
    async publish(e: Envelope) { published.push(e); },
    async stop() {},
  } as unknown as MyelinRuntime;
  return { runtime, published };
}

function fakeSpawn(opts: { exitCode?: number; throwOnSpawn?: boolean; hang?: boolean; ignoreSigterm?: boolean } = {}) {
  const calls: { cmd: string[]; cwd: string; env?: Record<string, string> }[] = [];
  const signals: string[] = [];
  let killed = false;
  const spawn: Spawn = (cmd, o) => {
    calls.push({ cmd, cwd: o.cwd, ...(o.env !== undefined && { env: o.env }) });
    if (opts.throwOnSpawn === true) throw new Error("spawn boom");
    let resolveExit!: (n: number) => void;
    const exited = new Promise<number>((r) => { resolveExit = r; });
    // ignoreSigterm implies the run is in-flight until SIGKILL.
    if (opts.hang !== true && opts.ignoreSigterm !== true) resolveExit(opts.exitCode ?? 0);
    return {
      exited,
      kill: (sig) => {
        signals.push(sig ?? "SIGTERM");
        if (opts.ignoreSigterm === true && (sig ?? "SIGTERM") !== "SIGKILL") return; // child traps SIGTERM
        killed = true;
        resolveExit(opts.exitCode ?? 143);
      },
    };
  };
  return { spawn, calls, signals, wasKilled: () => killed };
}

async function flush() {
  for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r));
}

const events = (published: Envelope[]) =>
  published.filter((e) => e.type === "system.bus.process").map((e) => e.payload);
const outcomes = (published: Envelope[]) => events(published).map((p) => p.outcome);
const last = (published: Envelope[]) => { const e = events(published); return e[e.length - 1]; };

// ===========================================================================

describe("resolveArgv", () => {
  test("substitutes a declared int param (payload over default)", () => {
    expect(resolveArgv(SPEC, { days: 4 })).toEqual([
      "bun", "examples/build-journal/run-journal.ts", "--llm", "--days", "4", "--post", "--deploy",
    ]);
  });
  test("falls back to the default when payload omits the param", () => {
    expect(resolveArgv(SPEC, {})[4]).toBe("7");
  });
  test("rejects a non-integer int param (no argv injection)", () => {
    expect(() => resolveArgv(SPEC, { days: "--rm-rf" })).toThrow(/integer/);
    expect(() => resolveArgv(SPEC, { days: 1.5 })).toThrow(/integer/);
  });
  test("string param honours an enum", () => {
    const s: ProcessSpec = { name: "x", cwd: "/c", argv: ["echo", "{mode}"], timeout_ms: 1000, detach: false, params: { mode: { type: "string", enum: ["a", "b"] } } };
    expect(resolveArgv(s, { mode: "a" })).toEqual(["echo", "a"]);
    expect(() => resolveArgv(s, { mode: "c" })).toThrow(/one of/);
  });
  test("missing required param (no default) throws", () => {
    const s: ProcessSpec = { name: "x", cwd: "/c", argv: ["echo", "{v}"], timeout_ms: 1000, detach: false, params: { v: { type: "string" } } };
    expect(() => resolveArgv(s, {})).toThrow(/required/);
  });
});

describe("loadProcessSpec", () => {
  let dir = "";
  const write = (name: string, body: string) => writeFileSync(join(dir, `${name}.yaml`), body);
  beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "cortex-processes-")); });
  afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

  test("loads + validates a well-formed spec", async () => {
    write("good", "name: good\ncwd: /abs\nargv: [bun, run.ts, --days, \"{days}\"]\nparams:\n  days: { type: int, default: 7 }\n");
    const spec = await loadProcessSpec(dir, "good");
    expect(spec.cwd).toBe("/abs");
    expect(spec.timeout_ms).toBeGreaterThan(0); // schema default applied
  });
  test("rejects a traversal / non-segment name", async () => {
    await expect(loadProcessSpec(dir, "../etc/passwd")).rejects.toThrow(/process name/);
  });
  test("rejects a relative cwd", async () => {
    write("relcwd", "name: relcwd\ncwd: ./rel\nargv: [echo, hi]\n");
    await expect(loadProcessSpec(dir, "relcwd")).rejects.toThrow(/absolute/);
  });
  test("rejects a name/filename mismatch", async () => {
    write("mism", "name: other\ncwd: /abs\nargv: [echo, hi]\n");
    await expect(loadProcessSpec(dir, "mism")).rejects.toThrow(/must match filename/);
  });
  test("rejects an undeclared argv token (fail-closed)", async () => {
    write("badtok", "name: badtok\ncwd: /abs\nargv: [echo, \"{nope}\"]\n");
    await expect(loadProcessSpec(dir, "badtok")).rejects.toThrow(/no declared param/);
  });
  test("rejects `enum` on an int param (fail-closed)", async () => {
    write("intenum", "name: intenum\ncwd: /abs\nargv: [echo, \"{n}\"]\nparams:\n  n: { type: int, enum: [\"1\", \"2\"] }\n");
    await expect(loadProcessSpec(dir, "intenum")).rejects.toThrow(/enum/);
  });
  test("rejects an unconstrained string param (needs enum or freeform)", async () => {
    write("freestr", "name: freestr\ncwd: /abs\nargv: [echo, \"{s}\"]\nparams:\n  s: { type: string }\n");
    await expect(loadProcessSpec(dir, "freestr")).rejects.toThrow(/enum.*freeform|freeform/);
  });
  test("accepts an explicitly free-form string param", async () => {
    write("freeok", "name: freeok\ncwd: /abs\nargv: [echo, \"{s}\"]\nparams:\n  s: { type: string, freeform: true }\n");
    expect((await loadProcessSpec(dir, "freeok")).params.s!.freeform).toBe(true);
  });
  test("rejects a non-integer default on an int param", async () => {
    write("badint", "name: badint\ncwd: /abs\nargv: [echo, \"{n}\"]\nparams:\n  n: { type: int, default: 1.5 }\n");
    await expect(loadProcessSpec(dir, "badint")).rejects.toThrow(/default.*integer/);
  });
  test("rejects a timeout_ms over the ack_wait ceiling", async () => {
    write("slow", "name: slow\ncwd: /abs\nargv: [echo, hi]\ntimeout_ms: 1500000\n"); // 25 min > 19 min cap
    await expect(loadProcessSpec(dir, "slow")).rejects.toThrow(/ack_wait|timeout_ms/);
  });
  test("the shipped examples/processes/build-journal.yaml is a valid spec", async () => {
    const examplesDir = join(import.meta.dir, "..", "..", "..", "examples", "processes");
    const spec = await loadProcessSpec(examplesDir, "build-journal");
    expect(spec.detach).toBe(true);
    expect(spec.params.days!.type).toBe("int");
  });
});

describe("createProcessRunner", () => {
  test("exit 0 → started+completed, no throw, spawned with spec cwd + resolved argv", async () => {
    const { runtime, published } = fakeRuntime();
    const sp = fakeSpawn({ exitCode: 0 });
    const handler = createProcessRunner({ runtime, source: SOURCE, processesDir: "/unused", loadSpec: () => SPEC, spawn: sp.spawn });

    await handler(activation({ days: 7 }), target());
    await flush();

    expect(sp.calls).toHaveLength(1);
    expect(sp.calls[0]!.cwd).toBe("/abs/pulse");
    expect(sp.calls[0]!.cmd).toContain("--days");
    expect(sp.calls[0]!.cmd).toContain("7");
    expect(outcomes(published)).toEqual(["started", "completed"]);
    expect(last(published)!.process).toBe("build-journal");
  });

  test.each([false, true])("snapshots enum-constrained execution inputs before started and retains them after deletion; default=%s", async (useDefault) => {
    const root = mkdtempSync(join(tmpdir(), "process-snapshot-"));
    const file = join(root, "routine.yaml"); writeFileSync(file, "owned definition");
    const { runtime, published } = fakeRuntime(); let snapshot: string | undefined;
    const spec: ProcessSpec = { ...SPEC, cwd: root, argv: ["bun", "-e", "await Bun.sleep(50); if (await Bun.file(process.argv[1]).text() !== 'owned definition') process.exit(1)", "{flow}"], params: { flow: { type: "string", enum: [file], ...(useDefault ? { default: file } : {}) } }, snapshot_inputs: { flow: root } };
    const spawn: Spawn = (cmd, options) => {
      snapshot = cmd.at(-1);
      expect(snapshot).not.toBe(file); expect(snapshot && readFileSync(snapshot, "utf8")).toBe("owned definition");
      unlinkSync(file);
      const child = Bun.spawn(cmd, { cwd: options.cwd, env: options.env, stdout: "pipe", stderr: "pipe" });
      return { exited: child.exited, kill: () => { child.kill(); } };
    };
    try {
      await createProcessRunner({ runtime, source: SOURCE, processesDir: root, loadSpec: () => spec, spawn })(activation(useDefault ? {} : { flow: file }), target());
      await flush(); expect(outcomes(published)).toEqual(["started", "completed"]);
      expect(readdirSync(root)).toEqual([]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("validates original source enums and all parameters before snapshot access", async () => {
    const { runtime, published } = fakeRuntime(); const sp = fakeSpawn(); let captures = 0;
    const handler = createProcessRunner({ runtime, source: SOURCE, processesDir: "/unused", loadSpec: () => ({ ...SPEC, snapshot_inputs: { flow: "/allowed" }, params: { flow: { type: "string", enum: ["/allowed/source.yaml"] }, days: { type: "int" } } }), spawn: sp.spawn,
      snapshotInputs: (_inputs, payload) => { captures++; return Promise.resolve({ payload, cleanup: () => Promise.resolve() }); },
    });
    await handler(activation({ flow: "/not-allowed/source.yaml", days: 1 }), target());
    await handler(activation({ flow: "/allowed/source.yaml", days: "wrong" }), target());
    await flush(); expect(captures).toBe(0); expect(sp.calls).toEqual([]); expect(outcomes(published)).toEqual(["failed", "failed"]);
  });

  test("refuses missing execution snapshots before started or spawn", async () => {
    const { runtime, published } = fakeRuntime(); const sp = fakeSpawn();
    const spec: ProcessSpec = { ...SPEC, snapshot_inputs: { days: "/unavailable" } };
    await createProcessRunner({ runtime, source: SOURCE, processesDir: "/unused", loadSpec: () => spec, spawn: sp.spawn })(activation({ days: 7 }), target());
    await flush(); expect(sp.calls).toEqual([]); expect(outcomes(published)).toEqual(["failed"]);
  });

  test.each([false, true])("snapshot cleanup failure preserves terminal evidence and produces diagnostics: detach=%s", async (detach) => {
    const { runtime, published } = fakeRuntime(); const sp = fakeSpawn(); const diagnostics: string[] = [];
    const handler = createProcessRunner({ runtime, source: SOURCE, processesDir: "/unused", loadSpec: () => ({ ...SPEC, detach }), spawn: sp.spawn,
      snapshotInputs: async (_inputs, payload) => ({ payload, cleanup: async () => { throw new Error("retained snapshot /owned/.execution-fixture cleanup denied"); } }),
      log: { info: () => undefined, error: (message) => { diagnostics.push(message); } },
    });
    await handler(activation({ days: 7 }), target()); await flush(); await flush();
    expect(outcomes(published)).toEqual(["started", "completed"]);
    expect(diagnostics).toEqual([expect.stringContaining("input-snapshot-cleanup-failed")]);
    expect(diagnostics[0]).toContain("/owned/.execution-fixture");
  });

  test("every visibility event shares the attempt identity and a retry gets a new one", async () => {
    const { runtime, published } = fakeRuntime();
    const sp = fakeSpawn({ exitCode: 1 });
    const handler = createProcessRunner({ runtime, source: SOURCE, processesDir: "/unused", loadSpec: () => SPEC, spawn: sp.spawn });

    const attempt = activation({ days: 7 });
    await expect(handler(attempt, target())).rejects.toThrow();
    await expect(handler(attempt, target())).rejects.toThrow();
    await flush();

    const attempts = events(published);
    expect(attempts).toHaveLength(4);
    const [first, firstFinish, second, secondFinish] = attempts;
    expect(first).toEqual(expect.objectContaining({ attempt_id: expect.any(String), started_at: expect.any(String) }));
    expect(firstFinish).toMatchObject({ attempt_id: first?.attempt_id, started_at: first?.started_at });
    expect(second).toEqual(expect.objectContaining({ attempt_id: expect.any(String), started_at: expect.any(String) }));
    expect(secondFinish).toMatchObject({ attempt_id: second?.attempt_id, started_at: second?.started_at });
    expect(second?.attempt_id).not.toBe(first?.attempt_id);
  });

  // glossary-ignore: path, node
  for (const env of [undefined, ["HOME", "PATH"]]) {
    test(`spawn receives explicit builder env (${env ? "allow-list" : "full env"})`, async () => {
      const seeded = {
        PULSE_PRINCIPAL: "jc", PULSE_STACK: "default",
        PULSE_NATS_URL: "nats://localhost:4222", PULSE_NATS_CREDS: "/test/pulse.creds",
        MF_SERVES_GOAL: "old-goal", MF_SERVES_NODE: "old-node", MF_CORRELATION_ID: "old-correlation",
        PR_TEST_SECRET: "nope",
      };
      const saved = Object.fromEntries(Object.keys(seeded).map((key) => [key, process.env[key]]));
      Object.assign(process.env, seeded);
      try {
        const spec = { ...SPEC, env };
        for (const serves of [{ goal: "G1", node: "n1" }, { goal: "G1" }, undefined]) {
          const act = { ...activation({}), serves, correlationId: serves ? "c1" : undefined };
          const expected = { ...buildProcessEnv({ spec, activation: act, parentEnv: process.env }), [CORTEX_PROCESS_FAILURE_FILE]: expect.stringContaining("cortex-process-failure-") };
          const sp = fakeSpawn({ exitCode: 0 });
          await createProcessRunner({ runtime: fakeRuntime().runtime, source: SOURCE, processesDir: "/x", loadSpec: () => spec, spawn: sp.spawn })(act, target());
          await flush();
          expect(sp.calls[0]!.env).toEqual(expected);
          expect(sp.calls[0]!.env!.PULSE_NATS_CREDS).toBe(seeded.PULSE_NATS_CREDS);
          expect(sp.calls[0]!.env!.MF_SERVES_GOAL).toBe(serves?.goal);
          expect(sp.calls[0]!.env!.MF_SERVES_NODE).toBe(serves?.node);
          expect(sp.calls[0]!.env!.MF_CORRELATION_ID).toBe(act.correlationId);
          expect(sp.calls[0]!.env!.PR_TEST_SECRET).toBe(env ? undefined : "nope");
        }
      } finally {
        for (const [key, value] of Object.entries(saved)) {
          if (value === undefined) Reflect.deleteProperty(process.env, key);
          else process.env[key] = value;
        }
      }
    });
  }

  test("the spec name comes from target.process, NOT the payload", async () => {
    const { runtime } = fakeRuntime();
    const seen: string[] = [];
    const handler = createProcessRunner({
      runtime, source: SOURCE, processesDir: "/unused",
      loadSpec: (name) => { seen.push(name); return SPEC; },
      spawn: fakeSpawn({ exitCode: 0 }).spawn,
    });
    // payload tries to smuggle a different process name — must be ignored.
    await handler(activation({ days: 7, process: "evil", argv: ["rm", "-rf", "/"] }), target({ process: "build-journal" }));
    await flush();
    expect(seen).toEqual(["build-journal"]);
  });

  test("a failed child's stated reason joins the failure reason, and its file is removed", async () => {
    const { runtime, published } = fakeRuntime();
    const written: string[] = [];
    const spawn: Spawn = (_cmd, options) => {
      const file = options.env[CORTEX_PROCESS_FAILURE_FILE]!;
      written.push(file);
      writeFileSync(file, "Step failed:\n  nobody took this task");
      return { exited: Promise.resolve(1), kill: () => {} };
    };
    const handler = createProcessRunner({ runtime, source: SOURCE, processesDir: "/unused", loadSpec: () => SPEC, spawn });
    await expect(handler(activation({}), target())).rejects.toThrow(/nobody took this task/);
    await flush();
    expect(last(published)!.reason).toBe("exit-1: Step failed: nobody took this task");
    expect(existsSync(written[0]!)).toBe(false);
  });

  test("a child that succeeds keeps no failure reason", async () => {
    const { runtime, published } = fakeRuntime();
    const spawn: Spawn = (_cmd, options) => {
      writeFileSync(options.env[CORTEX_PROCESS_FAILURE_FILE]!, "ignored");
      return { exited: Promise.resolve(0), kill: () => {} };
    };
    const handler = createProcessRunner({ runtime, source: SOURCE, processesDir: "/unused", loadSpec: () => SPEC, spawn });
    await handler(activation({}), target());
    await flush();
    expect(outcomes(published)).toEqual(["started", "completed"]);
    expect(last(published)!.reason).toBeUndefined();
  });

  test("non-zero exit → failed + throws", async () => {
    const { runtime, published } = fakeRuntime();
    const handler = createProcessRunner({ runtime, source: SOURCE, processesDir: "/unused", loadSpec: () => SPEC, spawn: fakeSpawn({ exitCode: 2 }).spawn });
    let threw = false;
    try { await handler(activation({}), target()); } catch { threw = true; }
    await flush();
    expect(threw).toBe(true);
    expect(outcomes(published)).toEqual(["started", "failed"]);
    expect(last(published)!.reason).toBe("exit-2");
  });

  test("watchdog timeout → kills + failed + throws", async () => {
    const { runtime, published } = fakeRuntime();
    const sp = fakeSpawn({ hang: true });
    const fastSpec: ProcessSpec = { ...SPEC, timeout_ms: 10 };
    const handler = createProcessRunner({ runtime, source: SOURCE, processesDir: "/unused", loadSpec: () => fastSpec, spawn: sp.spawn });
    let threw = false;
    try { await handler(activation({}), target()); } catch { threw = true; }
    await flush();
    expect(threw).toBe(true);
    expect(sp.wasKilled()).toBe(true);
    expect(String(last(published)!.reason)).toContain("timeout");
  });

  test("spawn throws → failed + throws", async () => {
    const { runtime, published } = fakeRuntime();
    const handler = createProcessRunner({ runtime, source: SOURCE, processesDir: "/unused", loadSpec: () => SPEC, spawn: fakeSpawn({ throwOnSpawn: true }).spawn });
    let threw = false;
    try { await handler(activation({}), target()); } catch { threw = true; }
    await flush();
    expect(threw).toBe(true);
    expect(String(last(published)!.reason)).toContain("spawn");
  });

  test("watchdog escalates SIGTERM → SIGKILL when the child ignores SIGTERM", async () => {
    const { runtime, published } = fakeRuntime();
    const sp = fakeSpawn({ ignoreSigterm: true });
    const fastSpec: ProcessSpec = { ...SPEC, timeout_ms: 10 };
    const handler = createProcessRunner({
      runtime, source: SOURCE, processesDir: "/unused", loadSpec: () => fastSpec, spawn: sp.spawn, sigkillGraceMs: 10,
    });
    let threw = false;
    try { await handler(activation({}), target()); } catch { threw = true; }
    await flush();
    expect(sp.signals).toContain("SIGKILL");   // escalated past the ignored SIGTERM
    expect(threw).toBe(true);
    expect(String(last(published)!.reason)).toContain("timeout");
  });

  test("detach: handler returns before the run finishes; completes in background", async () => {
    const { runtime, published } = fakeRuntime();
    const detachSpec: ProcessSpec = { ...SPEC, detach: true };
    const handler = createProcessRunner({ runtime, source: SOURCE, processesDir: "/unused", loadSpec: () => detachSpec, spawn: fakeSpawn({ exitCode: 0 }).spawn });
    await handler(activation({}), target());   // returns without awaiting the run
    await flush();                             // background supervise settles
    expect(outcomes(published)).toEqual(["started", "completed"]);
  });

  test("detach + non-zero exit → failed visibility, NO throw (can't re-fire)", async () => {
    const { runtime, published } = fakeRuntime();
    const detachSpec: ProcessSpec = { ...SPEC, detach: true };
    const handler = createProcessRunner({ runtime, source: SOURCE, processesDir: "/unused", loadSpec: () => detachSpec, spawn: fakeSpawn({ exitCode: 1 }).spawn });
    let threw = false;
    try { await handler(activation({}), target()); } catch { threw = true; }
    await flush();
    expect(threw).toBe(false);
    expect(outcomes(published)).toEqual(["started", "failed"]);
  });

  test("no process name → failed + RETURNS (deterministic, no throw, no started)", async () => {
    const { runtime, published } = fakeRuntime();
    const handler = createProcessRunner({ runtime, source: SOURCE, processesDir: "/unused", loadSpec: () => SPEC, spawn: fakeSpawn().spawn });
    await handler(activation({}), target({ process: undefined }));
    await flush();
    expect(outcomes(published)).toEqual(["failed"]);
    expect(last(published)!.reason).toBe("no-process-name");
  });

  test("bad spec → failed + RETURNS (deterministic, no throw)", async () => {
    const { runtime, published } = fakeRuntime();
    const handler = createProcessRunner({
      runtime, source: SOURCE, processesDir: "/unused",
      loadSpec: () => { throw new Error("ENOENT"); },
      spawn: fakeSpawn().spawn,
    });
    let threw = false;
    try { await handler(activation({}), target()); } catch { threw = true; }
    await flush();
    expect(threw).toBe(false);
    expect(outcomes(published)).toEqual(["failed"]);
    expect(String(last(published)!.reason)).toContain("spec:");
  });
});
