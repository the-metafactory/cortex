import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { WALL_PANEL_IDS } from "../../../../desk-api/wire/wall-layout";
import type { WallLayoutDocument, WallPanelId } from "../../../../desk-api";
import { initialLayout, layoutCommand, layoutPresets } from "../wall-layout";
import { WallLayoutStore } from "../wall-layout-store";
import { WallRegistry } from "../wall-registry";

const displayId = "screen";
const read = { op: "read", displayId };
const save = (document: WallLayoutDocument) => ({ ...read, op: "save", requestId: crypto.randomUUID(), document });
const all = () => new Set(WALL_PANEL_IDS);

function open(db: Database) {
  const registry = new WallRegistry(db, []);
  const activate = (id: string) => {
    const registration = registry.manage({ op: "register", displayId: id, name: "Screen", audience: "office", ceiling: "personal" });
    const pair = registration?.challenge && registry.pair(registration.challenge);
    if (!pair) throw new Error("Expected pairing");
    return pair.credential;
  };
  const credential = activate(displayId);
  const other = activate("other");
  const document = (id = displayId) => {
    const result = registry.manageLayouts({ ...read, displayId: id });
    if (result.status !== 200) throw new Error("Expected document");
    return result.body.document;
  };
  return { registry, credential, other, document };
}

test("v1 rejects unknown fields, unsupported names, ids, duplicate layouts and unsafe geometry", () => {
  const document = initialLayout();
  const row = document.layouts[0]!;
  const first = row.panels[0]!;
  const valid = (patch: object) => layoutCommand.safeParse(save({ ...document, ...patch })).success;
  for (const patch of [
    { version: 2 }, { title: "content" }, { active: "new:1" }, { layouts: [] }, { layouts: [row, row] },
    { layouts: [row, { ...row, id: "new:1", name: "OPERATIONAL" }] },
  ]) expect(valid(patch)).toBe(false);
  for (const patch of [
    { name: "\u0344".repeat(21) }, { name: " padded" }, { name: "A\nB" }, { name: "x".repeat(41) }, { name: "" },
    { preset: "other" }, { filter: "hidden" }, { panels: [] }, { panels: row.panels.toReversed() },
    { panels: [first, { ...first, x: 4 }] }, { panels: [first, { ...first, id: "now", x: 3 }] },
  ]) expect(valid({ layouts: [{ ...row, ...patch }] })).toBe(false);
  for (const patch of [
    { id: "placement" }, { x: -1 }, { y: 4 }, { x: 9 }, { x: 0.5 }, { w: 2 }, { h: 1 },
    { recordId: "private" }, { pin: "private" }, { evidence: [] }, { credential: "private" },
  ]) expect(valid({ layouts: [{ ...row, panels: [{ ...first, ...patch }] }] })).toBe(false);
  for (const [preset, panels] of Object.entries(layoutPresets())) {
    expect(valid({ layouts: [{ ...row, preset, panels }] })).toBe(true);
  }
});

test("a save is atomic across competing writers and notifications carry no metadata", () => {
  using db = new Database(":memory:");
  const { registry, credential, other, document } = open(db);
  const current = document();
  const otherDocument = document("other");
  const calls: unknown[][] = [];
  const off = registry.onLayoutChange(displayId, (...args: unknown[]) => calls.push(args));
  registry.onLayoutChange("other", () => calls.push(["other"]));
  const original = current.layouts[0]!;
  const customized = { ...original, name: "Morning", panels: layoutPresets().overview };
  const update = save({ ...current, layouts: [customized] });
  expect(registry.manageLayouts({ ...update, displayId: "other" }).status).toBe(409);
  const winner = registry.manageLayouts(update);
  expect(winner.status).toBe(200);
  expect(registry.manageLayouts(update)).toMatchObject({ status: 200, changed: false });
  expect(registry.manageLayouts({ ...update, document: current }).status).toBe(409);
  expect(registry.manageLayouts(save(current)).status).toBe(409);
  expect(calls).toEqual([[]]);
  expect(document("other")).toEqual(otherDocument);
  expect(registry.layoutPanels(other, all)).toEqual(original.panels);
  expect(registry.layoutPanels(credential, all)).toEqual(customized.panels);
  off();
  expect(registry.manageLayouts(save(document())).status).toBe(200);
  expect(calls).toEqual([[]]);
});

test("presentation repacks every restricted selection and revalidates authority on each read", () => {
  using db = new Database(":memory:");
  const { registry, credential, document } = open(db);
  const allowed = new Set<WallPanelId>(["now", "needs-you", "live-work", "coming-up"]);
  const limited = (audience: string) => audience === "office" ? allowed : new Set<WallPanelId>();
  const current = document();
  expect(registry.layoutPanels(credential, limited)?.at(-1)).toEqual({ id: "live-work", x: 0, y: 3, w: 12, h: 3 });
  allowed.delete("now");
  expect(registry.layoutPanels(credential, limited)).toEqual([
    { id: "needs-you", x: 0, y: 0, w: 4, h: 6 },
    { id: "coming-up", x: 4, y: 0, w: 4, h: 6 },
    { id: "live-work", x: 8, y: 0, w: 4, h: 6 },
  ]);
  registry.manage({ op: "setAudience", displayId, audience: "public" });
  expect(registry.layoutPanels(credential, limited)).toEqual([]);
  registry.manage({ op: "setAudience", displayId, audience: "office" });
  expect(registry.manageLayouts(save(current)).status).toBe(409);
  registry.manage({ op: "revoke", displayId });
  expect(registry.layoutPanels(credential, all)).toBeNull();
  expect(registry.manageLayouts(save(current)).status).toBe(403);
});

test("interrupted transactions roll back, send no invalidation and preserve rejected settings for recovery", () => {
  using db = new Database(":memory:");
  const { registry, credential, document } = open(db);
  const current = document();
  let signals = 0;
  registry.onLayoutChange(displayId, () => { signals++; });
  expect(db.transaction(() => registry.manageLayouts(save(current)))().status).toBe(503);
  db.run("CREATE TRIGGER interrupted AFTER UPDATE ON wall_layouts BEGIN SELECT RAISE(ABORT,'interrupted'); END");
  expect(() => registry.manageLayouts(save(current))).toThrow("interrupted");
  expect(signals).toBe(0);
  db.run("DROP TRIGGER interrupted");
  expect(document()).toEqual(current);
  for (const value of ["{", '{"version":2}', '{"version":1,"layouts":[]}']) {
    db.run("UPDATE wall_layouts SET payload=? WHERE displayId=?", [value, displayId]);
    expect(registry.manageLayouts(read).status).toBe(422);
    expect(registry.manageLayouts(save(current)).status).toBe(422);
    expect(registry.layoutPanels(credential, all)).toBeNull();
    expect(db.query("SELECT payload FROM wall_layouts WHERE displayId=?").get(displayId)).toEqual({ payload: value });
  }
});

test("profile changes require pairing again and preserve customized settings under a fresh revision", () => {
  using db = new Database(":memory:");
  const configured = (name: string) => new WallRegistry(db, [{ displayId, name, audience: "public", ceiling: "office" }]);
  const pair = (registry: WallRegistry) => {
    const result = registry.manage({ op: "rotate", displayId });
    return registry.pair(result!.challenge!)!.credential;
  };
  const before = configured("First");
  const old = pair(before);
  const original = before.manageLayouts(read);
  if (original.status !== 200) throw new Error("Missing original");
  const document = original.body.document;
  document.layouts[0]!.name = "Morning";
  const saved = before.manageLayouts(save(document));
  if (saved.status !== 200) throw new Error("Missing save");
  const after = configured("Second");
  expect(after.layoutPanels(old, all)).toBeNull();
  expect(after.manageLayouts(read).status).toBe(403);
  pair(after);
  expect(after.manageLayouts(read)).toMatchObject({ body: { document: { layouts: document.layouts } } });
  expect(after.manageLayouts(save(saved.body.document)).status).toBe(409);
  new WallRegistry(db, []);
  expect(db.query("SELECT * FROM wall_layouts").all()).toEqual([]);
});

test("an interrupted writer cannot expose partial settings or break the committed replay after reopening", () => {
  const directory = mkdtempSync(join(tmpdir(), "wall-layout-"));
  try {
    const path = join(directory, "wall.db");
    const db = new Database(path);
    const { registry, document } = open(db);
    const candidate = document();
    candidate.layouts[0]!.name = "Last committed";
    const request = save(candidate);
    const accepted = registry.manageLayouts(request);
    if (accepted.status !== 200) throw new Error("Missing commit");
    db.close();
    const interrupted = Bun.spawnSync([process.execPath, "-e", `
      import { Database } from "bun:sqlite";
      const db = new Database(process.env.TEST_LAYOUT_PATH);
      db.run("BEGIN IMMEDIATE");
      db.run("UPDATE wall_layouts SET payload='broken', revision='partial', fingerprint=NULL");
      process.exit(73);
    `], { env: { ...process.env, TEST_LAYOUT_PATH: path } });
    expect(interrupted.exitCode).toBe(73);
    using reopened = new Database(path);
    const restored = new WallRegistry(reopened, []);
    expect(restored.manageLayouts(read)).toEqual({ ...accepted, changed: false });
    expect(restored.manageLayouts(request)).toEqual({ ...accepted, changed: false });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("existing layouts read a committed snapshot while another connection holds the writer lock", () => {
  const directory = mkdtempSync(join(tmpdir(), "wall-lock-"));
  try {
    const path = join(directory, "wall.db");
    using db = new Database(path);
    db.run("PRAGMA busy_timeout=0");
    const { registry, document } = open(db);
    const current = document();
    using writer = new Database(path);
    const other = new WallRegistry(writer, []);
    writer.run("BEGIN IMMEDIATE");
    try {
      writer.run("UPDATE wall_layouts SET payload='uncommitted'");
      expect(document()).toEqual(current);
    } finally {
      writer.run("ROLLBACK");
    }
    const updated = structuredClone(current);
    updated.layouts[0]!.name = "Other writer";
    expect(other.manageLayouts(save(updated)).status).toBe(200);
    expect(registry.manageLayouts(save(current)).status).toBe(409);
    expect(document().layouts).toEqual(updated.layouts);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("missing layout initialization rechecks authorization in the write transaction", () => {
  using db = new Database(":memory:");
  open(db);
  const store = new WallLayoutStore(db);
  let checks = 0;
  expect(store.manage(read, () => ++checks === 1).status).toBe(403);
  expect(db.query("SELECT * FROM wall_layouts").all()).toEqual([]);
});
