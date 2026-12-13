import type { ServerWebSocket } from "bun";
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { WallSelection, WallSignal, WallSnapshot } from "../../../desk-api";
import type { WallRegistry } from "../desk/wall-registry";
import { WallRead, type WallSources } from "../desk/wall-snapshot";

export function visibleDigest(snapshot: WallSnapshot) {
  const visible = JSON.stringify(snapshot, (key, value: unknown) =>
    key === "observedAt" || key === "expiresAt" || key === "ageMs" ? undefined : value);
  return createHash("sha256").update(visible).digest("hex");
}

export interface WallSubscription {
  read: WallRead;
  credential?: string;
  selection: WallSelection;
  portfolio: boolean;
  digest: string;
}

type Socket = ServerWebSocket<WallSubscription>;
const changed: WallSignal = "changed";

export function wallChanges(db: Database, registry: () => WallRegistry, sources: WallSources) {
  const subscriptions = new Map<Socket, () => void>();
  const events = new EventTarget();

  function open(ws: Socket) {
    const { data } = ws;
    if (!data.read.valid()) { data.read.stop(); ws.close(1008); return; }
    let pending = false;
    const needsRefresh = () => pending;
    let running = false;
    let next: WallRead | undefined;
    const reject = () => { close(ws); ws.close(1008); };
    data.read.signal.addEventListener("abort", reject);
    const refresh = async () => {
      if (running) { pending = true; return; }
      running = true;
      try {
        do {
          pending = false;
          next = new WallRead(registry(), data.credential);
          const snapshot = await next.snapshot(db, sources, data.selection, data.portfolio);
          if (!subscriptions.has(ws)) return;
          if (!snapshot || !next.valid() || !data.read.valid()) { reject(); return; }
          const digest = visibleDigest(snapshot);
          data.read.signal.removeEventListener("abort", reject);
          data.read.stop();
          data.read = next;
          next = undefined;
          data.read.signal.addEventListener("abort", reject);
          if (digest !== data.digest) {
            data.digest = digest;
            if (ws.send(changed) <= 0) { reject(); return; }
          }
        } while (needsRefresh());
      } catch (error) {
        process.stderr.write(error instanceof Error ? "Wall reconciliation failed\n" : "Wall reconciliation stopped\n");
        reject();
      } finally {
        running = false;
      }
    };
    const notify = () => { void refresh(); };
    const timer = setInterval(notify, 15_000);
    const unsubscribe = data.read.displayId ? registry().onLayoutChange(data.read.displayId, notify) : undefined;
    events.addEventListener("refresh", notify);
    if (data.portfolio) events.addEventListener("portfolio", notify);
    if (data.read.audience === "personal") events.addEventListener("live", notify);
    subscriptions.set(ws, () => {
      clearInterval(timer);
      events.removeEventListener("refresh", notify);
      events.removeEventListener("portfolio", notify);
      events.removeEventListener("live", notify);
      unsubscribe?.();
      data.read.signal.removeEventListener("abort", reject);
      data.read.stop();
      next?.stop();
    });
  }

  function close(ws: Socket) {
    const unsubscribe = subscriptions.get(ws);
    subscriptions.delete(ws);
    unsubscribe?.();
  }

  return {
    websocket: { open, close, message(ws: Socket) { close(ws); ws.close(1008); }, maxPayloadLength: 128 },
    refresh() { events.dispatchEvent(new Event("refresh")); },
    refreshPortfolio() { events.dispatchEvent(new Event("portfolio")); },
    refreshLive(principal: string) {
      if (principal === sources.principal) events.dispatchEvent(new Event("live"));
    },
    stop() { for (const ws of subscriptions.keys()) close(ws); },
  };
}
