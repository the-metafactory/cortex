import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import type { WallLayoutDocument, WallLayoutRequest, WallLayoutResponse } from "../../../desk-api";
import { canonicalLayout, initialLayout, layoutCommand, layoutPresets, savedCollection } from "./wall-layout";

interface Stored { revision: string; payload: string; requestId: string | null; fingerprint: string | null }
type Result = { status: 400 | 403 | 409 | 422 | 503 } | { status: 200; body: WallLayoutResponse; changed: boolean };

function decode(row: Stored) {
  try {
    const payload: unknown = JSON.parse(row.payload);
    if (!payload || typeof payload !== "object" || Array.isArray(payload) || Object.hasOwn(payload, "revision")) return null;
    return savedCollection.safeParse({ ...payload, revision: row.revision }).data ?? null;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

export class WallLayoutStore {
  private readonly events = new EventTarget();

  constructor(private db: Database) {
    db.run(`CREATE TABLE IF NOT EXISTS wall_layouts (
      displayId TEXT PRIMARY KEY, revision TEXT NOT NULL, payload TEXT NOT NULL, requestId TEXT, fingerprint TEXT
    )`);
    db.run(`CREATE TRIGGER IF NOT EXISTS wall_layout_retire AFTER DELETE ON wall_displays
      BEGIN DELETE FROM wall_layouts WHERE displayId=OLD.displayId; END`);
    db.run(`CREATE TRIGGER IF NOT EXISTS wall_layout_rebind AFTER UPDATE ON wall_displays
      WHEN OLD.current IS NOT NEW.current OR OLD.credential IS NOT NEW.credential OR OLD.ceiling IS NOT NEW.ceiling
      BEGIN UPDATE wall_layouts SET revision=lower(hex(randomblob(16))), requestId=NULL, fingerprint=NULL
        WHERE displayId=NEW.displayId; END`);
  }

  subscribe(displayId: string, invalidate: () => void) {
    const notify = () => { invalidate(); };
    this.events.addEventListener(displayId, notify);
    return () => { this.events.removeEventListener(displayId, notify); };
  }

  private row(displayId: string) {
    return this.db.query<Stored, [string]>("SELECT * FROM wall_layouts WHERE displayId=?").get(displayId);
  }

  private initial(displayId: string) {
    const row = this.db.query<{ ceiling: string }, [string]>("SELECT ceiling FROM wall_displays WHERE displayId=?").get(displayId);
    return initialLayout(row?.ceiling === "personal" ? "operational" : "strategic");
  }

  read(displayId: string) {
    const row = this.row(displayId);
    return row ? decode(row) : this.initial(displayId);
  }

  private put(displayId: string, { revision, ...payload }: WallLayoutDocument, requestId: string | null, fingerprint: string | null) {
    this.db.run(`INSERT INTO wall_layouts(displayId,revision,payload,requestId,fingerprint) VALUES(?,?,?,?,?)
      ON CONFLICT(displayId) DO UPDATE SET revision=excluded.revision,payload=excluded.payload,
      requestId=excluded.requestId,fingerprint=excluded.fingerprint`,
    [displayId, revision, JSON.stringify(payload), requestId, fingerprint]);
  }

  manage(input: unknown, authorized: (displayId: string) => boolean): Result {
    if (this.db.inTransaction) return { status: 503 };
    const parsed = layoutCommand.safeParse(input);
    if (!parsed.success) return { status: 400 };
    const command: WallLayoutRequest = parsed.data;
    const { displayId } = command;
    const operation = this.db.transaction((writing: boolean): Result | null => {
      if (!authorized(displayId)) return { status: 403 };
      const row = this.row(displayId);
      if (!row && !writing) return null;
      const current = row ? decode(row) : this.initial(displayId);
      if (!current) return { status: 422 };
      const reply = (document: WallLayoutDocument, changed = false): Result => ({
        status: 200, body: { document, presets: layoutPresets() }, changed,
      });
      if (command.op === "read") {
        if (!row) this.put(displayId, current, null, null);
        return reply(current);
      }
      const fingerprint = createHash("sha256").update(JSON.stringify(command.document)).digest("hex");
      if (row?.requestId === command.requestId) return row.fingerprint === fingerprint ? reply(current) : { status: 409 };
      if (!row || command.document.revision !== current.revision) return { status: 409 };
      const next = canonicalLayout(current, command.document);
      if (!next) return { status: 400 };
      if (!authorized(displayId)) return { status: 403 };
      this.put(displayId, next, command.requestId, fingerprint);
      return reply(next, true);
    });
    const existing = command.op === "read" ? operation.deferred(false) : null;
    const outcome = existing ?? operation.immediate(true);
    if (!outcome) return { status: 503 };
    if (outcome.status === 200 && outcome.changed) this.events.dispatchEvent(new Event(displayId));
    return outcome;
  }
}
