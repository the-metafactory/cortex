import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { startServer, DASHBOARD_DIST as SERVER_DASHBOARD_DIST } from "../server";
import { initDatabase } from "../db/init";
import { DEFAULT_CONFIG } from "../config";
import { dirname, join } from "path";
import { tmpdir } from "os";
import { existsSync, rmSync } from "fs";
import { fileURLToPath } from "url";
import { DESK_SEARCH_OPEN_ROUTES } from "../../../desk-api/wire/search";
import { DESK_API_VERSION } from "../../../desk-api/version";
import { DESK_PHRASE_CODES } from "../desk/phrases";
import { DESK_ITEM_KINDS, DESK_OUTCOMES } from "../desk/types";
import type { Database } from "bun:sqlite";
import type { Server } from "bun";
import type { WsClientRegistry } from "../ws/client-registry";
import type { WsData } from "../ws/types";

// Mirror `DASHBOARD_DIST` from ../server.ts. Server resolves it as
// `<server.ts dir>/../../../dist/dashboard-v2` (repo root); from this
// test file that's four levels up (out of `__tests__/`, `mc/`,
// `surface/`, `src/`) plus the same `dist/dashboard-v2` tail. Kept in
// lockstep with server.ts by hand — if the server path ever moves,
// this needs to move with it.
const DASHBOARD_DIST = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "..",
  "dist",
  "dashboard-v2"
);
const DASHBOARD_INDEX = join(DASHBOARD_DIST, "index.html");
const dashboardBuilt = existsSync(DASHBOARD_INDEX);
if (!dashboardBuilt) {
  // One-line discoverable log so a developer who DOES build the dashboard
  // (or who wonders why the count says "1 skip") knows exactly how to
  // enable the skipped case. Matches cortex#89's "self-skip with a clear
  // log" requirement.
  console.log(
    `[mc-server-test] dashboard SPA test skipped — missing ${DASHBOARD_INDEX}. ` +
      `Run \`bun build src/dashboard/index.html --outdir=dist/dashboard-v2\` to enable.`
  );
}

describe("mission-control server", () => {
  let db: Database;
  let server: Server<WsData>;
  let wsRegistry: WsClientRegistry;
  const tmpDir = join(tmpdir(), `mc-server-test-${Date.now()}`);
  const testPort = 18767; // avoid conflict with real instance

  beforeAll(() => {
    db = initDatabase(join(tmpDir, "test.db"));
    const ctx = startServer(
      { ...DEFAULT_CONFIG, port: testPort },
      db
    );
    server = ctx.server;
    wsRegistry = ctx.wsRegistry;
  });

  afterAll(() => {
    server.stop(true);
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const unusedDraftSetup = {
    get host(): never { throw new Error("Conflicting draft setup was initialized"); },
    get deps(): never { throw new Error("Conflicting draft setup was initialized"); },
    get options(): never { throw new Error("Conflicting draft setup was initialized"); },
  };
  for (const options of [
    { drafts: () => null, graphDrafts: unusedDraftSetup },
    { drafts: () => null, balanceDrafts: unusedDraftSetup },
    { drafts: () => null, flowDrafts: unusedDraftSetup },
    { graphDrafts: unusedDraftSetup, balanceDrafts: unusedDraftSetup },
    { graphDrafts: unusedDraftSetup, flowDrafts: unusedDraftSetup },
    { balanceDrafts: unusedDraftSetup, flowDrafts: unusedDraftSetup },
    { drafts: () => null, graphDrafts: unusedDraftSetup, balanceDrafts: unusedDraftSetup, flowDrafts: unusedDraftSetup },
  ]) {
    it(`rejects conflicting draft surfaces: ${Object.keys(options).join(", ")}`, () => {
      expect(() => startServer(DEFAULT_CONFIG, db, options)).toThrow("Configure only one of drafts, graphDrafts, balanceDrafts or flowDrafts");
    });
  }

  it("responds 200 on GET /health", async () => {
    const res = await fetch(`http://localhost:${testPort}/health`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe("ok");
    expect(typeof body.version).toBe("string");
    expect(typeof body.uptime).toBe("number");
    expect(typeof body.wsClients).toBe("number");
  });

  it("serves the Desk API contract handshake", async () => {
    const res = await fetch(`http://localhost:${testPort}/api/desk/contract`);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-desk-api-version")).toBe(DESK_API_VERSION);
    const body = await res.json();
    expect(body.version).toBe(DESK_API_VERSION);
    expect(body.phraseCodes).toEqual([...DESK_PHRASE_CODES]);
    expect(Object.keys(body.vocabularies).sort()).toEqual([
      "ADAPTER_CAPABILITY_ACTION", "ASK_REFUSAL_REASONS", "BRIEF_SYNTHESIS_FAILED_REASONS", "BRIEF_SYNTHESIS_STATES", "BRIEF_SYNTHESIS_UNAVAILABLE_REASONS", "CARD_BLOCK_ACTIONS", "CORRECTION_MOVES", "DEFAULT_MAIL_ROUND_SLOTS", "DEFERRABLE_ITEM_KINDS", "DEFER_ACTIONS", "DESK_ITEM_KINDS", "DESK_LANES", "DESK_OUTCOMES", "DESK_SEARCH_OPEN_ROUTES", "EVIDENCE_AVAILABILITIES", "FIELD_SCHEMAS", "HANDOFF_KEY_PREFIX",
      "MAIL_ROUND_ACTIONS", "MAIL_ROUND_GROUP_KINDS", "MAIL_ROUND_UNDO_OUTCOMES", "MAX_INSTRUCTION", "OUTLINE_REPEAT_FIELDS", "OUTLINE_REPEAT_MODES", "OUTLINE_REPEAT_UNITS", "OUTLINE_TIME_FIELDS", "RULE_ACTIONS", "RULE_MATCHES", "SNOOZE_TIMES", "STUDIO_RESPOND_ACTION", "SWEEP_WORDS", "WAITING_OPS",
    ]);
    expect(body.vocabularies.DESK_ITEM_KINDS).toEqual([...DESK_ITEM_KINDS]);
    expect(body.vocabularies.DESK_OUTCOMES).toEqual([...DESK_OUTCOMES]);
    expect(body.vocabularies.DESK_SEARCH_OPEN_ROUTES).toEqual(DESK_SEARCH_OPEN_ROUTES);
    expect(Object.keys(body.vocabularies.FIELD_SCHEMAS)).toContain("row");
    expect(body.vocabularies.FIELD_SCHEMAS.row.required).toEqual(["title", "area", "repeat"]);
  });

  it("answers 405 to POST on the contract handshake", async () => {
    const res = await fetch(`http://localhost:${testPort}/api/desk/contract`, { method: "POST" });
    expect(res.status).toBe(405);
  });

  it("refuses a rebound Host on the contract handshake", async () => {
    const res = await fetch(`http://localhost:${testPort}/api/desk/contract`, { headers: { Host: "evil.example" } });
    expect(res.status).toBe(403);
  });

  it("stamps the Desk API version on Desk, conversation and vigil responses only", async () => {
    for (const path of ["/api/desk", "/api/conversations", "/api/vigil/subjects"]) {
      const res = await fetch(`http://localhost:${testPort}${path}`);
      expect(res.headers.get("x-desk-api-version")).toBe(DESK_API_VERSION);
    }
    const health = await fetch(`http://localhost:${testPort}/health`);
    expect(health.headers.get("x-desk-api-version")).toBeNull();
  });

  it("responds 404 on unknown routes", async () => {
    const res = await fetch(`http://localhost:${testPort}/nonexistent`);
    expect(res.status).toBe(404);
  });

  // FS-7 / D-3 (cortex#1839) — a degraded boot surfaces on /health.
  it("reports status=degraded on /health when the daemon booted DEGRADED", async () => {
    const degradedPort = 18768;
    const degradedDb = initDatabase(join(tmpDir, "degraded.db"));
    const ctx = startServer({ ...DEFAULT_CONFIG, port: degradedPort }, degradedDb, {
      degraded: {
        error: "agents[0].persona: Invalid input: expected string, received undefined",
        snapshotPath: "/tmp/x/.last-good/x.snapshot",
        since: "2026-07-10T00:00:00.000Z",
      },
    });
    try {
      const res = await fetch(`http://localhost:${degradedPort}/health`);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.status).toBe("degraded");
      expect(body.degraded.snapshotPath).toBe("/tmp/x/.last-good/x.snapshot");
      expect(body.degraded.error).toContain("persona");
    } finally {
      ctx.server.stop(true);
      degradedDb.close();
    }
  });

  // cortex#89 — this case depends on the bundled dashboard artifact at
  // `dist/dashboard-v2/index.html`. The build is not part of `bun test`
  // (option 2 from cortex#89: self-skip rather than bloat every run with
  // a 10-30s build step). On a fresh checkout `dashboardBuilt` is false
  // and the case skips with a discoverable log line; once a developer
  // runs `bun build src/dashboard/index.html --outdir=dist/dashboard-v2`
  // the case becomes active.
  const dashboardIt = dashboardBuilt ? it : it.skip;
  dashboardIt("serves the React dashboard shell on GET /", async () => {
    const res = await fetch(`http://localhost:${testPort}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const body = await res.text();
    // Post-MIG-6 cutover: server returns the bundled React shell, not
    // the legacy monolith. The shell is small — we anchor on the React
    // mount point + page title rather than route strings (which now
    // live inside the bundled JS, not the HTML).
    expect(body).toContain('<div id="root">');
    expect(body).toContain("Cortex · Mission Control");
  });

  // Spec NFR: "On port already in use: exit with clear error message naming the port".
  // The first server is bound by beforeAll on testPort — a second startServer on
  // the same port must throw, and the error must mention the port number so the
  // principal knows what to override.
  it("resolves the dashboard dist tree at the repo root, not under src/", () => {
    expect(SERVER_DASHBOARD_DIST).toBe(DASHBOARD_DIST);
  });

  it("throws when starting on a port already in use, with the port in the message", () => {
    let err: unknown;
    try {
      startServer({ ...DEFAULT_CONFIG, port: testPort }, db);
    } catch (e) {
      err = e;
    }
    expect(err).toBeDefined();
    expect((err as Error).message).toContain(String(testPort));
  });
});
