import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { connect, JSONCodec, StorageType, type NatsConnection } from "nats";
import type { Envelope } from "../src/bus/myelin/envelope-validator";
import type { LiveWorkSnapshot } from "../src/desk-api/wire/live-work";

const source = resolve(import.meta.dir, "..");
const natsBin = Bun.which("nats-server");
assert(natsBin, "nats-server must be on PATH");
const root = mkdtempSync(join(tmpdir(), "cortex-desk-live-work-"));
const principal = "proof";
const stack = "default";
const prefix = `local.${principal}.${stack}`;
const firedSubject = `${prefix}.reflex.activation.fired`;
const target = "@proof/process-proof";
const codec = JSONCodec<Envelope>();
const collected: { subject: string; data: Uint8Array; event: Envelope }[] = [];
const subprocesses: ReturnType<typeof Bun.spawn>[] = [];
const sockets: WebSocket[] = [];
let nc: NatsConnection | undefined;

function reservePort() {
  return Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data(socket) { socket.end(); } } });
}

async function flush(connection: NatsConnection): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => { reject(new Error("Timed out flushing local NATS")); }, 2_000);
  });
  try {
    await Promise.race([connection.flush(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

function spawn(argv: string[], env: Record<string, string>) {
  const subprocess = Bun.spawn(argv, { cwd: source, env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  subprocesses.push(subprocess);
  return subprocess;
}

async function until<T>(
  description: string,
  read: () => T | false | undefined | Promise<T | false | undefined>,
  timeout = 12_000,
): Promise<T> {
  const deadline = performance.now() + timeout;
  let failureKind: string | undefined;
  do {
    for (const [index, child] of subprocesses.entries()) {
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`${index === 0 ? "NATS" : "Cortex"} exited during ${description} (${child.exitCode ?? child.signalCode})`);
      }
    }
    try {
      const value = await read();
      if (value !== undefined && value !== false) return value;
    } catch (error) {
      if (error instanceof DOMException && error.name === "TimeoutError") {
        failureKind = error.name;
      } else if (error instanceof Error && "code" in error &&
          ["ECONNREFUSED", "CONNECTION_REFUSED", "CONNECTION_TIMEOUT", "404"].includes(String(error.code))) {
        failureKind = String(error.code);
      } else {
        throw error;
      }
    }
    await Bun.sleep(40);
  } while (performance.now() < deadline);
  const lastFailure = failureKind ? ` (last failure: ${failureKind})` : "";
  throw new Error(`Timed out waiting for ${description}${lastFailure}`);
}

const brokerReservation = reservePort();
const mcReservation = reservePort();
const brokerPort = brokerReservation.port;
const mcPort = mcReservation.port;
const server = `nats://127.0.0.1:${brokerPort}`;
const origin = `http://127.0.0.1:${mcPort}`;
const route = `${origin}/api/desk/live-work`;
const socketUrl = `ws://127.0.0.1:${mcPort}/ws/desk/live-work`;
const invalidation = '{"type":"desk.live-work.changed","version":1}';

function wallSocket(requestOrigin: string) {
  const Socket = WebSocket as unknown as new (url: string, options: { headers: Record<string, string> }) => WebSocket;
  const ws = new Socket(socketUrl, { headers: { Origin: requestOrigin } });
  sockets.push(ws);
  const frames: unknown[] = [];
  ws.addEventListener("message", event => { frames.push(event.data); });
  const opened = new Promise<boolean>((resolve, reject) => {
    const timeout = setTimeout(() => { reject(new Error("Scoped WebSocket upgrade timed out")); }, 5_000);
    const settle = (isOpen: boolean) => {
      clearTimeout(timeout);
      resolve(isOpen);
    };
    ws.addEventListener("open", () => { settle(true); }, { once: true });
    ws.addEventListener("error", () => { settle(false); }, { once: true });
    ws.addEventListener("close", () => { settle(false); }, { once: true });
  });
  return { ws, opened, frames };
}
const localPrincipal = "principal@cortex.example";
const paths = {
  home: join(root, "home"),
  config: join(root, "config"),
  state: join(root, "state"),
  cache: join(root, "cache"),
  data: join(root, "data"),
  events: join(root, "events"),
  processes: join(root, "processes"),
  store: join(root, "store"),
  runtime: join(root, "runtime"),
};
for (const path of Object.values(paths)) mkdirSync(path);
const childEnv = {
  HOME: paths.home, USER: "proof", LOGNAME: "proof",
  PATH: dirname(process.execPath),
  XDG_CONFIG_HOME: paths.config, XDG_STATE_HOME: paths.state, XDG_CACHE_HOME: paths.cache,
  XDG_DATA_HOME: paths.data, XDG_RUNTIME_DIR: paths.runtime,
  CORTEX_DATA_DIR: paths.data, CORTEX_STATE_DIR: paths.state, CORTEX_CONFIG_DIR: paths.config,
  CORTEX_PROCESSES_DIR: paths.processes,
};
const config = join(root, "cortex.yaml");
const mc = join(root, "mc.yaml");
const persona = join(root, "persona.md");
const child = join(root, "child.ts");
const spec = join(paths.processes, "process-proof.yaml");
const launches = join(root, "launches.log");
const release = join(root, "child-release");
const exits = join(root, "child-exits.log");
const childSnippet = `
import { appendFileSync, existsSync, readFileSync, unlinkSync } from "node:fs";
const [launches, release, exits] = process.argv.slice(2);
appendFileSync(launches, String(process.pid) + "\\n");
const deadline = Date.now() + 15_000;
while (!existsSync(release) && Date.now() < deadline) await Bun.sleep(20);
const released = existsSync(release);
const status = released ? Number(readFileSync(release, "utf8")) : 70;
if (released) unlinkSync(release);
appendFileSync(exits, String(process.pid) + "\\n");
process.exit(status);
`;
const writeConfig = (path: string, value: Record<string, unknown>) => { writeFileSync(path, JSON.stringify(value, null, 2), { mode: 0o600 }); };
writeFileSync(persona, "# Local installation probe\n");
writeFileSync(child, childSnippet);
writeConfig(mc, { port: mcPort, governance: { principals: [localPrincipal], local_principal: localPrincipal }, hooks: { rawEventsDir: paths.events } });
writeConfig(config, {
  principal: { id: principal, displayName: "Proof" },
  agents: [{ id: "proof-agent", displayName: "Proof Agent", persona, presence: {}, runtime: { substrate: "claude-code", mode: "in-process", capabilities: [] }, trust: [] }],
  claude: {},
  nats: { url: server },
  mc: { enabled: true, configPath: mc, dbPath: join(root, "mc.db"), port: mcPort, desk: { enabled: true } },
  reflex_activation: { targets: [{ target, capability: "process.run", assistant: "cortex", handler: "process", process: "process-proof" }] },
});
writeConfig(spec, { name: "process-proof", argv: [process.execPath, "--no-env-file", child, launches, release, exits], cwd: root, timeout_ms: 16_000, env: [] });

async function snapshot() {
  const response = await fetch(route, { signal: AbortSignal.timeout(4_000) });
  assert.equal(response.status, 200);
  const body = await response.json() as LiveWorkSnapshot;
  assert(!JSON.stringify(body).includes("process-proof"));
  return body;
}

const jobs = (body: LiveWorkSnapshot) => body.runs.filter(run => run.source === "cortex");
const completedJobs = (body: LiveWorkSnapshot) => jobs(body).filter(run => run.state === "completed");
const launchCount = () => existsSync(launches) ? readFileSync(launches, "utf8").trim().split("\n").length : 0;
const streamEvent = (type: string, outcome: string, after = 0) =>
  collected.slice(after).find(({ event }) => event.type === type && event.payload.outcome === outcome);

try {
  brokerReservation.stop();
  spawn([natsBin, "-a", "127.0.0.1", "-p", String(brokerPort), "-js", "-sd", paths.store], childEnv);
  nc = await until("local JetStream", () => connect({ servers: server, reconnect: false, timeout: 1_000 }));
  const manager = await nc.jetstreamManager({ timeout: 1_000 });
  await manager.streams.add({ name: "REFLEX", subjects: [firedSubject], storage: StorageType.File });
  const jetstream = nc.jetstream({ timeout: 1_000 });
  const subscription = nc.subscribe(`${prefix}.>`, { callback: (error, message) => {
    if (!error) collected.push({ subject: message.subject, data: message.data, event: codec.decode(message.data) });
  } });
  await flush(nc);

  mcReservation.stop();
  spawn([process.execPath, "--no-env-file", join(source, "src/cortex.ts"), "start", "--strict", "--config", config], childEnv);
  await until("daemon and production background subscription", async () => {
    await manager.consumers.info("REFLEX", `cortex-reflex-activation-${principal}`);
    const body = await snapshot();
    return body.sources.some(item => item.source === "cortex" && item.state === "ready");
  }, 22_000);
  console.log("Real Cortex CLI, REFLEX consumer and background projection ready");

  const denied = wallSocket("https://foreign.example.invalid");
  const firstWall = wallSocket(origin);
  assert.deepEqual(await Promise.all([denied.opened, firstWall.opened]), [false, true]);
  console.log("Scoped WebSocket accepted the same origin and rejected a foreign origin");

  const decision = crypto.randomUUID();
  const correlation = crypto.randomUUID();
  const sovereignty: Envelope["sovereignty"] = { classification: "local", data_residency: "NZ", max_hop: 0, frontier_ok: false, model_class: "any" };
  async function fire() {
    const envelope: Envelope = {
      id: crypto.randomUUID(), timestamp: new Date().toISOString(), source: `${principal}.${stack}.reflex`,
      type: "reflex.activation.fired", correlation_id: correlation, sovereignty,
      payload: { target, decision_id: decision, idempotency_key: decision, payload: {} },
      extensions: { decision_id: decision, actor: { type: "system", id: "local-proof" } },
    };
    const acknowledged = await jetstream.publish(firedSubject, codec.encode(envelope));
    assert.equal(acknowledged.stream, "REFLEX");
    return acknowledged.seq;
  }
  await fire();
  await until("first actual child", () => launchCount() === 1);
  const first = await until("first working run", async () => jobs(await snapshot()).find(run => run.state === "working"));
  await until("first working invalidation", () => firstWall.frames.length > 0);
  assert(firstWall.frames.every(frame => frame === invalidation));
  firstWall.ws.close();
  await until("first socket closed", () => firstWall.ws.readyState === WebSocket.CLOSED);

  writeFileSync(release, "7");
  const firstTerminalMessage = await until("first failed process terminal", () => streamEvent("system.bus.process", "failed"));
  const firstLedgerMessage = await until("first failed execution ledger", () => streamEvent("execution.run.finished", "failed"));
  const firstTerminal = firstTerminalMessage.event;
  const firstLedger = firstLedgerMessage.event;
  assert.equal(firstTerminal.id, firstLedger.payload.run_id);
  assert(firstTerminal.payload.attempt_id);
  assert.equal(firstTerminal.payload.attempt_id, firstLedger.extensions?.attempt_id);
  assert.equal(firstLedger.correlation_id, correlation);
  const failed = await until("first failed Desk run", async () => completedJobs(await snapshot()).find(run => run.id === first.id && run.outcome === "failed"));
  assert.equal(failed.state, "completed");
  assert.equal(jobs(await snapshot()).length, 1);
  console.log("Actual exit 7 produced matching process/ledger IDs and one completed failed Desk attempt");

  const beforeReplay = collected.length;
  nc.publish(firstTerminalMessage.subject, firstTerminalMessage.data);
  nc.publish(firstLedgerMessage.subject, firstLedgerMessage.data);
  await flush(nc);
  await until("both duplicate events delivered by NATS", () => {
    const replayed = collected.slice(beforeReplay);
    return replayed.some(message => message.event.id === firstTerminal.id) &&
      replayed.some(message => message.event.id === firstLedger.id);
  });
  assert.deepEqual(jobs(await snapshot()).map(run => run.id), [first.id]);
  console.log("The broker delivered both replays to the probe and Desk showed one attempt");

  const reconnected = wallSocket(origin);
  assert.equal(await reconnected.opened, true);
  assert.equal(completedJobs(await snapshot()).find(run => run.id === first.id)?.outcome, "failed");
  console.log("HTTP reconciliation observed the failure during disconnection and after reconnect");

  const nextEvent = collected.length;
  await fire();
  await until("same-decision retry actual child", () => launchCount() === 2);
  const retry = await until("separate working retry", async () => jobs(await snapshot()).find(run => run.state === "working" && run.id !== first.id));
  assert.deepEqual(jobs(await snapshot()).map(run => run.id).sort(), [first.id, retry.id].sort());
  await until("retry working invalidation after reconnect", () => reconnected.frames.length > 0);
  const beforeCompletion = reconnected.frames.length;
  writeFileSync(release, "0");
  const { event: retryTerminal } = await until("retry successful process terminal", () => streamEvent("system.bus.process", "completed", nextEvent));
  const { event: retryLedger } = await until("retry successful execution ledger", () => streamEvent("execution.run.finished", "succeeded", nextEvent));
  assert.equal(retryTerminal.id, retryLedger.payload.run_id);
  assert(retryTerminal.payload.attempt_id);
  assert.equal(retryTerminal.payload.attempt_id, retryLedger.extensions?.attempt_id);
  assert.notEqual(retryTerminal.payload.attempt_id, firstTerminal.payload.attempt_id);
  assert.equal(retryLedger.correlation_id, correlation);
  const complete = await until("two distinct Desk outcomes", async () => {
    const body = await snapshot();
    const current = completedJobs(body);
    if (jobs(body).length === 2 && current.some(run => run.id === retry.id && run.outcome === "succeeded")) {
      return current;
    }
    return undefined;
  });
  assert.equal(complete.find(run => run.id === first.id)?.outcome, "failed");
  await until("retry completion invalidation", () => reconnected.frames.length > beforeCompletion);
  assert(denied.frames.length === 0);
  assert([...firstWall.frames, ...reconnected.frames].every(frame => frame === invalidation));
  console.log("The reconnected socket received only exact content-free v1 invalidations");
  const duplicateSequence = await fire();
  await until("duplicate fire acknowledged", async () => {
    const consumer = await manager.consumers.info("REFLEX", `cortex-reflex-activation-${principal}`);
    return consumer.ack_floor.stream_seq >= duplicateSequence;
  });
  assert.equal(launchCount(), 2, "a duplicate activation after success cannot spawn a third child");
  console.log("Same decision retried after failure with fresh actual process/Desk IDs; success deduplicated the next fire");

  subscription.unsubscribe();
  console.log(JSON.stringify({ result: "passed", launches: launchCount(), outcomes: complete.map(run => run.outcome).sort() }));
} finally {
  brokerReservation.stop();
  mcReservation.stop();
  for (const socket of sockets) {
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) socket.close();
  }
  if (existsSync(launches)) {
    writeFileSync(release, "0");
  }
  await nc?.close();
  for (const subprocess of subprocesses.reverse()) {
    if (subprocess.exitCode !== null) continue;
    subprocess.kill("SIGTERM");
    const exited = await Promise.race([subprocess.exited.then(() => true), Bun.sleep(3_000).then(() => false)]);
    if (!exited) {
      subprocess.kill("SIGKILL");
      await Promise.race([subprocess.exited, Bun.sleep(1_000)]);
    }
  }
  if (existsSync(launches)) {
    const deadline = performance.now() + 17_000;
    while ((!existsSync(exits) || readFileSync(launches, "utf8") !== readFileSync(exits, "utf8")) && performance.now() < deadline) {
      await Bun.sleep(50);
    }
  }
  rmSync(root, { recursive: true, force: true });
}
