/**
 * `brain-consumer.ts` — Bot Packs B-1 (`docs/design-bot-packs.md` §5, §6, §8).
 *
 * The GENERAL capability-dispatch consumer for `kind: exec` brains. It is the
 * bus-side half of the `cortex-brain/v1` per-task seam: it pull-subscribes to
 * the agent's declared (non-code-review) capability task subjects, enforces
 * backpressure + sovereignty BEFORE spawning, runs the brain via
 * {@link RunBrainTask} (`exec-brain-runner.ts`), and routes each brain effect to
 * a host action under policy.
 *
 * ## Relationship to ReviewConsumer
 *
 * Modeled on `review-consumer.ts`'s skeleton (pull subscription per capability,
 * `maxConcurrent` backpressure, sovereignty enforcement, lifecycle envelope
 * publication, drain-on-stop) but GENERAL: where ReviewConsumer hard-codes the
 * `tasks.code-review.<flavor>` subject + the CC review pipeline, BrainConsumer
 * derives `local.{principal}.{stack}.tasks.{capability}` for each of the
 * agent's declared capabilities and runs the brain protocol bridge instead.
 *
 * It reuses the SHARED dispatch lifecycle builders
 * (`createDispatchTaskStartedEvent` / `…CompletedEvent` / `…FailedEvent`) so a
 * brain task's lifecycle stitches onto the dashboard exactly like a review's —
 * no copy-pasted envelope assembly.
 *
 * ## The four brain effect hooks (this consumer's policy seam)
 *
 *   - **`onPost`** — B-1 is BUS-ORIGINATED: there is no live surface session to
 *     post into (the adapter/surface bridge is B-2). So a brain's `post` effect
 *     is published as a `dispatch.task.post` lifecycle envelope carrying the
 *     text/attachment-ref + the task's source triple. We do NOT fake a
 *     `PlatformAdapter` wiring that can't be reached from a bus task — the
 *     honest B-1 behaviour is "publish the post intent onto the bus; B-2 renders
 *     it to the thread".
 *
 *   - **`onAskPrincipal`** — resolved through a pluggable {@link PrincipalGate}.
 *     B-1 ships ONE implementation: {@link DenyAllPrincipalGate}, a fail-closed
 *     placeholder returning `fail` with reason "no principal gate configured
 *     (B-2)". The typed seam is where B-2's real surface gate (the host-side
 *     principal check — the pulse#47 lesson) lands. Tests inject a stub gate
 *     that resolves a real principal + `pass`.
 *
 *   - **`onDispatch`** — enforces TWO host-side ceilings before publishing the
 *     fleet task (§8):
 *       1. the capability MUST be in the manifest's
 *          `brain.dispatch_capabilities[]` allow-list — a brain may dispatch
 *          only what its manifest allows; a violation is `effect_rejected`
 *          (`wont_do`), which the runner delivers back to the brain.
 *       2. sovereignty is DOWNGRADE-ONLY (§5 property 6): the brain's requested
 *          `model_class` may only TIGHTEN the agent's manifest ceiling, never
 *          loosen it. A loosening request is refused the same way.
 *     An allowed dispatch publishes a task envelope on the bus under the
 *     agent's own source identity.
 *
 *   - **`result`** — publishes `dispatch.task.completed` / `dispatch.task.failed`
 *     lifecycle envelopes exactly like ReviewConsumer does, via the shared
 *     builders + the `failedReasonToAckDecision` mapping the JetStream control.
 *
 * ## Lifecycle
 *
 *   1. `new BrainConsumer(opts)` — registers; does NOT subscribe.
 *   2. `await consumer.start(opts)` — opens ONE pull subscription PER declared
 *      capability. `processEnvelope` is the testability seam (drive an envelope
 *      without a real broker).
 *   3. `await consumer.stop()` — drains in-flight brain tasks, stops every
 *      subscription. Idempotent.
 *
 * ## Anti-scope (B-1)
 *
 *   - NOT the daemon lifecycle — socket transport, supervision, drain-on-reload
 *     of a long-lived brain are B-2. This consumer is per-task only.
 *   - NOT the surface bridge — `onPost` publishes a `dispatch.task.post` envelope; the
 *     adapter that renders it is B-2.
 *   - NOT federation — B-1 binds `local.` only; cross-principal brain dispatch
 *     is out of scope.
 */

import type { JetstreamBootRetryOptions } from "./jetstream/boot-retry";
import type { JsMsg } from "nats";
import type { MyelinRuntime } from "./myelin/runtime";
import type { Envelope } from "./myelin/envelope-validator";
import type { MyelinSubscriber, AckDecision } from "./myelin/subscriber";
import {
  evaluateSovereignty,
  type AgentModelClass,
  type EnvelopeSovereignty,
} from "./sovereignty-gate";
import { buildSource, type SystemEventSource } from "./system-events";
import {
  createDispatchTaskStartedEvent,
  createDispatchTaskCompletedEvent,
  createDispatchTaskFailedEvent,
  createDispatchTaskPostEvent,
  type DispatchTaskFailedReason,
  type BrainPostSource,
} from "./dispatch-events";
import { failedReasonToAckDecision } from "./review-consumer";
import type {
  RunBrainTask,
  BrainTaskHooks,
} from "../brain/exec-brain-runner";
import type { DaemonBrainHost } from "../brain/daemon-brain-host";
import type { DispatchStateRecorder } from "../common/agents/dispatch-state-recorder";
import type {
  TaskEvent,
  TaskSource,
  PostEffect,
  PostLogEffect,
  AskPrincipalEffect,
  DispatchEffect,
  ResultEffect,
  GateVerdictValue,
  BrainReason,
} from "../brain/protocol";

// ---------------------------------------------------------------------------
// Principal gate — the ask_principal seam
// ---------------------------------------------------------------------------

/**
 * The host-side principal gate that answers a brain's `ask_principal` effect.
 *
 * The brain NEVER infers a verdict from chat text — the host performs the
 * principal check and forwards a {@link GateVerdictValue} carrying the
 * HOST-RESOLVED principal (the pulse#47 lesson; §5 "Protocol contract
 * details"). This is the typed seam B-2's surface gate plugs into; B-1 ships
 * only {@link DenyAllPrincipalGate}.
 */
export interface PrincipalGate {
  /**
   * Resolve a gate. Returns the verdict + the host-resolved principal id (+
   * optional notes). A `fail` verdict closes the gate negatively; the brain
   * decides how to degrade.
   */
  resolve(input: {
    agentId: string;
    taskId: string;
    gate: string;
    prompt: string;
    source: TaskSource;
  }): Promise<{ verdict: GateVerdictValue; principal: string; notes?: string }>;
}

/**
 * The B-1 fail-closed principal gate. There is no host-side surface gate in
 * B-1 (it lands in B-2), so every `ask_principal` resolves to `fail` with a
 * legible reason. A brain that needs a principal verdict in B-1 must degrade;
 * it can never get a `pass` it wasn't entitled to. The resolved principal is
 * empty because none was checked — paired with `fail`, the brain treats the
 * gate as denied.
 */
export class DenyAllPrincipalGate implements PrincipalGate {
  resolve(): Promise<{
    verdict: GateVerdictValue;
    principal: string;
    notes?: string;
  }> {
    return Promise.resolve({
      verdict: "fail",
      principal: "",
      notes: "no principal gate configured (B-2)",
    });
  }
}

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/**
 * Minimal snapshot of an agent's runtime the BrainConsumer needs. Kept narrow
 * so tests build a fixture without the full Zod-validated `Agent`.
 */
/**
 * Finite default concurrency for exec brains (sage cortex#1033 round 3):
 * one subprocess at a time unless the manifest raises it explicitly.
 */
export const DEFAULT_BRAIN_MAX_CONCURRENT = 1;

export interface BrainConsumerAgent {
  /** Logical agent id — stamped onto every emitted envelope. */
  id: string;
  /**
   * The capabilities this brain OFFERS the fleet (`runtime.capabilities`).
   * The consumer binds one subscription per capability and routes inbound
   * `tasks.{capability}` envelopes to the brain.
   */
  capabilities: readonly string[];
  /**
   * The manifest ALLOW-LIST for `dispatch` effects (`brain.dispatch_capabilities`).
   * A brain `dispatch` for a capability NOT in this list is refused host-side
   * (§8). Empty = a brain that may dispatch nothing.
   */
  dispatchCapabilities: readonly string[];
  /** Optional `maxConcurrent` — admit at most this many in-flight tasks. */
  maxConcurrent?: number;
  /**
   * The agent's declared model class — the manifest ceiling for the
   * consumer-side sovereignty gate AND the downgrade-only `dispatch`
   * sovereignty check. Absent → the gate fails closed for local-only tasks.
   */
  modelClass?: AgentModelClass;
}

/**
 * Construction options shared by both lifecycles. The lifecycle-specific
 * `runBrainTask` (per-task / B-1) vs `daemonHost` (daemon / B-2) split is
 * layered on as a discriminated union below ({@link BrainConsumerOpts}) so the
 * two are MUTUALLY EXCLUSIVE at the type level — a caller cannot construct an
 * inert runner alongside a daemon host (sage cortex#1035: one lifecycle path
 * should be impossible, not merely "daemonHost wins").
 */
export interface BrainConsumerBaseOpts {
  /** The agent this consumer serves. */
  agent: BrainConsumerAgent;
  /** Envelope source `{principal}.{agent}.{instance}` for emitted lifecycle envelopes. */
  source: SystemEventSource;
  /** The myelin runtime — used for `publish` + `subscribePull`. */
  runtime: MyelinRuntime;
  /**
   * Hot-swap drain deadline (ms) handed to {@link DaemonBrainHost.drain} on
   * `stop()`. Past it, open `ask_principal` gates are cancelled with a
   * re-trigger notice (§7.5). Ignored for the per-task lifecycle. Defaults to
   * 5_000.
   */
  drainDeadlineMs?: number;
  /**
   * Optional persona text delivered to the brain on each `task` event (per-task
   * brains receive persona on the task; §5 "Persona delivery"). Omitted → no
   * persona field on the wire.
   */
  persona?: string;
  /**
   * The principal gate answering `ask_principal` effects. Defaults to
   * {@link DenyAllPrincipalGate} (B-1 fail-closed). B-2 injects the surface gate.
   */
  principalGate?: PrincipalGate;
  /**
   * When `true`, the consumer-side sovereignty gate HARD-DENIES a task whose
   * envelope demands a model class the agent's class would violate. When
   * `false`/absent it runs in audit-parity (evaluate + log, but proceed) —
   * mirrors ReviewConsumer's `sovereigntyEnforce` default rationale (a
   * self-declared class is spoofable until bound to the signing identity).
   */
  sovereigntyEnforce?: boolean;
  /** Test seam — clock. Defaults to `() => new Date()`. */
  clock?: () => Date;
  /**
   * cortex#1720 S3 — OPT-IN dispatch-lifecycle → AgentState work_items recorder.
   *
   * Present ONLY for a `state:`-declaring (STATEFUL) agent — the boot wiring
   * constructs it behind `if (agent.state)` and threads it here. A stateless
   * agent omits it, so the consumer's `this.stateRecorder?.…` calls short-circuit
   * to undefined and stateless dispatch takes ZERO new code paths (the gate is at
   * construction, not a per-envelope string check).
   *
   * The recorder is FIRE-AND-FORGET + NON-FATAL: the consumer never awaits it on
   * the dispatch hot path and never fails a dispatch because a state write
   * failed. See {@link DispatchStateRecorder}.
   */
  stateRecorder?: DispatchStateRecorder;
}

/**
 * Per-task lifecycle (B-1): the consumer owns an injected per-task runner and
 * NO daemon host. `daemonHost` is statically forbidden here.
 */
export interface BrainConsumerPerTaskOpts extends BrainConsumerBaseOpts {
  /**
   * The configured per-task brain runner (from `makeExecBrainRunner` over the
   * manifest's `brain` block). Injected so the consumer never owns spawn
   * policy; tests pass a stub that resolves a deterministic result.
   */
  runBrainTask: RunBrainTask;
  /** Forbidden on the per-task path — use {@link BrainConsumerDaemonOpts}. */
  daemonHost?: never;
}

/**
 * Daemon lifecycle (B-2): the consumer multiplexes tasks over a long-lived
 * {@link DaemonBrainHost} (its `runTask` IS the runner) and `stop()` DRAINS the
 * host (hot-swap or shutdown). A degraded host (restart budget exhausted) is
 * surfaced through the host's own `onDegraded` callback the boot wiring
 * supplies. `runBrainTask` is statically forbidden here — there is no inert
 * per-task runner to construct alongside the host.
 */
export interface BrainConsumerDaemonOpts extends BrainConsumerBaseOpts {
  /** The daemon brain host (`lifecycle: daemon`). */
  daemonHost: DaemonBrainHost;
  /** Forbidden on the daemon path — the host's `runTask` is the runner. */
  runBrainTask?: never;
}

/**
 * Construction options. A discriminated union over the two lifecycles so
 * exactly ONE of `runBrainTask` (per-task / B-1) and `daemonHost` (daemon /
 * B-2) is constructible — never both, never neither. Every dependency is
 * injected — no module-scope singletons. Production wires the real `runtime`
 * plus the lifecycle's runner; tests inject doubles.
 */
export type BrainConsumerOpts =
  | BrainConsumerPerTaskOpts
  | BrainConsumerDaemonOpts;

/** One pull subscription for a capability: its subject, stream and durable. */
export interface BrainBinding {
  pattern: string;
  stream: string;
  durable: string;
  maxMessages?: number;
  expiresMs?: number;
  thresholdMessages?: number;
}

/**
 * Options for {@link BrainConsumer.start} when binding real JetStream pull
 * consumers. The caller's `resolve` returns every binding for one capability
 * (the boot path: `…brain.{capability}` for surface tasks and
 * `…tasks.{capability}` for bus tasks, cortex#3134), so the boot wiring owns
 * the subject grammar and durable naming. An empty list skips the capability.
 */
export interface BrainConsumerStartOpts {
  bootRetry?: JetstreamBootRetryOptions;
  resolve(capability: string): readonly BrainBinding[];
}

/** Boot/log info per the consumer's `start()` outcome. */
export interface BrainConsumerStartedInfo {
  agentId: string;
  capabilities: readonly string[];
  /** Capabilities whose every binding opened on the broker. */
  subscribedCapabilities: readonly string[];
  partialCapabilities: readonly string[];
  openedBindings: number;
}

// ---------------------------------------------------------------------------
// Class
// ---------------------------------------------------------------------------

/**
 * Per-agent, capability-addressed brain consumer (Bot Packs B-1).
 */
export class BrainConsumer {
  readonly agent: BrainConsumerAgent;

  private readonly source: SystemEventSource;
  private readonly runtime: MyelinRuntime;
  private readonly runBrainTask: RunBrainTask;
  /** B-2 — the daemon host (when `lifecycle: daemon`), else undefined. */
  private readonly daemonHost: DaemonBrainHost | undefined;
  private readonly drainDeadlineMs: number;
  private readonly persona: string | undefined;
  private readonly principalGate: PrincipalGate;
  private readonly sovereigntyEnforce: boolean;
  private readonly clock: () => Date;
  /**
   * cortex#1720 S3 — the dispatch-lifecycle state recorder, or undefined for a
   * stateless agent. Undefined ⇒ every `this.stateRecorder?.…` call is a no-op.
   */
  private readonly stateRecorder: DispatchStateRecorder | undefined;

  /** The manifest dispatch allow-list, as a Set for O(1) membership. */
  private readonly dispatchAllow: Set<string>;
  /** Promises for in-flight brain tasks so `stop()` can drain. */
  private readonly inFlight = new Set<Promise<void>>();
  /** Open pull subscriptions (one per bound capability). */
  private readonly subscribers: MyelinSubscriber[] = [];

  private started = false;
  private stopped = false;
  private stopPromise: Promise<void> | null = null;

  constructor(opts: BrainConsumerOpts) {
    this.agent = opts.agent;
    this.source = opts.source;
    this.runtime = opts.runtime;
    this.daemonHost = opts.daemonHost;
    this.drainDeadlineMs = opts.drainDeadlineMs ?? 5_000;
    // B-2: when a daemon host is provided, the runner IS the host's multiplexed
    // `runTask` (one long-lived process). Otherwise the injected per-task runner
    // (B-1). Binding here keeps `runOne` lifecycle-agnostic — it just calls
    // `this.runBrainTask(task, hooks)` either way.
    if (opts.daemonHost !== undefined) {
      const host = opts.daemonHost;
      this.runBrainTask = (task, hooks) => host.runTask(task, hooks);
    } else {
      this.runBrainTask = opts.runBrainTask;
    }
    this.persona = opts.persona;
    this.principalGate = opts.principalGate ?? new DenyAllPrincipalGate();
    this.sovereigntyEnforce = opts.sovereigntyEnforce ?? false;
    this.clock = opts.clock ?? (() => new Date());
    this.stateRecorder = opts.stateRecorder;
    this.dispatchAllow = new Set(opts.agent.dispatchCapabilities);
  }

  /**
   * Bind every resolved pull subscription for each declared capability, then
   * await all their handshakes together. Idempotent-guarded (throws if already
   * started). A capability counts as subscribed only when ALL its bindings
   * opened; one with no bindings, or with a binding `subscribePull` declined
   * (runtime dormant), is NOT counted, so the boot log can be honest.
   */
  async start(opts: BrainConsumerStartOpts): Promise<BrainConsumerStartedInfo> {
    if (this.started) {
      throw new Error(
        `brain-consumer: already started for agent="${this.agent.id}"`,
      );
    }
    this.started = true;
    const subscribedCapabilities: string[] = [];
    const partialCapabilities: string[] = [];
    const opened: MyelinSubscriber[] = [];

    for (const capability of this.agent.capabilities) {
      const bindings = opts.resolve(capability);
      const subs = bindings.map((resolved) => this.bind(capability, resolved, opts.bootRetry));
      for (const sub of subs) if (sub !== null) opened.push(sub);
      const openCount = subs.filter((sub) => sub !== null).length;
      if (openCount > 0 && openCount === subs.length) subscribedCapabilities.push(capability);
      else if (openCount > 0) partialCapabilities.push(capability);
    }
    await Promise.all(opened.map((sub) => sub.ready));

    return {
      agentId: this.agent.id,
      capabilities: this.agent.capabilities,
      subscribedCapabilities,
      partialCapabilities,
      openedBindings: opened.length,
    };
  }

  private bind(
    capability: string,
    resolved: BrainBinding,
    bootRetry: JetstreamBootRetryOptions | undefined,
  ): MyelinSubscriber | null {
    const { pattern, stream, durable, maxMessages, expiresMs, thresholdMessages } = resolved;
    // `subscribePull` is OPTIONAL on MyelinRuntime (the additivity constraint
    // ReviewConsumer also honours). An undefined property or a null return
    // means the runtime is disabled — skip, leave the capability unsubscribed.
    const sub = this.runtime.subscribePull
      ? this.runtime.subscribePull({
          pattern,
          stream,
          durable,
          ...(bootRetry !== undefined && { bootRetry }),
          ...(maxMessages !== undefined && { maxMessages }),
          ...(expiresMs !== undefined && { expiresMs }),
          ...(thresholdMessages !== undefined && { thresholdMessages }),
          // Capture THIS capability so the routed task carries the right id even
          // though one consumer serves several capabilities.
          onEnvelope: async (envelope, subject) =>
            this.processEnvelope(envelope, subject, null, capability),
        })
      : null;
    if (sub === null) return null;
    this.subscribers.push(sub);
    return sub;
  }

  /**
   * Drive one envelope through the brain. Public for tests (which call this
   * directly without a broker). Always returns an `AckDecision` so the
   * subscriber can drive ack/nak/term without exception handling.
   *
   * Pipeline:
   *   1. backpressure gate (over `maxConcurrent` → nak `not_now`);
   *   2. sovereignty gate (envelope demand vs. agent model class);
   *   3. emit `dispatch.task.started` + (cortex#1720 S3, stateful only)
   *      enqueue+claim the AgentState work_item — the ACCEPT point, AFTER the
   *      gates, so a backpressure-rejected dispatch is never recorded;
   *   4. run the brain (effects routed to host hooks);
   *   5. publish the terminal `dispatch.task.completed`/`failed` + map the ack
   *      + (S3, stateful only) resolve the work_item done/failed on a genuine
   *      terminal (a nak-redelivery leaves the row `in_flight` for the retry).
   */
  async processEnvelope(
    envelope: Envelope,
    subject: string,
    msg: JsMsg | null,
    capability: string,
  ): Promise<AckDecision> {
    // Avoid an unused-parameter lint on the JsMsg handle: B-1 has no redelivery
    // branch (unlike ReviewConsumer's §2.3 aborted-emit) — the per-task brain
    // re-runs cleanly on redelivery. Kept in the signature for parity + B-2.
    void msg;

    const correlationId = envelope.correlation_id ?? envelope.id;

    // 1. Backpressure (§5 "Backpressure is host-side"). Over the ceiling →
    //    publish a `not_now` failed envelope + nak with a retry hint. An
    //    OMITTED maxConcurrent defaults to a FINITE cap (sage cortex#1033
    //    round 3): every accepted task spawns a subprocess, so an unbounded
    //    default would let a task burst grow processes without limit.
    const concurrencyCap = this.agent.maxConcurrent ?? DEFAULT_BRAIN_MAX_CONCURRENT;
    if (this.inFlight.size >= concurrencyCap) {
      const retryAfterMs = 1000;
      await this.publishFailed(correlationId, {
        kind: "not_now",
        detail: `agent at maxConcurrent (${concurrencyCap}) — try again`,
        retry_after_ms: retryAfterMs,
      });
      return { kind: "nak", delayMs: retryAfterMs };
    }

    // 2. Sovereignty ceiling — BEFORE spawn (the manifest is the ceiling; this
    //    is where it bites). Audit-parity by default; hard-deny under enforce.
    const sov = evaluateSovereignty(
      toEnvelopeSovereignty(envelope),
      this.agent.modelClass,
    );
    if (sov.decision === "deny") {
      if (this.sovereigntyEnforce) {
        process.stderr.write(
          `cortex/brain-consumer: sovereignty DENIED (enforce) for ` +
            `agent="${this.agent.id}" capability=${capability} envelope=${envelope.id} — ${sov.reason}\n`,
        );
        await this.publishFailed(correlationId, {
          kind: "wont_do",
          detail: sov.reason,
        });
        return { kind: "term", reason: `wont_do: ${sov.reason}` };
      }
      // Audit-parity: observable, does not yet bite.
      process.stderr.write(
        `cortex/brain-consumer: sovereignty would DENY (audit-parity) for ` +
          `agent="${this.agent.id}" capability=${capability} envelope=${envelope.id} — ${sov.reason}\n`,
      );
    }

    // 2b. Shutdown guard BEFORE `started` (sage cortex#1033 round 2): a task
    // refused because the consumer is draining must never be recorded as
    // started — publish the not_now failure and nak for the next boot.
    if (this.stopped) {
      await this.publishFailed(correlationId, {
        kind: "not_now",
        detail: "brain consumer is shutting down",
        retry_after_ms: 0,
      });
      return { kind: "nak", delayMs: 0 };
    }

    // 3. Emit dispatch.task.started — paired with the terminal via correlation.
    //
    //    This is the ACCEPT point: the task cleared backpressure, sovereignty,
    //    and the shutdown guard, so we now durably owe a response. A `not_now`
    //    backpressure rejection returned ABOVE (before this line), so a
    //    backpressure-rejected dispatch is NEVER enqueued — there is no work item
    //    to record for a task we did not accept (cortex#1720 S3 design decision).
    const attempt = { attemptId: crypto.randomUUID(), startedAt: this.clock() };
    await this.safePublish(
      createDispatchTaskStartedEvent({
        source: this.source,
        taskId: crypto.randomUUID(),
        agentId: this.agent.id,
        correlationId,
        ...attempt,
      }),
      "dispatch.task.started",
    );

    // cortex#1720 S3 — record the accepted dispatch as an AgentState work_item
    // (enqueue → claim). OPT-IN: `stateRecorder` is undefined for a stateless
    // agent, so this is a no-op. NON-FATAL: wrapped so a state-write failure
    // (even a synchronous throw from a mis-behaving recorder) NEVER fails the
    // dispatch — the production recorder is itself total, this is belt-and-braces.
    this.recordState(() =>
      this.stateRecorder?.onDispatchAccepted({
        correlationId,
        capability,
        subject,
        acceptedAt: attempt.startedAt.toISOString(),
      }),
    );

    // 4+5. Run the brain, then publish the terminal envelope + map the ack.
    const taskPromise = this.runOne(
      envelope,
      capability,
      attempt,
      correlationId,
    );
    const drainSentinel = taskPromise.then(() => undefined);
    this.inFlight.add(drainSentinel);
    try {
      return await taskPromise;
    } finally {
      this.inFlight.delete(drainSentinel);
    }
  }

  /**
   * Stop accepting new envelopes + drain in-flight brain tasks. Idempotent;
   * concurrent callers share one Promise.
   */
  async stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopPromise = (async () => {
      this.stopped = true;
      // One subscriber per capability — stop them in one parallel wave
      // (sage cortex#1033 round 2): shutdown latency is the slowest broker
      // stop, not the sum.
      const stops = await Promise.allSettled(this.subscribers.map((sub) => sub.stop()));
      stops.forEach((res) => {
        if (res.status === "rejected") {
          process.stderr.write(
            `brain-consumer: subscriber stop failed for agent=${this.agent.id}: ` +
              `${res.reason instanceof Error ? res.reason.message : String(res.reason)}\n`,
          );
        }
      });
      if (this.inFlight.size > 0) {
        await Promise.allSettled(Array.from(this.inFlight));
      }
      // B-2 — drain the daemon host on the SAME stop path (hot-swap or shutdown).
      // `drain(deadline)` sends `shutdown`, waits for in-flight tasks + open
      // gates up to the deadline, cancels stragglers with the re-trigger notice
      // (§7.5), then SIGTERM/SIGKILL. The per-task lifecycle has no host to
      // drain — its in-flight runs already settled in the `inFlight` await above.
      if (this.daemonHost !== undefined) {
        try {
          await this.daemonHost.drain(this.drainDeadlineMs);
        } catch (err) {
          process.stderr.write(
            `brain-consumer: daemon host drain failed for agent=${this.agent.id}: ` +
              `${err instanceof Error ? err.message : String(err)}\n`,
          );
        }
      }
    })();
    return this.stopPromise;
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  /**
   * Build the `task` event, run the brain with the host hooks, then publish the
   * terminal lifecycle envelope and return the `AckDecision`.
   */
  private async runOne(
    envelope: Envelope,
    capability: string,
    attempt: { attemptId: string; startedAt: Date },
    correlationId: string,
  ): Promise<AckDecision> {
    if (this.stopped) {
      // Mid-shutdown: don't start new brain runs. Publish a failed envelope so
      // a waiter doesn't hang, and nak so the next boot picks it up.
      await this.publishFailed(correlationId, {
        kind: "not_now",
        detail: "brain consumer is shutting down",
        retry_after_ms: 0,
      }, attempt);
      return { kind: "nak", delayMs: 0 };
    }

    const source = deriveTaskSource(envelope);
    const task: TaskEvent = {
      v: 1,
      type: "task",
      task_id: correlationId,
      capability,
      payload: envelope.payload,
      source,
      ...(this.persona !== undefined && { persona: this.persona }),
      sovereignty: envelope.sovereignty,
    };

    let result: ResultEffect;
    try {
      const run = await this.runBrainTask(task, this.makeHooks(source, attempt.attemptId));
      result = run.result;
    } catch (err) {
      // The runner has a non-throwing contract (it synthesizes a failed result
      // on spawn failure / no-result / timeout), but a future regression could
      // throw. Map to a transient failure so a waiter gets a retry signal.
      const detail = err instanceof Error ? err.message : String(err);
      await this.publishFailed(correlationId, {
        kind: "not_now",
        detail: `brain runner threw unexpectedly: ${detail}`,
        retry_after_ms: 0,
      }, attempt);
      return { kind: "nak", delayMs: 0 };
    }

    // Terminal: publish completed/failed + map the JetStream control.
    //
    // cortex#1033 §HonestOracle blocker — the terminal envelope IS the task
    // result; downstream waiters join on `dispatch.task.completed`/`…failed` via
    // correlation_id. If that publish fails we must NOT ack: acking a dropped
    // terminal strands the waiter (the result vanishes while the broker believes
    // the task is done). ReviewConsumer's verdict path acks-after-swallow today
    // (its `safePublish` logs-and-returns); rather than copy that latent bug, the
    // brain path naks-with-redelivery so JetStream re-delivers and the per-task
    // brain re-runs cleanly (idempotent — `processEnvelope` re-runs the brain on
    // redelivery, see the §"NOT redelivery branch" note above). The review path
    // retains its pre-existing behaviour (out of scope for this PR — noted in the
    // disposition report).
    if (result.status === "complete") {
      const ok = await this.safePublish(
        createDispatchTaskCompletedEvent({
          source: this.source,
          taskId: crypto.randomUUID(),
          agentId: this.agent.id,
          correlationId,
          ...attempt,
          completedAt: this.clock(),
          ...(result.summary !== undefined && { resultSummary: result.summary }),
        }),
        "dispatch.task.completed",
      );
      if (!ok) {
        // Terminal publish lost — redeliver so the result is not silently
        // dropped. `delayMs: 0` lets JetStream re-deliver on its own cadence.
        // Deliberately DO NOT resolve the work_item here: the task is being
        // redelivered, not finished — the row stays `in_flight` and S2's
        // ReplayPending re-surfaces it if the daemon stops before the retry.
        return { kind: "nak", delayMs: 0 };
      }
      // cortex#1720 S3 — GENUINE terminal success: the completed envelope
      // published, so the work_item is done. Resolve (no-op for a stateless
      // agent; non-fatal on any failure).
      this.recordState(() => this.stateRecorder?.onDispatchResolved(correlationId, "done"));
      return { kind: "ack" };
    }

    // status === "failed" — carry the brain's typed reason verbatim.
    const reason = brainReasonToDispatchReason(result.reason);
    const failedOk = await this.publishFailed(correlationId, reason, attempt);
    if (!failedOk) {
      // Same rule as the completed path: a dropped `dispatch.task.failed` is a
      // lost terminal result — nak-with-redelivery rather than ack the failure
      // into the void. As above, leave the work_item `in_flight` for the retry.
      return { kind: "nak", delayMs: 0 };
    }
    // cortex#1720 S3 — resolve the work_item to `failed` ONLY on a GENUINELY
    // terminal failure. A `not_now` reason maps to a nak-with-redelivery (the
    // brain asked to be retried): the row must stay `in_flight` so the redelivery
    // re-runs and S2's ReplayPending re-surfaces it across a restart — resolving
    // it `failed` here would strand a task that is going to run again. Every
    // other reason (`wont_do` / `cant_do` / `policy_denied` / …) maps to `term`
    // (the task is done, unsuccessfully) → resolve `failed`.
    const ackDecision = failedReasonToAckDecision(reason);
    if (ackDecision.kind !== "nak") {
      this.recordState(() => this.stateRecorder?.onDispatchResolved(correlationId, "failed"));
    }
    return ackDecision;
  }

  /**
   * cortex#1720 S3 — run a state-recording call defensively. The dispatch hot
   * path must NEVER see a state-write failure: a thrown recorder call is caught
   * and logged, and the dispatch proceeds. The production
   * `SubprocessDispatchStateRecorder` is itself total (it logs + returns on any
   * bundle miss), so this is the belt-and-braces layer that also covers a
   * mis-behaving injected recorder. Synchronous by design — the recorder's
   * subprocesses are a few ms and off the awaited critical path (called after the
   * lifecycle envelope is already published), so blocking the caller is not worth
   * the added concurrency surface of an un-awaited promise here.
   */
  private recordState(fn: () => void): void {
    if (this.stateRecorder === undefined) return;
    try {
      fn();
    } catch (err) {
      process.stderr.write(
        `brain-consumer: dispatch state recording failed for agent=${this.agent.id} ` +
          `(non-fatal): ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }

  /**
   * Build the {@link BrainTaskHooks} the runner routes brain effects through.
   * Each hook performs the host action under policy; the runner owns
   * task_id correlation + scratch confinement BEFORE these are called.
   */
  private makeHooks(source: TaskSource, attemptId: string): BrainTaskHooks {
    const brainPostSource: BrainPostSource = {
      surface: source.surface,
      channel: source.channel,
      thread: source.thread,
      user: source.user,
      ...(source.adapter_instance !== undefined && {
        adapter_instance: source.adapter_instance,
      }),
    };
    return {
      // `post` — B-1 publishes a `dispatch.task.post` lifecycle envelope (no
      // live surface session; the adapter bridge is B-2). The runner has already
      // validated the attachment SHAPE + scratch confinement. NON-TERMINAL: a
      // lost post is a breadcrumb, not a stranded result, so the `safePublish`
      // success flag is intentionally ignored here.
      onPost: async (post: PostEffect): Promise<void> => {
        await this.safePublish(
          createDispatchTaskPostEvent({
            source: this.source,
            taskId: crypto.randomUUID(),
            agentId: this.agent.id,
            correlationId: post.task_id,
            attemptId,
            text: post.text,
            taskSource: brainPostSource,
            ...(post.attachment !== undefined && {
              attachment: post.attachment,
            }),
          }),
          "dispatch.task.post",
        );
      },

      // `post_log` (cortex#2256) — publish a `dispatch.task.post` envelope
      // routed at the agent's own LOG CHANNEL, not the task's origin. The
      // daemon host already enforced every policy gate (binding present,
      // length cap, rate limit) and passes the HOST-derived `logChannelId`
      // — the brain never named a channel (§5 property 1). Routing details:
      //   - channel: the log channel; thread: "" — a log note goes to the
      //     CHANNEL, never a thread (and deliberately NOT the task's
      //     retargetable `brainPostSource`, so a cortex#2248 thread
      //     retarget never drags log notes into the newcomer's thread);
      //   - adapter_instance/surface/user: from the ORIGINAL task source —
      //     the same adapter the agent is bound to, so the chat
      //     dispatch-sink delivers it (routing is data; the sink honors a
      //     channel different from the task origin).
      // Returns the publish success flag so the host can refuse `not_now`
      // on a dropped publish — unlike `onPost` (a lost task-thread post is
      // pure breadcrumb), the host wants to TELL the brain a log note was
      // lost, since there is no success ack to miss.
      onPostLog: async (
        post: PostLogEffect,
        logChannelId: string,
      ): Promise<{ ok: true } | { ok: false; detail: string }> => {
        const ok = await this.safePublish(
          createDispatchTaskPostEvent({
            source: this.source,
            taskId: crypto.randomUUID(),
            agentId: this.agent.id,
            correlationId: post.task_id,
            attemptId,
            text: post.text,
            taskSource: {
              surface: source.surface,
              channel: logChannelId,
              thread: "",
              user: source.user,
              ...(source.adapter_instance !== undefined && {
                adapter_instance: source.adapter_instance,
              }),
            },
          }),
          "dispatch.task.post(log)",
        );
        return ok
          ? { ok: true }
          : { ok: false, detail: "log-channel post publish failed" };
      },

      // `ask_principal` — resolve through the pluggable principal gate. B-1's
      // DenyAllPrincipalGate fails closed; a stub gate (tests / B-2) may pass.
      onAskPrincipal: async (
        ask: AskPrincipalEffect,
      ): Promise<{
        verdict: GateVerdictValue;
        principal: string;
        notes?: string;
      }> => {
        const verdict = await this.principalGate.resolve({
          agentId: this.agent.id,
          taskId: ask.task_id,
          gate: ask.gate,
          prompt: ask.prompt,
          source,
        });
        return verdict;
      },

      // `dispatch` — enforce the manifest allow-list + downgrade-only
      // sovereignty BEFORE publishing the fleet task (§8).
      onDispatch: async (
        dispatch: DispatchEffect,
      ): Promise<{ rejected: false } | { rejected: true; reason: BrainReason }> => {
        // Ceiling 1 — capability must be in the manifest dispatch allow-list.
        if (!this.dispatchAllow.has(dispatch.capability)) {
          return {
            rejected: true,
            reason: {
              kind: "wont_do",
              detail: `capability "${dispatch.capability}" is not in the brain's dispatch allow-list`,
            },
          };
        }
        // Ceiling 2 — sovereignty is downgrade-only: the brain may TIGHTEN the
        // agent's manifest model-class ceiling, never loosen it.
        const downgradeCheck = checkDowngradeOnly(
          dispatch.sovereignty?.model_class,
          this.agent.modelClass,
        );
        if (!downgradeCheck.ok) {
          return {
            rejected: true,
            reason: { kind: "wont_do", detail: downgradeCheck.detail },
          };
        }
        // Allowed — publish a fleet task envelope under the agent's identity.
        // SECURITY (cortex#1033 §Security blocker): an OMITTED dispatch
        // sovereignty must inherit the AGENT's manifest ceiling, never default
        // to the loosest class. `checkDowngradeOnly(undefined, …)` above passes
        // (inherit), but the downstream envelope would otherwise be stamped
        // `any`/frontier-ok by `buildDispatchTaskEnvelope`'s fallback — letting a
        // `local-only` brain publish a frontier-allowed task. Resolve the
        // effective class HERE (request ?? agent ceiling) so the published
        // envelope carries the tightened ceiling the downgrade-only check
        // promised. A class-less agent (undefined ceiling) still falls through to
        // `any` inside the builder — that is the documented loosest default.
        await this.safePublish(
          buildDispatchTaskEnvelope({
            source: this.source,
            capability: dispatch.capability,
            payload: dispatch.payload,
            modelClass: dispatch.sovereignty?.model_class ?? this.agent.modelClass,
          }),
          `dispatch:${dispatch.capability}`,
        );
        return { rejected: false };
      },

      // `log` — diagnostic; forwarded to stderr, not surfaced to the principal.
      onLog: (log): void => {
        process.stderr.write(
          `cortex/brain-consumer: [${log.level}] agent=${this.agent.id}: ${log.text}\n`,
        );
      },

      // `thread_created` follow-through (cortex#2248) — the HOST created (and
      // verified) a private thread for this task (`create_private_thread`,
      // cortex#2206); retarget the task's subsequent `post` routing into it.
      // `brainPostSource` is THIS task's own per-task copy (built above), so
      // the mutation is task-scoped: sibling tasks are untouched, and the
      // `ask_principal` gate keeps rendering to the ORIGINAL `source` on
      // purpose — the gate awaits the PRINCIPAL's identity-checked reply,
      // and a private thread (source user + agent) need not contain the
      // principal at all; moving the gate prompt there could strand it.
      // §5 property 1 preserved: the brain still never names a target — the
      // only routing values ever used are host-derived (the original task
      // source, or a thread the host itself created for this exact task).
      onThreadCreated: (threadId: string): void => {
        brainPostSource.thread = threadId;
      },
    };
  }

  /**
   * Publish a `dispatch.task.failed` envelope for a terminal failure. Returns
   * the underlying `safePublish` success flag so the terminal caller in
   * {@link runOne} can nak-with-redelivery on a dropped terminal (cortex#1033
   * §HonestOracle). The PRE-SPAWN refusal callers in `processEnvelope`
   * (backpressure / sovereignty-deny / shutdown) intentionally ignore the flag:
   * they already carry their own nak/term AckDecision and a lost
   * refusal-breadcrumb does not strand a result the way a dropped post-run
   * terminal does.
   */
  private async publishFailed(
    correlationId: string,
    reason: DispatchTaskFailedReason,
    attempt?: { attemptId: string; startedAt: Date },
  ): Promise<boolean> {
    const now = this.clock();
    return this.safePublish(
      createDispatchTaskFailedEvent({
        source: this.source,
        taskId: crypto.randomUUID(),
        agentId: this.agent.id,
        correlationId,
        startedAt: attempt?.startedAt ?? now,
        attemptId: attempt?.attemptId,
        failedAt: now,
        errorSummary: failedSummary(reason),
        reason,
      }),
      "dispatch.task.failed",
    );
  }

  /**
   * Single publish path — traps + logs publish errors (CLAUDE.md "no empty
   * catch blocks"). A failed publish is noisy but must not crash the consumer
   * or prevent `processEnvelope` from returning an `AckDecision`. Mirrors
   * ReviewConsumer's `safePublish` (local-only — B-1 has no federated routing).
   *
   * Returns `true` on a clean publish, `false` when the publish threw (and was
   * logged). NON-TERMINAL callers (`dispatch.task.started`, `dispatch.task.post`)
   * ignore the result — a lost lifecycle breadcrumb is noise, not a correctness
   * breach. The TERMINAL callers (`completed`/`failed`) inspect it: a lost
   * terminal envelope IS a correctness breach (a waiter never sees the result),
   * so they must NOT ack a dropped terminal — see {@link runOne}.
   */
  private async safePublish(envelope: Envelope, label: string): Promise<boolean> {
    try {
      await this.runtime.publish(envelope);
      return true;
    } catch (err) {
      process.stderr.write(
        `brain-consumer: publish failed for ${label} (agent=${this.agent.id}): ` +
          `${err instanceof Error ? err.message : String(err)}\n`,
      );
      return false;
    }
  }
}

// ---------------------------------------------------------------------------
// Helpers (exported for tests)
// ---------------------------------------------------------------------------

/**
 * Derive the brain's `task.source` triple from an inbound envelope. B-1 tasks
 * are bus-originated, so there is no native surface session: `surface` is
 * `"bus"` and the channel/thread/user are read from the envelope's
 * `payload.response_routing` / `payload.source` when present, else empty.
 *
 * The brain sees this only as metadata (§5 property 3); the B-2 surface bridge
 * is what turns a `dispatch.task.post` carrying it into a real thread reply.
 */
export function deriveTaskSource(envelope: Envelope): TaskSource {
  const p = envelope.payload as Record<string, unknown> | undefined;
  const routing =
    p && typeof p.response_routing === "object" && p.response_routing !== null
      ? (p.response_routing as Record<string, unknown>)
      : undefined;
  const str = (v: unknown): string => (typeof v === "string" ? v : "");
  // cortex#1038: a live-surface inbound task carries the adapter instance id
  // so a brain `post` can route back through the chat dispatch-sink's
  // `adapter_instance` filter. Absent for bus-originated tasks.
  const adapterInstance =
    routing && typeof routing.adapter_instance === "string"
      ? routing.adapter_instance
      : undefined;
  return {
    surface: routing && typeof routing.surface === "string" ? routing.surface : "bus",
    channel: routing ? str(routing.channel) : "",
    thread: routing ? str(routing.thread) : "",
    user: p ? str(p.user) : "",
    ...(adapterInstance !== undefined && { adapter_instance: adapterInstance }),
  };
}

/** Narrow an `Envelope.sovereignty` to the gate's `EnvelopeSovereignty` shape. */
function toEnvelopeSovereignty(envelope: Envelope): EnvelopeSovereignty {
  return {
    model_class: envelope.sovereignty.model_class,
    frontier_ok: envelope.sovereignty.frontier_ok,
  };
}

/**
 * Downgrade-only check for a `dispatch` effect's requested model class (§5
 * property 6). The agent's manifest class is the CEILING; the brain may request
 * an EQUAL or TIGHTER class, never a looser one.
 *
 * Strictness ordering (tighter → looser): `local-only` < `frontier` < `any`.
 * A request to move toward `any` from a tighter ceiling is a LOOSENING and is
 * refused. Requesting nothing (undefined) is always fine — it inherits the
 * ceiling. A class-less agent (undefined ceiling) is treated as the loosest
 * (`any`), so any explicit request is a valid tighten.
 */
export function checkDowngradeOnly(
  requested: string | undefined,
  ceiling: AgentModelClass | undefined,
): { ok: true } | { ok: false; detail: string } {
  if (requested === undefined) return { ok: true };
  const rank: Record<string, number> = {
    "local-only": 0,
    frontier: 1,
    any: 2,
  };
  const reqRank = rank[requested];
  if (reqRank === undefined) {
    return {
      ok: false,
      detail: `unknown requested model_class "${requested}"`,
    };
  }
  // A class-less agent has the loosest ceiling (any).
  const ceilRank = ceiling !== undefined ? rank[ceiling] ?? 2 : 2;
  if (reqRank > ceilRank) {
    return {
      ok: false,
      detail: `dispatch sovereignty may only tighten the manifest ceiling: requested "${requested}" is looser than the agent's "${ceiling ?? "any"}"`,
    };
  }
  return { ok: true };
}

/**
 * Build a brain task payload from an inbound SURFACE message (cortex#1021
 * B-3 inbound routing). Carries the message text under BOTH `text` and
 * `scenario` (the two keys brains have used for the message body; a brain
 * picks whichever it reads — the host does not assume which) + the surface
 * `response_routing` triple, which {@link deriveTaskSource} reads back so the
 * brain can `post` to the originating thread and `ask_principal` renders
 * there. Plain-string params
 * (no adapter DTO) keep the bus layer blind to platform message shapes — the
 * surface layer maps `InboundMessage → these fields` (mirrors the
 * `GateReplyOffer` boundary).
 */
export function buildBrainTaskPayload(opts: {
  text: string;
  user: string;
  surface: string;
  channel: string;
  thread: string;
  /**
   * cortex#1038 — the live-surface adapter instance id. Rides in
   * `response_routing` so it survives `deriveTaskSource` → the brain `post`,
   * letting the post reach the originating adapter via the chat dispatch-sink.
   */
  adapterInstance?: string;
  /**
   * Inbound file attachment REFERENCES ({ name, contentType, url }) — the URL,
   * not the bytes. A brain (e.g. Yarrow's A_INGEST_ATTACHMENT) fetches the URL
   * itself. Omitted from the payload when there are none.
   */
  attachments?: BrainAttachmentRef[];
}): Record<string, unknown> {
  return {
    text: opts.text,
    scenario: opts.text,
    user: opts.user,
    ...(opts.attachments !== undefined &&
      opts.attachments.length > 0 && { attachments: opts.attachments }),
    response_routing: {
      surface: opts.surface,
      channel: opts.channel,
      thread: opts.thread,
      ...(opts.adapterInstance !== undefined && {
        adapter_instance: opts.adapterInstance,
      }),
    },
  };
}

/**
 * The subject family for INBOUND surface tasks addressed TO a brain
 * (cortex#1021 B-3). Distinct from `tasks.` (which targets the review/dev
 * fleet consumers) so brain-inbound traffic lands on its OWN stream
 * (`BRAIN_TASKS`, owning `…brain.>`) with no subject overlap against
 * CODE_REVIEW (`tasks.code-review.>`) / DEV_IMPLEMENT (`tasks.dev.>`) /
 * REVIEW_LIFECYCLE. The brain consumer subscribes `…brain.{capability}`.
 */
export const BRAIN_TASK_SUBJECT_FAMILY = "brain" as const;

/** A fetchable attachment reference carried in a brain task payload. */
export interface BrainAttachmentRef {
  name: string;
  contentType?: string;
  url: string;
  /** Base64 file bytes, inlined by the surface adapter when the file can't be
   *  fetched by the brain (Mattermost needs auth). When present the brain uses
   *  it DIRECTLY — no URL fetch — so it is NOT subject to the host allowlist
   *  (there is no SSRF surface without a fetch). */
  content?: string;
}

/**
 * Per-surface allowlist of attachment hosts whose URLs may be forwarded to a
 * brain as fetchable references. The brain fetches the URL, so an unvalidated
 * ref is an SSRF vector — a compromised/odd inbound adapter could supply an
 * internal URL. Only the platform's own CDN hosts are forwarded.
 */
const ATTACHMENT_HOST_ALLOWLIST: Record<string, readonly string[]> = {
  discord: ["cdn.discordapp.com", "media.discordapp.net"],
};

/**
 * Filter inbound attachments to SAFE, fetchable references for a brain. Checks
 * the full ORIGIN: `https:` scheme + host on the surface's allowlist + the
 * default port (443) — a non-default port (e.g. `cdn.discordapp.com:22`) is
 * rejected. Fail-closed: an unknown surface (no allowlist entry) forwards NONE,
 * and a malformed / non-https / off-allowlist / non-default-port URL is dropped.
 *
 * INLINE-CONTENT path (Mattermost): an attachment whose bytes the adapter
 * already fetched (with the bot token) and base64-inlined is forwarded with its
 * `content` REGARDLESS of host allowlist — the brain consumes the bytes
 * directly, never fetches the URL, so there is no SSRF surface to guard. The
 * URL is still carried (audit/fallback) but is not what the brain reads.
 * Normalises `filename` → `name`.
 */
export function safeAttachmentRefs(
  platform: string,
  attachments: { filename: string; contentType?: string; url: string; content?: string }[],
): BrainAttachmentRef[] {
  const allowed = ATTACHMENT_HOST_ALLOWLIST[platform] ?? [];
  const refs: BrainAttachmentRef[] = [];
  for (const a of attachments) {
    // Inlined bytes → forward directly (no fetch, no SSRF, no allowlist check).
    if (typeof a.content === "string" && a.content.length > 0) {
      refs.push({
        name: a.filename,
        ...(a.contentType !== undefined && { contentType: a.contentType }),
        url: a.url,
        content: a.content,
      });
      continue;
    }
    let host: string;
    try {
      const u = new URL(a.url);
      if (u.protocol !== "https:") continue;
      // Constrain the full origin: default https port only (u.port is "" when
      // default). A nonstandard port on an allowlisted host is still SSRF.
      if (u.port !== "" && u.port !== "443") continue;
      host = u.hostname.toLowerCase();
    } catch {
      continue; // unparseable URL — drop (fail-closed)
    }
    if (!allowed.includes(host)) continue;
    refs.push({
      name: a.filename,
      ...(a.contentType !== undefined && { contentType: a.contentType }),
      url: a.url,
    });
  }
  return refs;
}

/**
 * Build a task envelope. `family` selects the subject family / stream:
 *   - `"tasks"` (default) — a fleet `dispatch` task targeting review/dev
 *     consumers (the brain's own `dispatch` effect).
 *   - `"brain"` — an inbound surface task addressed to a brain, landing on
 *     `…brain.{capability}` (the `BRAIN_TASKS` stream; B-3 inbound routing).
 * Carries the payload under the source identity; the optional `modelClass`
 * (a brain's downgrade request) stamps the envelope sovereignty.
 */
export function buildDispatchTaskEnvelope(opts: {
  source: SystemEventSource;
  capability: string;
  payload: Record<string, unknown>;
  modelClass?: string;
  family?: "tasks" | typeof BRAIN_TASK_SUBJECT_FAMILY;
}): Envelope {
  const now = new Date().toISOString();
  const modelClass = isModelClass(opts.modelClass) ? opts.modelClass : "any";
  return {
    id: crypto.randomUUID(),
    source: buildSource(opts.source),
    type: `${opts.family ?? "tasks"}.${opts.capability}`,
    timestamp: now,
    sovereignty: {
      classification: "local",
      data_residency: opts.source.dataResidency ?? "NZ",
      max_hop: 0,
      // A tightened class implies frontier is NOT permitted; only an explicit
      // `any`/`frontier` clears frontier.
      frontier_ok: modelClass !== "local-only",
      model_class: modelClass,
    },
    payload: opts.payload,
  };
}

function isModelClass(v: string | undefined): v is "local-only" | "frontier" | "any" {
  return v === "local-only" || v === "frontier" || v === "any";
}

/** Map a brain-emitted `result.failed.reason` onto a dispatch failed reason. */
export function brainReasonToDispatchReason(
  reason: BrainReason,
): DispatchTaskFailedReason {
  switch (reason.kind) {
    case "not_now":
      return {
        kind: "not_now",
        detail: reason.detail,
        ...(reason.retry_after_ms !== undefined && {
          retry_after_ms: reason.retry_after_ms,
        }),
      };
    case "cant_do":
      return { kind: "cant_do", detail: reason.detail };
    case "wont_do":
      return { kind: "wont_do", detail: reason.detail };
  }
}

/** A short error summary for the `dispatch.task.failed` envelope. */
function failedSummary(reason: DispatchTaskFailedReason): string {
  if (reason.kind === "policy_denied") {
    return `policy_denied: ${Object.keys(reason.deny).join(",") || "(no detail)"}`;
  }
  return `${reason.kind}: ${reason.detail}`;
}
