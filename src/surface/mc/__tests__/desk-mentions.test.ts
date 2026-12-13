import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Database } from "bun:sqlite";
import { handleGetDesk } from "../api/desk";
import { initDatabase } from "../db/init";
import { HandledLedger } from "../desk/actions";
import type { DeskOptions, DeskRuntime } from "../desk/compose";
import { RulingExplainLoop } from "../desk/ruling";
import type { RangerState } from "../desk/sources/ranger";
import type { WaitingTask } from "../desk/sources/waiting";
import type { DeskView } from "../desk/types";
import { DEFAULT_CONFIG } from "../config";
import { startServer } from "../server";

const DESK: DeskOptions = {
  enabled: true, displayName: "", topN: 5, sources: [], rangerUrl: "",
  areas: [{ id: "work", label: "Work", color: "", repos: ["example/area"], goals: [] }],
  conversationProjects: [{ forge: { kind: "github", host: "github.example.test", repo: "example/project" } }, { forge: { kind: "gitlab", host: "lab.example.test", repo: "group/widget" } }],
};

describe("GET /api/desk Ranger cards", () => {
  let requests: string[];
  let db: Database;
  let ranger: ReturnType<typeof Bun.serve>;
  let server: ReturnType<typeof Bun.serve>;
  let state: RangerState;
  let runtime: DeskRuntime;
  beforeEach(() => {
    db = initDatabase(":memory:");
    state = { current: [], needsYou: [], maps: [{ key: "map", repo: "example/map" }] };
    requests = [];
    ranger = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => {
      requests.push(request.method + " " + new URL(request.url).pathname);
      return Response.json(state);
    } });
    runtime = { options: { ...DESK, rangerUrl: ranger.url.origin }, ledger: new HandledLedger() };
    server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => new URL(request.url).pathname === "/api/desk" ? handleGetDesk(db, runtime, undefined) : new Response(null, { status: 404 }) });
  });
  afterEach(async () => { await server.stop(true); await ranger.stop(true); db.close(); });
  const read = async (): Promise<DeskView> => {
    const response = await fetch(new URL("/api/desk", server.url));
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    return await response.json() as DeskView;
  };

  function enableRulings() {
    if (!runtime.options) throw new Error("Expected Desk options");
    runtime.options.rangerCli = { bin: "unused", config: "" };
    runtime.options.somaBin = "unused";
  }

  function reportProvisioning(detail: string) {
    enableRulings();
    state.needsYou = [{
      key: "example/demo#9", repo: "example/demo", nodeId: "1", title: "Build",
      status: "blocked", actions: { resume: true }, reason: { class: "blocked", detail },
    }];
  }

  it("distinguishes missing setup from a decision without running any action", async () => {
    const detail = "resume once: restore the directory — Blocked: the assigned worktree is missing at /tmp/example.";
    const url = "https://example.test/issues/1";
    const base = { key: "example/app#9", repo: "example/app", status: "blocked", endedAt: new Date().toISOString(), actions: { resume: true } };
    state.needsYou = [
      { ...base, nodeId: "1", title: "Build", reason: { class: "blocked", detail } },
      { ...base, nodeId: "2", title: "Choose format", reason: { class: "blocked", detail: "resume once: choose CSV or JSON — The worktree is ready." } },
    ];
    enableRulings();
    runtime.waitingTasks = { read: async () => new Map<string, WaitingTask>([["example/app#1", { kind: "open", labels: [], node: null, title: "Build report", question: "How should this run?", url }]]) };
    const loop = new RulingExplainLoop(async () => ({ sentence: "The repair finished. Retry now.", choices: [] }), async () => "Export a report.");
    for (const explain of [undefined, loop]) {
      if (explain) {
        await explain.warm(state.needsYou);
        runtime.rulingExplain = explain;
      }
      const view = await read();
      const setup = view.items.find(i => i.key === "ranger:example/app#1");
      const choice = view.items.find(i => i.key === "ranger:example/app#2");
      expect(setup?.title).toContain("Build report");
      expect(setup?.why).toContain("working copy");
      expect(setup?.whyContent?.reason).toContain("working copy");
      expect(setup?.detail.summary).toContain(detail);
      expect(setup?.detail.links).toEqual([{ kind: "issue", url }]);
      expect(setup?.actions.map(a => a.id)).toEqual(["detail", "snooze"]);
      expect(setup?.suggestion).toMatch(/details.*issue.*task.*restart.*later/i);
      expect(setup?.question).toBeUndefined();
      expect(setup?.explanation).toBeUndefined();
      expect(view.today.find(e => e.key === "stop:ranger:example/app#1")?.title).toContain("working copy");
      expect(choice?.question?.condition).toBe("choose CSV or JSON");
      expect(choice?.actions[0]?.id).toBe("ranger.rule");
      expect(choice?.suggestion).toMatch(/record.*request.*resume/i);
      expect(JSON.stringify(view.items)).not.toContain("Retry now");
    }
    expect(requests).toEqual(["GET /api/state", "GET /api/state"]);
  });

  it.each([
    "No worktree.",
    "No checkout found.",
    "No checkout is available.",
    "No checkout found at /tmp/example.",
    "There is no checkout found.",
    "There is no checkout available.",
    "There is no checkout found at /tmp/example.",
    "There is no working copy available.",
    "There is no worktree.",
    "resume once: Provision and assign a clean implementation worktree for example/demo — This task has no dedicated worktree in the checkout.",
    "resume once: Provision a dedicated implementation branch and worktree in example/demo — No working copy is available.",
  ])("explains a missing workspace: %s", async detail => {
    reportProvisioning(detail);
    const [card] = (await read()).items;
    expect(card?.why).toContain("working copy");
    expect(card?.why).toContain("set up");
    expect(card?.detail.summary).toContain(detail);
    expect(card?.actions.map(action => action.id)).toEqual(["detail", "snooze"]);
    expect(requests).toEqual(["GET /api/state"]);
  });

  it.each([
    "Provision a dedicated worktree",
    "Provision and assign the worker a dedicated project worktree with matching branch",
    "Provision a clean worktree in example/demo for task 7 or choose a different plan",
    "Provision and assign the worker a clean worktree for example/demo on a dedicated branch, then decide which changes to keep",
  ])("keeps the issue question and ruling alongside workspace context: %s", async condition => {
    const detail = `resume once: ${condition} — Which branch should we use?`;
    reportProvisioning(detail);
    runtime.waitingTasks = { read: async () => new Map<string, WaitingTask>([["example/demo#1", { kind: "open", labels: [], node: null, title: "Build", question: "Which branch?", url: "https://example.test/issues/1" }]]) };
    const [card] = (await read()).items;
    expect(card?.why).toContain("working copy");
    expect(card?.why).toContain("Which branch?");
    expect(card?.whyContent?.reason).toBe(card?.why);
    expect(card?.suggestion).toContain("working copy");
    expect(card?.suggestion).toContain("records your answer");
    expect(card?.actions[0]?.id).toBe("ranger.rule");
    expect(card?.detail.summary).toContain(detail);
    expect(card?.question?.condition).toBe(condition);
    expect(requests).toEqual(["GET /api/state"]);
  });

  it.each([
    "Provision a payment gateway for checkout",
    "Provision a backup of the working copy of the contract for the editor",
    "Provision checkout for the store after choosing the payment provider",
  ])("keeps unrelated provisioning decisions free of workspace advice: %s", async condition => {
    const detail = `resume once: ${condition} — Which provider should we use?`;
    reportProvisioning(detail);
    const [card] = (await read()).items;
    expect(card?.why).not.toContain("working copy");
    expect(card?.suggestion).not.toContain("working copy");
    expect(card?.actions[0]?.id).toBe("ranger.rule");
    expect(card?.question).toEqual({ condition, reason: "Which provider should we use?" });
    expect(card?.detail.summary).toContain(detail);
  });

  it.each([
    "No checkout for this task is required. Choose a format.",
    "No checkout is available for this payment method. Choose another provider.",
    "No checkout found. Which storefront should we use?",
    "The worktree was missing. It has been restored. Choose CSV or JSON.",
    "The worktree is missing. Should we create one or cancel?",
    "resume once: choose CSV or JSON — The worktree is missing.",
    "resume once: Provision a worktree or choose a format — No working copy is available.",
    "resume once: Provision a dedicated worktree — The worktree was missing. It is ready now. Choose a format.",
  ])("keeps the ruling action for an ambiguous report: %s", async detail => {
    enableRulings();
    state.needsYou = [{
      key: "example/app#9", repo: "example/app", nodeId: "1", title: "Select a format",
      status: "blocked", actions: { resume: true }, reason: { class: "blocked", detail },
      endedAt: new Date().toISOString(),
    }];
    const view = await read();
    expect(view.items[0]?.actions[0]).toMatchObject({ id: "ranger.rule", wired: true });
    expect(view.items[0]?.question).toBeDefined();
    expect(view.today.find(e => e.key === "stop:ranger:example/app#1")?.title).toContain("ruling");
    expect(requests).toEqual(["GET /api/state"]);
  });

  it("keeps choices and queued work distinct from a current setup failure", async () => {
    const base = { key: "example/app#9", repo: "example/app", title: "Draft", status: "blocked" };
    const url = "https://example.test/issues/1";
    const reason = (detail: string) => ({ class: "blocked", detail });
    state.needsYou = [
      { ...base, nodeId: "1", url, reason: reason("No checkout needed. Choose a format.") },
      { ...base, nodeId: "2", reason: reason("Missing worktree."), queued: { lane: "build", position: 2 } },
      { ...base, nodeId: "3", reason: reason("No worktree found for this task.") },
      { ...base, nodeId: "4", reason: reason("If the worktree is missing, should we create it?") },
      { ...base, nodeId: "5", reason: reason("The worktree is missing a file. Choose a replacement.") },
    ];
    const { items } = await read();
    const byId = (id: number) => items.find(item => item.key === `ranger:example/app#${id}`);
    expect(byId(1)?.suggestion).toContain("Opening the issue");
    expect(byId(2)?.whyPhrase?.code).toBe("ranger.resume-queued");
    expect(byId(3)?.why).toContain("working copy");
    expect(byId(3)?.suggestion).not.toContain("issue");
    expect(byId(4)?.title).toContain("ruling");
    expect(byId(5)?.title).toContain("ruling");
  });

  it("serves one blocked Ranger item per reference form using all stack repository sources", async () => {
    const references = ["other/exporter#11", "area#12", "project#13", "map#14", "#15", "node 16", "node #17", "widget#18"];
    state.needsYou = references.map((text, i) => ({ key: "map", repo: "example/app", nodeId: String(i + 1), title: `Waiting ${i}`, status: "blocked", reason: { class: "blocked", detail: `The adapter needs ${text}.` } }));
    const view = await read();
    expect(view.items).toHaveLength(references.length);
    expect(view.items.map(row => row.mentions)).toEqual([
      [{ text: "other/exporter#11", url: "https://github.com/other/exporter/issues/11" }],
      [{ text: "area#12", url: "https://github.com/example/area/issues/12" }],
      [{ text: "project#13", url: "https://github.example.test/example/project/issues/13" }],
      [{ text: "map#14", url: "https://github.com/example/map/issues/14" }],
      [{ text: "#15", url: "https://github.com/example/app/issues/15" }],
      [{ text: "node 16", url: "https://github.com/example/app/issues/16" }],
      [{ text: "node #17", url: "https://github.com/example/app/issues/17" }],
      [{ text: "widget#18", url: "https://lab.example.test/group/widget/-/issues/18" }],
    ]);
    expect(view.items[0]).toMatchObject({ title: '"Waiting 0" waits for your ruling.', question: { condition: null, reason: "The adapter needs other/exporter#11." }, detail: { summary: "blocked: The adapter needs other/exporter#11.", refs: ["example/app#1", "map"] } });
    expect(Object.keys(view.items[0]?.mentions?.[0] ?? {}).sort()).toEqual(["text", "url"]);
  });

  it("reads the final waiting-task title and reason and omits unresolved mentions", async () => {
    state.needsYou = [
      { key: "map", repo: "example/app", nodeId: "1", title: "Old title", status: "blocked", reason: { class: "blocked" } },
      { key: "map", repo: "example/app", nodeId: "2", title: "Unknown missing#3", status: "blocked", reason: { class: "blocked", detail: "No decision yet." } },
    ];
    runtime.waitingTasks = { read: async () => new Map<string, WaitingTask>([["example/app#1", { kind: "open", labels: [], node: null, title: "Wait for area#20", question: "Needs project#21", url: "https://github.com/example/app/pull/1" }]]) };
    const view = await read();
    expect(view.items[0]?.mentions).toEqual([
      { text: "area#20", url: "https://github.com/example/area/issues/20" },
      { text: "project#21", url: "https://github.example.test/example/project/issues/21" },
    ]);
    expect(view.items[1]).not.toHaveProperty("mentions");
  });

  it("omits Node runtime version mentions while retaining explicit node references", async () => {
    state.needsYou = [
      { key: "map", repo: "example/app", nodeId: "1", title: "CI fails on Node 18", status: "blocked", reason: { class: "blocked", detail: "Upgrade to Node 22 LTS." } },
      { key: "map", repo: "example/app", nodeId: "2", title: "Review node 18", status: "blocked", reason: { class: "blocked", detail: "Needs Node #22." } },
    ];
    const view = await read();
    expect(view.items).toHaveLength(2);
    expect(view.items[0]).not.toHaveProperty("mentions");
    expect(view.items[1]?.mentions).toEqual([
      { text: "node 18", url: "https://github.com/example/app/issues/18" },
      { text: "Node #22", url: "https://github.com/example/app/issues/22" },
    ]);
  });

  it("curl serves a blocked Ranger cross-repository mention through the running MC stack", async () => {
    state.needsYou = [{ key: "map", repo: "gitlab:forge.example.test/group/app", nodeId: "1", title: "Choose the adapter", status: "blocked", reason: { class: "blocked", detail: "The adapter needs project#11." } }];
    const stack = startServer({ ...DEFAULT_CONFIG, port: 0 }, db, { desk: runtime.options });
    try {
      const curl = Bun.spawn(["curl", "--silent", "--show-error", "--fail-with-body", "-i", `http://127.0.0.1:${stack.port}/api/desk`], { stdout: "pipe", stderr: "pipe" });
      const [output, error, code] = await Promise.all([new Response(curl.stdout).text(), new Response(curl.stderr).text(), curl.exited]);
      expect({ code, error }).toEqual({ code: 0, error: "" });
      const [headers, body] = output.split("\r\n\r\n");
      expect(headers).toContain("200 OK");
      const view = JSON.parse(body ?? "null") as DeskView;
      expect(view.items[0]).toMatchObject({ kind: "agent-blocked", question: { reason: "The adapter needs project#11." }, mentions: [{ text: "project#11", url: "https://github.example.test/example/project/issues/11" }] });
      console.log(JSON.stringify({ probe: "curl /api/desk", status: 200, mentions: view.items[0]?.mentions, temporaryStackOnly: true }));
    } finally { stack.stop(true); }
  });
});
