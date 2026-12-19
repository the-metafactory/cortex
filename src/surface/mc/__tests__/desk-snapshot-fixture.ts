import type { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { DEFAULT_CONFIG } from "../config";
import type { DeskOptions } from "../desk/compose";
import type { DeskView } from "../desk/types";
import { startServer } from "../server";

export function serveSnapshot(db: Database, desk: DeskOptions, deskNow: () => number) {
  const server = startServer({ ...DEFAULT_CONFIG, hostname: "127.0.0.1", port: 0 }, db, { desk, deskNow });
  const read = async (): Promise<DeskView> => {
    const response = await fetch(`http://127.0.0.1:${server.port}/api/desk`);
    expect(response.status).toBe(200);
    return response.json();
  };
  return { server, read };
}
