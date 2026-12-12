/**
 * G-1100.A: NATS connection primitive.
 *
 * Thin wrapper around the `nats` package's connect/close lifecycle, with
 * structured logging on disconnect / reconnect / error events. Used by the
 * upcoming G-1100.C subscription primitive and the G-1100.D myelin
 * subscriber compose.
 *
 * Coupling rule (per docs/design-collaboration-surface.md §9):
 * Grove must stay installable without NATS configured. This module is
 * import-safe — instantiation is via the `NatsLink.connect()` factory and
 * only happens when cortex is started with a configured NATS URL
 * (G-1100.E wires that up).
 */

import { readFile } from "fs/promises";
import {
  connect as natsConnect,
  credsAuthenticator,
  DebugEvents,
  Events,
  headers as natsHeaders,
  type ConnectionOptions,
  type NatsConnection,
  type TlsOptions,
} from "nats";
import { enforceChmod600 } from "../../common/config/file-permissions";
import { expandTilde } from "../../common/config/loader";
import { initialConnectDelayHandler, ReconnectBackoff, type ReconnectBackoffOptions } from "./reconnect-backoff";

export interface NatsLinkOptions {
  /** NATS server URL (e.g. nats://localhost:4222). */
  url: string;
  /** Bearer token for the connect-time auth. Optional. */
  token?: string;
  /**
   * Path to a NATS user `.creds` file for operator-mode auth (cortex#86).
   * The loader expands a leading `~/` to `$HOME`, enforces chmod 600 on
   * POSIX (file MUST NOT be group- or world-readable — `.creds` carries
   * an NKey seed + signed JWT), reads the bytes, and passes them to
   * `credsAuthenticator(...)` as `ConnectionOptions.authenticator`.
   * When both `token` and `credsPath` are set, `credsPath` wins and a
   * warn log explains the precedence so principals notice a duplicated
   * config rather than silently picking one.
   */
  credsPath?: string;
  /** Connection name surfaced on the server's `varz` endpoint. */
  name?: string;
  /**
   * TC-4d (#627 Phase 4) — transport-mTLS options for this connection. When
   * present, it is passed straight through to nats.js's `connect({ tls })` so
   * the client presents its certificate and verifies the server's. When
   * `undefined` (the default), no `tls` block is sent and the connection is
   * plaintext NKey/JWT auth — byte-identical to pre-TC-4d.
   *
   * Built by `buildNatsTlsOptions` (`src/common/config/transport-mtls.ts`)
   * from the `security.transport.mtls` posture + cert/key/ca paths. This
   * wrapper is deliberately dumb: it does NOT read posture or load files — the
   * caller builds the (already chmod-600-gated, contents-loaded) options and
   * passes them in. It NEVER injects `rejectUnauthorized:false` or any
   * skip-verify hatch (CLAUDE.md hard line); the contents-or-undefined shape
   * is the whole contract.
   */
  tls?: TlsOptions;
  waitOnFirstConnect?: boolean;
  maxReconnectAttempts?: number;
  reconnectTimeWait?: number;
  reconnectJitter?: number;
  reconnectJitterTLS?: number;
  timeout?: number;
  initialConnectBackoff?: ReconnectBackoffOptions;
  /** Override the underlying nats `connect` function (test seam). */
  connectImpl?: (opts: ConnectionOptions) => Promise<NatsConnection>;
}

/**
 * Read a NATS user `.creds` file from disk and return its bytes for
 * `credsAuthenticator(...)`. `.creds` files carry the user's NKey seed
 * and a signed JWT — both sensitive enough to refuse loading from a
 * group- or world-readable file.
 *
 * Uses the canonical `expandTilde` from `common/config/loader.ts` (so
 * the no-`$HOME` failure surfaces consistently with cortex.yaml load)
 * and the shared `enforceChmod600` permission gate from
 * `common/config/file-permissions.ts` (same policy as the operator
 * account signing-key loader — Echo cortex#87 round-1 extraction).
 *
 * Throws with a principal-readable message when:
 *   - `expandTilde` rejects (no `$HOME` set).
 *   - The file is missing / unreadable (ENOENT / EACCES propagate).
 *   - The file mode is not exactly `0o600` on POSIX.
 */
async function loadCredsBytes(rawPath: string): Promise<Uint8Array> {
  const path = expandTilde(rawPath);
  // `enforceChmod600` is sync (statSync) — that's intentional in the
  // sibling loader to keep the stat-then-read TOCTOU window minimal.
  // The subsequent async `readFile` widens that window slightly, but
  // the daemon owns `~/.config/nats/` entirely so the practical risk
  // is near zero — an attacker who can swap files in the daemon's
  // home has already won.
  enforceChmod600(path);
  const buf = await readFile(path);
  return new Uint8Array(buf);
}

/**
 * A live NATS connection plus a structured-logging adapter. The underlying
 * `NatsConnection` is exposed via `raw` for higher-level primitives
 * (subscriptions, JetStream) but lifecycle is owned here.
 */
export class NatsLink {
  /** Underlying nats.js connection. Use `.subscribe(...)` etc. via this. */
  readonly raw: NatsConnection;
  /** Connection name (surfaced in logs). */
  readonly name: string;

  private readonly statusLoop: Promise<void>;
  private closed = false;
  private connected = true;
  private readonly connectionListeners = new Set<(connected: boolean) => void>();

  private constructor(raw: NatsConnection, name: string) {
    this.raw = raw;
    this.name = name;
    this.statusLoop = this.consumeStatusEvents();
  }

  watchConnection(listener: (connected: boolean) => void): () => void {
    listener(this.connected && !this.closed);
    this.connectionListeners.add(listener);
    return () => { this.connectionListeners.delete(listener); };
  }

  private setConnected(connected: boolean): void {
    if (this.connected === connected) return;
    this.connected = connected;
    for (const listener of this.connectionListeners) {
      try {
        listener(connected);
      } catch (error) {
        console.error("nats-connection: connection observer failed", error instanceof Error ? error.name : typeof error);
      }
    }
  }

  /**
   * Open a NATS connection. Returns a `NatsLink` ready to use.
   */
  static async connect(opts: NatsLinkOptions): Promise<NatsLink> {
    if (!opts.url) {
      throw new Error("nats-connection: url is required");
    }

    const connectImpl = opts.connectImpl ?? natsConnect;
    const name = opts.name ?? "cortex";
    let connected = false;
    const initialDelay = initialConnectDelayHandler(new ReconnectBackoff(opts.initialConnectBackoff));
    const reconnectTimeWait = opts.reconnectTimeWait ?? 2_000;
    const reconnectJitter = opts.reconnectJitter ?? 100;
    const reconnectJitterTLS = opts.reconnectJitterTLS ?? 1_000;

    // Build base connect options. We branch on auth mode separately so that
    // an operator-mode `.creds` connection never leaks a bearer token into
    // the wire — `credsAuthenticator` and `token` are mutually exclusive
    // server-side, and the warn log calls out the precedence explicitly.
    const connectOpts: ConnectionOptions = {
      servers: [opts.url],
      name,
      reconnect: true,
      waitOnFirstConnect: opts.waitOnFirstConnect ?? true,
      maxReconnectAttempts: opts.maxReconnectAttempts ?? -1,
      reconnectTimeWait,
      reconnectJitter,
      reconnectJitterTLS,
      timeout: opts.timeout ?? 20_000,
      reconnectDelayHandler: () => {
        if (!connected) return initialDelay();
        const jitter = opts.tls || opts.url.startsWith("tls://")
          ? reconnectJitterTLS
          : reconnectJitter;
        return reconnectTimeWait + Math.floor(Math.random() * jitter);
      },
      // TC-4d (#627 Phase 4) — transport mTLS. When the caller built a `tls`
      // block (posture `on`/`require` with a loaded client cert), pass it
      // through verbatim so the node transport negotiates mutual TLS. Omitted
      // entirely when undefined ⇒ plaintext, byte-identical to pre-TC-4d. We
      // never set `rejectUnauthorized` — nats.js defaults it to `true` (both
      // sides verify) and we never weaken that (CLAUDE.md hard line).
      ...(opts.tls !== undefined ? { tls: opts.tls } : {}),
    };

    if (opts.credsPath) {
      if (opts.token) {
        console.warn(
          `nats-connection: "${name}" — both 'token' and 'credsPath' set; ` +
            `'credsPath' takes precedence (operator-mode auth wins).`,
        );
      }
      const credsBytes = await loadCredsBytes(opts.credsPath);
      connectOpts.authenticator = credsAuthenticator(credsBytes);
    } else if (opts.token) {
      connectOpts.token = opts.token;
    }

    console.debug(`nats-connection: "${name}" connecting`);
    const raw = await connectImpl(connectOpts);
    connected = true;
    console.debug(`nats-connection: "${name}" connected`);

    return new NatsLink(raw, name);
  }

  /**
   * Publish a payload to a subject. Thin wrapper around the underlying
   * nats.js `connection.publish` so higher-level primitives don't need to
   * reach through `.raw`. Synchronous from the broker's perspective:
   * nats.js queues the publish on its outbound buffer and flushes
   * opportunistically — there is no per-publish ack on Core NATS. JetStream
   * publishes are a separate API (`jsm.publish`) and are not used here.
   *
   * `msgId` (RFC-0007 §6.3, grill D12) — when set, attaches a `Nats-Msg-Id`
   * header carrying the envelope id. cortex publishes on Core NATS to
   * subjects that JetStream streams capture; a stream deduplicates stored
   * messages by `Nats-Msg-Id` within its `duplicate_window` regardless of
   * which publish API produced them, so setting the header here is what
   * turns JetStream dedup on for every stream-backed subject. The id is the
   * envelope id — globally unique per envelope — so the header only ever
   * collapses a genuine duplicate publish of the SAME envelope (e.g. a
   * publish retry) and never conflates two distinct envelopes. Omitted (or
   * empty) ⇒ no header ⇒ byte-identical to the pre-#2016 publish, so
   * non-envelope / non-stream publishes are unaffected.
   *
   * Errors at publish time are exceedingly rare on Core NATS — typically
   * either "connection closed" (we're shutting down) or "subject too long".
   * The caller decides what to do with them; we don't catch here so the
   * `MyelinRuntime.publish` wrapper can apply its swallow-and-log policy
   * uniformly.
   */
  publish(subject: string, payload: string | Uint8Array, msgId?: string): void {
    if (msgId === undefined || msgId === "") {
      this.raw.publish(subject, payload);
      return;
    }
    const hdrs = natsHeaders();
    hdrs.set("Nats-Msg-Id", msgId);
    this.raw.publish(subject, payload, { headers: hdrs });
  }

  /**
   * Close the connection cleanly. Drains in-flight subscriptions before
   * disconnecting (per nats.js convention). Idempotent.
   *
   * Both the `drain()` AND the `statusLoop` join are bounded by their own
   * timeouts so an unreachable server can't hang process exit. The status
   * loop is the load-bearing one — `for await (... status())` doesn't
   * always end promptly under `reconnect: true` (pilot#129 root cause:
   * status iteration kept the loop pinned through reconnects, blocking
   * every downstream `await link.close()`). Bounding both keeps the
   * close() contract — "resolves within (drainTimeout + statusTimeout)
   * worst case, regardless of network state" — visible at the type level.
   */
  async close(
    drainTimeoutMs = 5_000,
    statusTimeoutMs = 2_000,
  ): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.setConnected(false);
    try {
      await Promise.race([
        this.raw.drain(),
        new Promise<void>((_, reject) => {
          setTimeout(() => {
            reject(new Error(`drain timed out after ${drainTimeoutMs}ms`));
          }, drainTimeoutMs);
        }),
      ]);
    } catch (err) {
      // Drain can fail if already closed by the server, or hit our timeout.
      // Log and proceed — caller wants close() to resolve.
      console.error(
        `nats-connection: "${this.name}" drain error:`,
        err instanceof Error ? err.message : String(err),
      );
    }
    // Wait for the status loop to drain so close() is deterministic.
    // Bounded by `statusTimeoutMs` so a hung `for await (... status())`
    // (cortex#317 — pilot#129 root cause: nats.js status iterator doesn't
    // end promptly under reconnect:true) can't pin downstream `await
    // link.close()` callers. On budget miss, emit a principal-actionable
    // stderr warning and let the loop drain in the background — process
    // exit cleans up the orphaned iterator regardless.
    let statusTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.statusLoop,
        new Promise<void>((resolve) => {
          statusTimer = setTimeout(() => {
            process.stderr.write(
              `WARNING: nats-connection: "${this.name}" status loop exceeded ${statusTimeoutMs}ms during close() — continuing in background; result not held up\n`,
            );
            resolve();
          }, statusTimeoutMs);
        }),
      ]);
    } catch {
      // Status loop logs its own errors; close() shouldn't fail because of them.
    } finally {
      if (statusTimer !== undefined) clearTimeout(statusTimer);
    }
  }

  /** Async iterator over status events — logs each one with the connection name. */
  private async consumeStatusEvents(): Promise<void> {
    try {
      for await (const status of this.raw.status()) {
        if (this.closed) return;
        switch (status.type) {
          case Events.Disconnect:
            this.setConnected(false);
            console.warn(
              `nats-connection: "${this.name}" disconnected from ${stringifyStatusData(status.data)}`,
            );
            break;
          case DebugEvents.Reconnecting:
            console.info(`nats-connection: "${this.name}" reconnecting`);
            break;
          case Events.Reconnect:
            this.setConnected(true);
            console.info(
              `nats-connection: "${this.name}" reconnected to ${stringifyStatusData(status.data)}`,
            );
            break;
          case Events.Error:
            console.error(
              `nats-connection: "${this.name}" error:`,
              status.data,
            );
            break;
          // LDM, Update, etc. are quieter — log at debug level for now.
          default:
            console.debug(
              `nats-connection: "${this.name}" status:`,
              status.type,
              status.data,
            );
        }
      }
    } catch (err) {
      // Status iterator can throw on close — only log if we weren't expecting it.
      if (!this.closed) {
        console.error(
          `nats-connection: "${this.name}" status loop error:`,
          err instanceof Error ? err.message : err,
        );
      }
    } finally {
      this.setConnected(false);
    }
  }
}

/** NATS status events carry a `data` payload that the client lib types
 *  loosely as `unknown` even though Disconnect/Reconnect are strings.
 *  Branch on shape so the lint rule doesn't fire on Object's default
 *  stringification. */
function stringifyStatusData(data: unknown): string {
  if (typeof data === "string") return data;
  if (typeof data === "number" || typeof data === "boolean") return String(data);
  // JSON.stringify per the JS spec returns `string | undefined`
  // (undefined for `undefined` / function inputs), but TS's lib.es5
  // signature claims `string`. Keep the fallback for the spec-correct
  // case; suppress the lint rule that trusts the lib.es5 lie.
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
  return JSON.stringify(data) ?? "(unknown)";
}
