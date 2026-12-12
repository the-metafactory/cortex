import { randomBytes, createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import { z } from "zod";
import { audience, maxLeaseMs, wallId, wallProjectId } from "./wall-audience";
import type { WallPanelId } from "../../../desk-api";
import { effectivePanels } from "./wall-layout";
import { WallLayoutStore } from "./wall-layout-store";
import { DAY_MS } from "./time";

const target = { displayId: wallId };
const profile = z.strictObject({
  ...target, name: z.string().trim().min(1).max(96), audience, ceiling: audience,
});
type Profile = z.infer<typeof profile>;
const withinCeiling = ({ audience: level, ceiling }: Pick<Profile, "audience" | "ceiling">) =>
  audience.options.indexOf(level) <= audience.options.indexOf(ceiling);

export const wallConfig = z.strictObject({
  port: z.int().min(0).max(65535),
  workProjects: z.array(z.strictObject({
    kind: z.enum(["task", "meeting", "run"]), id: z.string().trim().min(1).max(512), project: wallProjectId,
  })).max(4096).optional(),
  displays: z.array(profile.refine(withinCeiling)).default([]),
}).refine(({ displays }) => new Set(displays.map(row => row.displayId)).size === displays.length);

export const wallCommand = z.discriminatedUnion("op", [
  profile.extend({ op: z.literal("register") }).refine(withinCeiling),
  z.strictObject({ op: z.literal("rotate"), ...target }),
  z.strictObject({ op: z.literal("revoke"), ...target }),
  z.strictObject({ op: z.literal("setAudience"), ...target, audience }),
]);

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const credentialPrefix = "wall1_";
const credentialBytes = 32;
const encodedLength = Math.ceil(credentialBytes * 8 / 6);
export const credentialPattern = `${credentialPrefix}[\\w-]{${encodedLength}}`;
const issueCredential = () => credentialPrefix + randomBytes(credentialBytes).toString("base64url");
const challengeLifetime = 120_000;
const lifetime = 30 * DAY_MS;
type Binding = Profile & { current: Profile["audience"]; issued: number; expires: number };

export class WallRegistry {
  private readonly bindings = new EventTarget();

  onBindingChange(displayId: string, stop: () => void) {
    this.bindings.addEventListener(displayId, stop);
    return () => { this.bindings.removeEventListener(displayId, stop); };
  }

  private readonly layouts: WallLayoutStore;
  private readonly principalHash: string;

  constructor(private db: Database, configured: Profile[], private now = Date.now, principal = "") {
    this.principalHash = digest(principal.trim().toLowerCase());
    db.run(`CREATE TABLE IF NOT EXISTS wall_displays (
      displayId TEXT PRIMARY KEY, name TEXT NOT NULL, audience TEXT NOT NULL, ceiling TEXT NOT NULL,
      configured INTEGER NOT NULL, current TEXT NOT NULL, challenge TEXT UNIQUE, deadline INTEGER,
      credential TEXT UNIQUE, issued INTEGER, expires INTEGER
    )`);
    this.layouts = new WallLayoutStore(db);
    db.transaction(() => {
      this.activatePrincipal();
      const existing = db.query<Profile, []>("SELECT displayId, name, audience, ceiling FROM wall_displays WHERE configured=1").all();
      const pending = new Map(configured.map(row => [row.displayId, row]));
      for (const row of existing) {
        const next = pending.get(row.displayId);
        if (!next) {
          db.run("DELETE FROM wall_displays WHERE displayId=?", [row.displayId]);
          continue;
        }
        pending.delete(row.displayId);
        if (next.ceiling === row.ceiling && next.audience === row.audience && next.name === row.name) continue;
        db.run(`UPDATE wall_displays SET name=?, audience=?, ceiling=?, current=?, credential=NULL,
          issued=NULL, expires=NULL, challenge=NULL, deadline=NULL WHERE displayId=?`,
        [next.name, next.audience, next.ceiling, next.audience, row.displayId]);
      }
      for (const row of pending.values()) {
        if (!this.insert(row, true)) throw new Error("Wall display already registered interactively");
      }
    }).immediate();
  }

  private activePrincipalHash() {
    return this.db.query<{ principal_hash: string }, []>("SELECT principal_hash FROM wall_principal WHERE singleton=1").get()?.principal_hash;
  }

  private activatePrincipal() {
    const db = this.db;
    db.run("CREATE TABLE IF NOT EXISTS wall_principal (singleton INTEGER PRIMARY KEY CHECK(singleton=1), principal_hash TEXT NOT NULL)");
    const prior = this.activePrincipalHash();
    if (prior === this.principalHash) return;
    db.run(`CREATE TABLE IF NOT EXISTS wall_archives (
      principal_hash TEXT NOT NULL, displayId TEXT NOT NULL, name TEXT NOT NULL, audience TEXT NOT NULL, ceiling TEXT NOT NULL,
      configured INTEGER NOT NULL, payload TEXT, PRIMARY KEY(principal_hash, displayId)
    )`);
    db.run(`INSERT INTO wall_archives(principal_hash,displayId,name,audience,ceiling,configured,payload)
      SELECT ?,d.displayId,d.name,d.audience,d.ceiling,d.configured,l.payload
      FROM wall_displays d LEFT JOIN wall_layouts l ON d.displayId=l.displayId`, [prior ?? "unbound"]);
    db.run("DELETE FROM wall_displays");
    db.run(`INSERT INTO wall_displays(displayId,name,audience,ceiling,configured,current)
      SELECT displayId,name,audience,ceiling,configured,audience FROM wall_archives WHERE principal_hash=?`, [this.principalHash]);
    db.run(`INSERT INTO wall_layouts(displayId,revision,payload)
      SELECT displayId,lower(hex(randomblob(16))),payload FROM wall_archives WHERE principal_hash=? AND payload IS NOT NULL`, [this.principalHash]);
    db.run("DELETE FROM wall_archives WHERE principal_hash=?", [this.principalHash]);
    db.run("INSERT OR REPLACE INTO wall_principal VALUES(1,?)", [this.principalHash]);
  }

  private insert(row: Profile, configured: boolean) {
    const { displayId, name, audience, ceiling } = row;
    return this.db.run(`INSERT INTO wall_displays(displayId,name,audience,ceiling,current,configured)
      VALUES(?,?,?,?,?,?) ON CONFLICT(displayId) DO NOTHING`,
    [displayId, name, audience, ceiling, audience, Number(configured)]).changes === 1;
  }

  list() {
    return this.db.query(`SELECT displayId,name,audience,ceiling,current,configured,expires,
      CASE WHEN expires > ? THEN 'active' WHEN deadline > ? THEN 'pending' ELSE 'inactive' END AS status
      FROM wall_displays WHERE EXISTS (SELECT 1 FROM wall_principal WHERE principal_hash=?) ORDER BY displayId`).all(this.now(), this.now(), this.principalHash);
  }

  manage(command: z.infer<typeof wallCommand>) {
    const result = this.db.transaction(() => {
      if (this.activePrincipalHash() !== this.principalHash) return null;
      const { displayId, op } = command;
      const now = this.now();
      if (op === "register" && !this.insert(command, false)) return null;
      if (op === "setAudience") {
        const row = this.db.query<Pick<Profile, "ceiling">, [string]>("SELECT ceiling FROM wall_displays WHERE displayId=?").get(displayId);
        if (!row || !withinCeiling({ ...row, audience: command.audience })) return null;
        return this.db.run("UPDATE wall_displays SET current=? WHERE displayId=? AND issued<=? AND expires>?",
          [command.audience, displayId, now, now]).changes ? { ok: true } : null;
      }
      const challenge = op === "revoke" ? null : randomBytes(16).toString("base64url");
      const deadline = now + challengeLifetime;
      const result = this.db.run(`UPDATE wall_displays SET current=audience, credential=NULL, issued=NULL,
        expires=NULL, challenge=?, deadline=? WHERE displayId=?`,
      [challenge && digest(challenge), challenge && deadline, displayId]);
      if (!result.changes) return null;
      return challenge ? { challenge, deadline } : { ok: true };
    }).immediate();
    if (result) this.bindings.dispatchEvent(new Event(command.displayId));
    return result;
  }

  pair(challenge: string) {
    const credential = issueCredential();
    const now = this.now();
    const result = this.db.run(`UPDATE wall_displays SET challenge=NULL, deadline=NULL, credential=?, issued=?, expires=?
      WHERE challenge=? AND deadline>? AND deadline<=? AND EXISTS (SELECT 1 FROM wall_principal WHERE principal_hash=?)`,
    [digest(credential), now, now + lifetime, digest(challenge), now, now + challengeLifetime, this.principalHash]);
    return result.changes ? { credential, maxAge: lifetime / 1000 } : null;
  }

  manageLayouts(input: unknown) {
    return this.layouts.manage(input, displayId => {
      if (this.activePrincipalHash() !== this.principalHash) return false;
      const row = this.db.query<Binding, [string]>("SELECT * FROM wall_displays WHERE displayId=? AND credential IS NOT NULL").get(displayId);
      return this.active(row) !== null;
    });
  }

  layoutPanels(credential: string, allowed: (level: Profile["audience"]) => ReadonlySet<WallPanelId>) {
    return this.db.transaction(() => {
      const authority = this.resolve(credential);
      if (!authority) return null;
      const document = this.layouts.read(authority.displayId);
      return document ? effectivePanels(document, allowed(authority.audience)) : null;
    })();
  }

  onLayoutChange(displayId: string, invalidate: () => void) {
    return this.layouts.subscribe(displayId, invalidate);
  }

  resolve(credential: string) {
    return this.active(this.db.query<Binding, [string, string]>(`SELECT * FROM wall_displays WHERE credential=?
      AND EXISTS (SELECT 1 FROM wall_principal WHERE principal_hash=?)`).get(digest(credential), this.principalHash));
  }

  private active(row: Binding | null) {
    const now = this.now();
    if (!row || row.issued > now || row.expires <= now || row.expires !== row.issued + lifetime) return null;
    const parsed = profile.safeParse({ displayId: row.displayId, name: row.name, audience: row.current, ceiling: row.ceiling });
    if (!parsed.success || !withinCeiling(parsed.data)) return null;
    const binding = { displayId: row.displayId, audience: row.current, revoked: false as const };
    const lease = { ...binding, issuedAt: now, expiresAt: Math.min(row.expires, now + maxLeaseMs) };
    return { kind: "registered" as const, ...binding, ceiling: row.ceiling, lease };
  }
}
