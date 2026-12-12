import type { Database } from "bun:sqlite";
import { createHmac, randomBytes } from "node:crypto";
import type { LiveWorkSource } from "../../../desk-api/wire/live-work";

export function createLiveWorkIdentity(db: Database, principal: string) {
  db.run(`
    CREATE TABLE IF NOT EXISTS live_work_identity (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      secret BLOB NOT NULL CHECK (length(secret) = 32)
    )
  `);
  const selectSecret = db.query<{ secret: Uint8Array }, []>("SELECT secret FROM live_work_identity WHERE id = 1");
  let key = selectSecret.get()?.secret;
  if (!key) {
    db.run("INSERT OR IGNORE INTO live_work_identity (id, secret) VALUES (1, ?)", [randomBytes(32)]);
    key = selectSecret.get()?.secret;
  }
  if (!(key instanceof Uint8Array) || key.byteLength !== 32) throw new Error("Live work identity key is unavailable");
  const secret = key;
  const identity = principal.trim().toLowerCase();
  return (source: LiveWorkSource, kind: "run" | "session" | "project", upstreamId: string): string => {
    return createHmac("sha256", secret).update(JSON.stringify([identity, source, kind, upstreamId])).digest("hex");
  };
}
