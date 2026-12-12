import { expect, setSystemTime, test } from "bun:test";
import { WallRead } from "../wall-snapshot";
import { WallRegistry } from "../wall-registry";
import { initDatabase } from "../../db/init";
import { DEFAULT_SETTINGS } from "../../../../balance";
import { saveBalanceState } from "../balance-store";
import { HandledLedger } from "../actions";
import { SourceCache } from "../sources/command";
import { wallDeskSources } from "../sources/wall-desk";
import { indexWorkProjects, readWallOperational, type WallOperationalSources } from "../wall-operational";

const now = Date.parse("2026-05-05T12:00:00Z");
const signal = new AbortController().signal;
const key = "ranger:example/repo#12";
const href = "https://github.com/example/repo/issues/12";
const event = { kind: "meeting" as const, key: "secret", at: now, end: now + 1000, title: "Planning", area: null, url: "secret" };
const item = { key, kind: "decision" as const, title: "Review", score: 3, excerpt: "secret" };
const task = { task: { id: "secret", title: "Test", dueDate: "2026-05-05", note: "secret" }, path: [], areaTitle: "Office" };
const sources: WallOperationalSources = {
  workProjects: indexWorkProjects([{ kind: "run", id: "Ptest", project: "Pbound" }]),
  desk: async () => ({ items: [item, { ...item, kind: "mail", title: "secret" }], sources: [] }),
  calendar: async () => ({
    today: [event], ahead: [event],
    calendarAvailability: { events: [], sources: [{ id: "cal", kind: "calendar", from: now, to: now + 3600000, readAt: now, calendars: ["work"], provenance: "test" }] },
  }),
  myDay: async () => ({ items: [task], selection: { kind: "manual", id: "secret" }, suggested: null }),
  studio: async () => ({ partial: false, waits: [{ slug: "one", question: "Keep?" }] }),
  live: async () => ({
    version: 1, observedAt: now, spotlightRunId: null, sources: [{ source: "ranger", state: "ready" }],
    runs: [
      { id: "a", source: "ranger", sessionId: "one", projectId: "Ptest", state: "waiting", waitingOn: "principal", attentionKey: key,
        title: "Review", criteria: [{ id: "check", label: "Smoke", state: "passed", evidence: { summary: "Passed", href } }] },
      { id: "b", source: "ranger", sessionId: "two", state: "waiting", waitingOn: "other", title: "Review" },
      { id: "c", source: "ranger", sessionId: "three", state: "waiting", waitingOn: "principal", title: "Review", attentionKey: key + "3" },
    ],
  }),
};

test("personal projections join exact waits, retain evidence and omit Day fields and ungranted links", async () => {
  const result = await readWallOperational("personal", now, signal, sources);
  const { operational, work } = result;
  expect(operational.needsYou.map(row => row.kind)).toEqual(["decision", "thread", "run"]);
  expect(operational.now?.title).toBe("Test");
  expect(operational.comingUp.map(row => row.kind)).toEqual(["meeting", "todo"]);
  expect(work.find(row => row.id === "a")?.projects).toEqual([{ id: "Pbound", publishedTo: ["personal"] }]);
  expect(work.map(row => row.kind).sort()).toEqual(["meeting", "run", "run", "run", "task"]);
  expect(JSON.stringify(result)).not.toMatch(/secret|github.com/);
  expect(operational.liveWork?.runs[0]?.criteria?.[0]?.evidence).toEqual({ summary: "Passed" });
});

test("no personal source is consulted for a shared audience", async () => {
  let reads = 0;
  for (const audience of ["office", "public"] as const) {
    const result = await readWallOperational(audience, now, signal, {
      ...sources, desk: async () => { reads++; throw new Error("secret"); },
    });
    expect(result.work).toEqual([]);
    expect(result.operational.needsYou).toEqual([]);
    expect(result.operational.coverage.desk).toBe("withheld");
  }
  expect(reads).toBe(0);
});

test("Desk loss preserves independent Studio, My day and Live work readings", async () => {
  const { operational } = await readWallOperational("personal", now, signal, {
    ...sources, desk: async () => { throw new Error("secret"); },
  });
  expect(operational.coverage.desk).toBe("unavailable");
  expect(operational.needsYou.map(row => row.kind)).toEqual(["thread", "run", "run"]);
  expect(operational.now?.title).toBe("Test");
});

test("production Desk reader projects a calendar fixture and binds live readers to the configured principal", async () => {
  using db = initDatabase(":memory:");
  const calls: string[] = [];
  const sourceCache = new SourceCache(async () => JSON.stringify({
    events: [{ id: "confidential", title: "Planning", start: new Date(now).toISOString(), end: new Date(now + 600000).toISOString(), location: "confidential" }],
  }));
  const runtime = {
    ledger: new HandledLedger(), sourceCache,
    options: { enabled: true, displayName: "confidential", topN: 5, rangerUrl: "", areas: [{ id: "lab", label: "Lab", color: "", repos: [], goals: [] }],
      sources: [{ id: "fixture", command: ["confidential"], everySeconds: 60, timeoutSeconds: 1 }] },
  };
  const common = { weight: 100, ordering: "parallel" as const };
  saveBalanceState(db, {
    outline: { ...common, title: "Inbox", id: "root", children: [
      { ...common, title: "Lab", id: "area:lab", children: [
        { ...common, title: "Prepare", id: "confidential", effort: 1, children: [] },
      ] },
    ] },
    log: [], settings: { ...DEFAULT_SETTINGS }, dayState: null, history: { deficits: {}, lastSurfaced: {} },
  });
  await sourceCache.read(runtime.options.sources, now);
  const changes = () => db.query("SELECT total_changes() AS n").get();
  const before = changes();
  const readers = wallDeskSources(db, runtime, undefined, "owner@example.invalid",
    async principal => { calls.push(principal); return sources.live?.(signal); },
    async principal => { calls.push(principal); return undefined; });
  const { operational } = await readWallOperational("personal", now, signal, readers);
  expect(calls).toEqual(["owner@example.invalid", "owner@example.invalid"]);
  expect(operational.liveWork?.runs[0]?.criteria?.[0]?.evidence?.href).toBe(href);
  expect(operational.coverage.desk).toBe("ready");
  expect(operational.coverage.myDay).toBe("ready");
  expect(operational.comingUp[0]?.title).toBe("Planning");
  expect(JSON.stringify(operational)).not.toContain("confidential");
  const stale = await readWallOperational("personal", now + 61000, signal, readers);
  expect(stale.operational.coverage.calendar).toBe("unavailable");
  expect(stale.operational.comingUp.map(row => row.title)).toEqual(["Prepare"]);
  expect(stale.operational.now?.selection).toBe("unverified");
  expect(changes()).toEqual(before);
});

test("principal evidence keeps canonical review links and strips Day sessions and path traversal", async () => {
  using db = initDatabase(":memory:");
  const session = "/mc/?desk=conversation&conversation=00000000-0000-0000-0000-000000000000";
  const pull = "https://github.com/example/service/pull/15";
  const links = [href, pull, session, "https://github.com/example/../issues/12"];
  const readers = wallDeskSources(db, undefined, undefined, "owner@example.invalid", () => ({
    version: 1, observedAt: now, spotlightRunId: null, sources: [{ source: "soma", state: "ready" }],
    runs: [{
      id: "evidence", source: "soma", sessionId: "one", state: "waiting", waitingOn: "principal", openSession: session,
      criteria: links.map((url, index) => ({
        id: `check${index}`, label: "Smoke", state: "passed", evidence: { summary: "Verified", href: url },
      })),
    }],
  }));
  const { operational } = await readWallOperational("personal", now, signal, readers);
  const run = operational.liveWork?.runs[0];
  expect(run?.criteria?.map(row => row.evidence?.href)).toEqual([href, pull, undefined, undefined]);
  expect(run?.criteria?.every(row => row.evidence?.summary === "Verified")).toBe(true);
  expect(run?.openSession).toBeUndefined();
});

test("expired placement amounts and raw command fields disappear", async () => {
  const observation = {
    requestId: "req", mode: "auto" as const, state: "refused" as const, receipt: "unknown" as const,
    targets: [{ decision: "refused" as const, reason: "busy" as const, command: "secret" }],
    budget: { ageMs: 2, validUntil: now, resetsAt: now + 50, freshness: "fresh" as const, spentUsd: 2, limitUsd: 3 },
  };
  const { operational } = await readWallOperational("personal", now, signal, {
    placement: async () => ({ version: 1, coverage: "ready", observedAt: now, observations: [observation] }),
  });
  expect(operational.placement?.observations[0]?.budget?.freshness).toBe("expired");
  expect(JSON.stringify(operational)).not.toMatch(/spentUsd|limitUsd|secret/);
});

test("cancelling an outstanding read discards completed personal data even when the provider ignores abort", async () => {
  const controller = new AbortController();
  const pending = readWallOperational("personal", now, controller.signal, {
    ...sources, studio: () => new Promise(() => {}),
  });
  controller.abort();
  const snapshot = await pending;
  expect(snapshot.operational.needsYou).toEqual([]);
  expect(snapshot.work).toEqual([]);
});

test("explicit and unkeyed waits stay independent of forged key collisions and title matches", async () => {
  const { operational, work } = await readWallOperational("personal", now, signal, {
    ...sources,
    live: async () => ({
      version: 1, observedAt: now, spotlightRunId: null, sources: [{ source: "soma", state: "ready" }],
      runs: [
        { id: "x", source: "soma", sessionId: "four", state: "waiting", waitingOn: "principal", title: "Review", project: "Ptest" },
        { id: "y", source: "soma", sessionId: "five", state: "waiting", waitingOn: "principal", title: "Review", attentionKey: "run:x" },
      ],
    }),
  });
  expect(operational.needsYou.filter(entry => entry.kind === "run").map(entry => entry.id)).toEqual(["x", "y"]);
  expect(work.find(row => row.id === "x")?.projects).toBeUndefined();
  expect(work.find(row => row.id === "x")?.wait).toBeUndefined();
});

test("stalled attention and Studio reads preserve the fresh Desk calendar after the provider deadline", async () => {
  const { operational } = await readWallOperational("personal", now, signal, {
    ...sources, desk: () => new Promise(() => {}), studio: () => new Promise(() => {}),
  });
  expect(operational.coverage.desk).toBe("unavailable");
  expect(operational.comingUp[0]?.title).toBe("Planning");
  expect(operational.coverage.calendar).toBe("ready");
  expect(operational.coverage.studio).toBe("unavailable");
  expect(operational.now?.title).toBe("Test");
  expect(operational.liveWork?.runs).toHaveLength(3);
}, 10000);

test("budget and target expiry during catalog composition strips amounts before the snapshot leaves Cortex", async () => {
  using db = initDatabase(":memory:");
  setSystemTime(now);
  try {
    const principal = "owner@example.invalid";
    const registry = new WallRegistry(db, [], Date.now, principal);
    const registration = registry.manage({ op: "register", displayId: "demo", name: "Demo", audience: "personal", ceiling: "personal" });
    const credential = registry.pair(registration!.challenge!)!.credential;
    const read = new WallRead(registry, credential);
    const validUntil = now + 1000;
    let placementResolvedAt: number | undefined;
    const result = await read.snapshot(db, {
      principal,
      catalog: {
        get catalogHome() {
          if (placementResolvedAt !== undefined) setSystemTime(validUntil);
          return undefined;
        },
      },
      operational: {
        placement: async () => {
          await Promise.resolve();
          placementResolvedAt = Date.now();
          return {
            version: 1, observedAt: now, coverage: "ready",
            observations: [{
              requestId: "test", mode: "auto", state: "refused", receipt: "unknown",
              targets: [{ decision: "refused", reason: "busy", validUntil, ageMs: 10 }],
              budget: { ageMs: 5, validUntil, resetsAt: now + 2000, freshness: "fresh", spentUsd: 3, limitUsd: 10 },
            }],
          };
        },
      },
    }, {});
    read.stop();
    expect(placementResolvedAt).toBe(now);
    expect(Date.now()).toBe(validUntil);
    const observation = result?.operational.placement?.observations[0];
    expect(observation?.budget?.freshness).toBe("expired");
    expect(observation?.targets).toEqual([{ decision: "refused", reason: "busy" }]);
    expect(JSON.stringify(result)).not.toMatch(/spentUsd|limitUsd/);
  } finally {
    setSystemTime();
  }
});

test("project mappings distinguish identical native IDs by work kind and retain multiple links", async () => {
  const workProjects = indexWorkProjects([
    { kind: "meeting", id: event.key, project: "Pcalendar" },
    { kind: "task", id: task.task.id, project: "Ptask" },
    { kind: "task", id: task.task.id, project: "Pother" },
  ]);
  const { work } = await readWallOperational("personal", now, signal, { ...sources, workProjects });
  expect(work.find(row => row.kind === "meeting")?.projects?.map(row => row.id)).toEqual(["Pcalendar"]);
  expect(work.find(row => row.kind === "task")?.projects?.map(row => row.id)).toEqual(["Ptask", "Pother"]);
  expect(work.find(row => row.kind === "run")?.projects).toBeUndefined();
});
