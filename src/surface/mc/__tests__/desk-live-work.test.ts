import { afterEach, describe, expect, it, mock } from "bun:test";
import { DEFAULT_CONFIG } from "../config";
import { initDatabase } from "../db/init";
import { startServer, type MissionControlViews } from "../server";
import type { Config } from "../types";
import example from "./fixtures/desk-live-work-v1.json";
import { DESK_API_VERSION, type DeskApiRouteTypes, type LiveWorkSnapshot } from "../../../desk-api";
import { LIVE_WORK_SOURCES } from "../../../desk-api/wire/live-work";

const fixture = example as LiveWorkSnapshot;
const PATH = "/api/desk/live-work";
const PRINCIPAL = "principal@example.invalid";
const UNAVAILABLE = LIVE_WORK_SOURCES.map(source => ({ source, state: "unavailable" as const }));
const parent = fixture.runs[0]!;
const child = fixture.runs[1]!;
const waiting = fixture.runs[2]!;
const completed = fixture.runs[4]!;
const dormant = { source: "cortex", state: "dormant", id: "idle", sessionId: "s5" } as const;

describe("Desk Live work snapshot", () => {
  let server: ReturnType<typeof startServer> | undefined;
  let db: ReturnType<typeof initDatabase> | undefined;

  afterEach(() => {
    server?.stop(true);
    db?.close();
  });

  function start(liveWork?: MissionControlViews["liveWork"], config: Partial<Config> = {}) {
    db = initDatabase(":memory:");
    server = startServer({
      ...DEFAULT_CONFIG,
      port: 0,
      governance: { principals: [PRINCIPAL], localPrincipal: PRINCIPAL },
      ...config,
    }, db, liveWork ? { liveWork } : {});
    const url = `http://127.0.0.1:${server.port}`;
    return (path = PATH, init?: RequestInit) => fetch(`${url}${path}`, init);
  }

  it("serves a versioned unavailable snapshot and preserves the existing Desk route", async () => {
    const get = start();
    const response = await get();
    expect(response.status).toBe(200);
    expect(response.headers.get("x-desk-api-version")).toBe(DESK_API_VERSION);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = await response.json() as DeskApiRouteTypes["GET /api/desk/live-work"]["response"];
    expect(body).toEqual({
      version: 1,
      observedAt: expect.any(Number),
      sources: UNAVAILABLE,
      runs: [],
      spotlightRunId: null,
    });
    const desk = await get("/api/desk");
    expect(desk.status).toBe(200);
    expect(await desk.json()).toEqual({ enabled: false });
  });

  it("distinguishes an authorized empty reading from missing sources", async () => {
    const snapshot = { ...fixture, sources: fixture.sources.slice(0, 1), runs: [], spotlightRunId: null };
    const read = mock((_principal: string, _signal: AbortSignal) => snapshot);
    const result = await start(read)();
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({
      ...snapshot,
      sources: [{ source: "codex", state: "ready" }, ...UNAVAILABLE.slice(1)],
    });
    expect(read).toHaveBeenCalledWith(PRINCIPAL, expect.any(AbortSignal));
  });

  it("publishes the agreed example and strips extra fields at every level", async () => {
    const { criteria } = parent;
    const unpublished = "unreleased synthetic material";
    const read = () => ({
      ...fixture,
      transcript: unpublished,
      sources: fixture.sources.map(source => ({ ...source, privateField: unpublished })),
      runs: [
        {
          ...parent,
          prompt: unpublished,
          criteria: criteria?.map(criterion => ({
            ...criterion,
            raw: unpublished,
            ...(criterion.evidence ? { evidence: { ...criterion.evidence, sourceCode: unpublished } } : {}),
          })),
        },
        ...fixture.runs.slice(1),
      ],
    });
    const response = await start(read)();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(fixture);
  });

  it("rejects unknown identities, foreign origins, unknown paths and unsupported methods before reading", async () => {
    const read = mock(() => fixture);
    const get = start(read);
    expect((await get(PATH, { headers: { "cf-access-authenticated-user-email": "other@example.invalid" } })).status).toBe(403);
    expect((await get(PATH, { headers: { Origin: "https://foreign.example.invalid" } })).status).toBe(403);
    expect((await get(`${PATH}/unknown`)).status).toBe(404);
    const wrongMethod = await get(PATH, { method: "POST" });
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get("allow")).toBe("GET");
    expect(read).not.toHaveBeenCalled();
  });

  it("requires a verified identity on an Access hostname despite a loopback bind", async () => {
    const read = mock(() => fixture);
    const hostname = "desk.example.invalid";
    const get = start(read, { cfAccess: { aud: "fixture-audience", hostnames: [hostname] } });
    const response = await get(PATH, {
      headers: { Host: hostname, "cf-access-authenticated-user-email": PRINCIPAL },
    });
    expect(response.status).toBe(401);
    expect(read).not.toHaveBeenCalled();
  });

  it("returns the generic unavailable response when the projection cannot be read", async () => {
    const response = await start(() => Promise.reject(new Error("private fixture detail")))();
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ ok: false, error: "Live work is unavailable." });
  });

  it("preserves approved optional detail and typed navigation targets", async () => {
    const openSession = "/mc/?desk=conversation&conversation=00000000-0000-4000-8000-000000000000";
    const details = {
      openSession,
      worker: "Example worker",
      toolLabels: ["Browser"],
      fileBasenames: ["preview.ts"],
      branch: "feature/preview",
      pullRequest: 1,
      milestones: ["Preview checked"],
      criteria: [{ id: "a", label: "Opens", state: "passed" as const, evidence: { summary: "Preview opened", href: openSession } }],
    };
    const snapshot = { ...fixture, runs: [{ ...parent, ...details }] };
    const response = await start(() => snapshot)();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(snapshot);
  });

  it("retains a confirmed completion one millisecond before expiry", async () => {
    const endedAt = fixture.observedAt - 599_999;
    const snapshot = {
      ...fixture,
      runs: [{ ...completed, endedAt, lastEvidenceAt: endedAt }],
      spotlightRunId: null,
    };
    const response = await start(() => snapshot)();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(snapshot);
  });

  const partialCoverageAtBudget: LiveWorkSnapshot = {
    ...fixture,
    sources: fixture.sources.slice(0, 1),
    runs: [{ ...parent, criteria: [], toolLabels: Array<string>(2_042).fill("Browser") }],
  };

  it("accepts partial coverage at the normalized item limit", async () => {
    const response = await start(() => partialCoverageAtBudget)();
    expect(response.status).toBe(200);
    const expected = {
      ...partialCoverageAtBudget,
      sources: [...partialCoverageAtBudget.sources, ...UNAVAILABLE.slice(1)],
    };
    expect(await response.json()).toEqual(expected);
  });

  const invalidSnapshots: [string, unknown][] = [
    ["unsupported version", { ...fixture, version: 2 }],
    ["unknown source", { ...fixture, sources: [...fixture.sources.slice(0, -1), { source: "unknown", state: "ready" }] }],
    ["duplicate source", { ...fixture, sources: [...fixture.sources.slice(0, -1), fixture.sources[0]] }],
    ["duplicate run", { ...fixture, runs: [parent, parent] }],
    ["oversized run list", { ...fixture, runs: Array.from({ length: 2_049 }, (_, index) => ({ ...dormant, id: `run-${index}` })), spotlightRunId: null }],
    ["oversized combined details", { ...fixture, runs: [{ ...parent, toolLabels: Array<string>(1_200).fill("Browser"), milestones: Array<string>(1_200).fill("Checked") }] }],
    ["partial coverage one item over the normalized limit", {
      ...partialCoverageAtBudget,
      runs: [{ ...parent, criteria: [], toolLabels: Array<string>(2_043).fill("Browser") }],
    }],
    ["dangling parent", { ...fixture, runs: [{ ...parent, parentRunId: "absent" }] }],
    ["parent cycle", { ...fixture, runs: [{ ...parent, parentRunId: child.id }, child] }],
    ["dangling spotlight", { ...fixture, spotlightRunId: "absent" }],
    ["non-working spotlight", { ...fixture, spotlightRunId: waiting.id }],
    ["path as opaque identifier", { ...fixture, runs: [{ ...parent, sessionId: "/private/session" }] }],
    ["fractional observation time", { ...fixture, observedAt: fixture.observedAt + 0.5 }],
    ["future evidence", { ...fixture, runs: [{ ...parent, lastEvidenceAt: fixture.observedAt + 1 }] }],
    ["future start", { ...fixture, runs: [{ ...dormant, startedAt: fixture.observedAt + 1 }], spotlightRunId: null }],
    ["invalid completion ordering", { ...fixture, runs: [{ ...dormant, state: "completed", outcome: "succeeded", startedAt: fixture.observedAt, endedAt: fixture.observedAt - 1 }], spotlightRunId: null }],
    ["working at expiry", { ...fixture, runs: [{ ...parent, lastEvidenceAt: fixture.observedAt - 300_000 }] }],
    ["completion at expiry", { ...fixture, runs: [{ ...completed, endedAt: fixture.observedAt - 600_000, lastEvidenceAt: fixture.observedAt - 600_000 }], spotlightRunId: null }],
    ["active from unavailable source", { ...fixture, runs: [{ ...parent, source: "claude" }] }],
    ["pass without evidence", { ...fixture, runs: [{ ...parent, criteria: [{ id: "one", label: "One", state: "passed" }] }] }],
    ["duplicate criteria", { ...fixture, runs: [{ ...parent, criteria: [parent.criteria?.[0], parent.criteria?.[0]] }] }],
    ["path as file basename", { ...fixture, runs: [{ ...parent, fileBasenames: ["folder/private.ts"] }] }],
    ["unsafe evidence link", { ...fixture, runs: [{ ...parent, criteria: [{ id: "one", label: "One", state: "passed", evidence: { summary: "Ran check", href: "https://example.invalid/private" } }] }] }],
    ["oversized evidence link", { ...fixture, runs: [{ ...parent, criteria: [{
      id: "one", label: "One", state: "passed",
      evidence: { summary: "Ran check", href: `https://github.com/demo/${"x".repeat(2_048)}/issues/1` },
    }] }] }],
    ["unsafe session target", { ...fixture, runs: [{ ...parent, openSession: "javascript:alert(1)" }] }],
  ];

  it.each(invalidSnapshots)("rejects a malformed projection with %s", async (_case, snapshot) => {
    const response = await start(() => snapshot as LiveWorkSnapshot)();
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ ok: false, error: "Live work is unavailable." });
  });
});
