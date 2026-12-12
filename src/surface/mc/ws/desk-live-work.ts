import type { ServerWebSocket } from "bun";
import { LIVE_WORK_VERSION } from "../../../desk-api/wire/live-work";
import type { WsData } from "./types";

export const DESK_LIVE_WORK_SOCKET_PATH = "/ws/desk/live-work";

const CHANGE_FRAME = JSON.stringify({ type: "desk.live-work.changed", version: LIVE_WORK_VERSION });
const COALESCE_MS = 25;
const REFRESH_MS = 2_000;

type Client = ServerWebSocket<WsData>;
export type RefreshLiveWork = (principal: string, signal: AbortSignal) => Promise<void> | void;

interface Subscribers {
  clients: Set<Client>;
  abort: AbortController;
  pending?: ReturnType<typeof setTimeout>;
  refresh?: ReturnType<typeof setTimeout>;
}

export class DeskLiveWorkSubscribers {
  private readonly groups = new Map<string, Subscribers>();

  constructor(private readonly refreshLiveWork?: RefreshLiveWork) {}

  get size(): number {
    let size = 0;
    for (const group of this.groups.values()) size += group.clients.size;
    return size;
  }

  add(principal: string, ws: Client): void {
    const existing = this.groups.get(principal);
    if (existing) {
      existing.clients.add(ws);
      return;
    }
    const group: Subscribers = { clients: new Set([ws]), abort: new AbortController() };
    this.groups.set(principal, group);
    if (this.refreshLiveWork) void this.refresh(principal, group, this.refreshLiveWork);
  }

  remove(principal: string, ws: Client): void {
    const group = this.groups.get(principal);
    if (!group) return;
    group.clients.delete(ws);
    if (group.clients.size === 0) this.release(principal, group);
  }

  notify(principal: string): void {
    const group = this.groups.get(principal);
    if (!group || group.pending) return;
    group.pending = setTimeout(() => {
      delete group.pending;
      for (const ws of group.clients) {
        try {
          if (ws.send(CHANGE_FRAME) > 0) continue;
        } catch (error) {
          process.stderr.write(`[desk-live-work] ${error instanceof Error ? "signal delivery failed" : "signal delivery rejected without an Error"}\n`);
        }
        this.remove(principal, ws);
        ws.close(1013);
      }
    }, COALESCE_MS);
  }

  stop(): void {
    for (const [principal, group] of this.groups) {
      this.release(principal, group);
      for (const ws of group.clients) ws.close(1001);
    }
  }

  private release(principal: string, group: Subscribers): void {
    this.groups.delete(principal);
    clearTimeout(group.pending);
    clearTimeout(group.refresh);
    group.abort.abort();
  }

  private async refresh(principal: string, group: Subscribers, read: RefreshLiveWork): Promise<void> {
    const { signal } = group.abort;
    if (signal.aborted) return;
    try {
      await read(principal, signal);
    } catch (error) {
      if (this.groups.get(principal) === group) process.stderr.write(`[desk-live-work] ${error instanceof Error ? "subscription refresh failed" : "subscription refresh rejected without an Error"}\n`);
    }
    if (this.groups.get(principal) === group) {
      group.refresh = setTimeout(() => { void this.refresh(principal, group, read); }, REFRESH_MS);
    }
  }
}
