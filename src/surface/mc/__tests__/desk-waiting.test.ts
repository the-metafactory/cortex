import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Database } from "bun:sqlite";
import { initDatabase } from "../db/init";
import { composeDesk, type ComposeDeps, type DeskOptions } from "../desk/compose";
import { WaitingTasks, firstSentence, questionSummary, readWaitingTask, type WaitingTask } from "../desk/sources/waiting";
import { writeVigilSubject } from "../../../vigil/db";
import { rankItems } from "../desk/rank";
import { actionText } from "../desk/wording";

const NOW = Date.parse("2026-11-01T06:00:00Z");
const DESK: DeskOptions = { enabled: true, displayName: "Ada", topN: 5, rangerUrl: "", areas: [], sources: [] };

const source = (state: "open" | "closed", title: string, question: string | null = null) => ({
  kind: state, title, question, labels: [], node: null, url: "https://github.com/example/game/issues/12",
});

describe("waiting-task source projection", () => {
  let db: Database;
  beforeEach(() => { db = initDatabase(":memory:"); });
  afterEach(() => { db.close(); });
  function seed(ref: string, stack = "default") {
    writeVigilSubject(db, {
      subject_key: `state:escalation:${stack}:${ref}`, subject_kind: "state", vocab: "escalation", ref,
      value: "needs-principal", healthy: 0, goal_id: null, producer: "soma", stack, run_kind: null,
      last_run_id: "run-1", last_ended_at: NOW - 86400000, last_seen_at: NOW,
    }, NOW);
  }
  const compose = (deps: ComposeDeps) => composeDesk(db, DESK, { enabled: true }, { now: NOW, ...deps });

  it("shows distinct task titles and concrete questions before opening details", async () => {
    seed("example/game#12"); seed("example/game#13");
    const view = await compose({ waitingTasks: { read: async () => new Map<string, WaitingTask>([
      ["example/game#12", source("open", "Choose a hull", "Should the trader use the ring hull?")],
      ["example/game#13", source("open", "Choose a scanner", "Approve the longer scanner range.")],
    ]) } });
    expect(view.items.map(i => [i.title, i.why])).toEqual([
      ['"Choose a hull" needs you.', "Should the trader use the ring hull? In game."],
      ['"Choose a scanner" needs you.', "Approve the longer scanner range. In game."],
    ]);
    expect(view.items[0]?.actions.map(actionText)).toEqual(["Look first", "Not now"]);
    expect(view.items[0]?.detail.links[0]?.url).toBe("https://github.com/example/game/issues/12");
    expect(view.agents.waiting).toBe(2);
  });

  it.each(["needs-principal", "overdue"])("omits closed %s escalations without mutating observations", async value => {
    const refs = ["example/film#12", "example/game#1033", "example/game#1081"];
    for (const ref of refs) { seed(ref); seed(ref, "second"); }
    db.run("UPDATE vigil_subjects SET value = ?", [value]);
    const before = db.query("SELECT * FROM vigil_subjects ORDER BY subject_key").all();
    const view = await compose({ waitingTasks: { read: async () => new Map(refs.map(ref => [ref, source("closed", "Completed task")])) } });
    expect(view.items).toEqual([]);
    expect(view.agents.waiting).toBe(0);
    expect(db.query("SELECT * FROM vigil_subjects ORDER BY subject_key").all()).toEqual(before);
  });

  it("keeps source uncertainty and questions visible when Ranger also reports the task", async () => {
    seed("github:github.com/example/game#12");
    const desk = { ...DESK, rangerUrl: "http://127.0.0.1:7311" };
    const fetchImpl = async () => Response.json({ current: [], maps: [], needsYou: [{ key: "example/game#1", repo: "example/game", nodeId: "12", title: "Choose a hull", status: "blocked", reason: { class: "blocked", detail: "Approve a hull." } }] });
    const waitingTasks = { read: async () => new Map<string, WaitingTask>([["example/game#12", { kind: "unavailable", reason: "Source status could not be checked." }]]) };
    const view = await composeDesk(db, desk, { enabled: true }, { now: NOW, fetchImpl, waitingTasks });
    expect(view.items).toHaveLength(1);
    expect(view.items[0]?.why).toContain("Source status could not be checked.");
    expect(view.agents.waiting).toBe(1);
    const open = await composeDesk(db, desk, { enabled: true }, { now: NOW, fetchImpl, waitingTasks: { read: async () => new Map([["example/game#12", source("open", "Actual source title", "Approve the ring hull?")]]) } });
    expect(open.items).toHaveLength(1);
    expect(open.items[0]?.why).toBe("Approve the ring hull? In game.");
    expect(open.items[0]?.title).toBe('"Actual source title" needs you.');
    const noReport = async () => Response.json({ current: [], maps: [], needsYou: [{ key: "example/game#1", repo: "example/game", nodeId: "12", title: "Old title", status: "blocked", reason: { class: "blocked" } }] });
    const missing = await composeDesk(db, desk, { enabled: true }, { now: NOW, fetchImpl: noReport, waitingTasks: { read: async () => new Map([["example/game#12", source("open", "Actual source title")]]) } });
    expect(missing.items[0]?.why).toBe("Open the issue to see what it needs. In game.");
    const closed = await composeDesk(db, desk, { enabled: true }, { now: NOW, fetchImpl, waitingTasks: { read: async () => new Map([["example/game#12", source("closed", "Choose a hull")]]) } });
    expect(closed.items).toEqual([]);
    expect(closed.agents.waiting).toBe(0);
  });

  it("reads and suppresses Ranger-only tasks across blocked, decision and grilling sources", async () => {
    const fetchImpl = async () => Response.json({ current: [], needsYou: [{key:"example/game#1",repo:"example/game",nodeId:"12",title:"Completed blocker",status:"blocked",reason:{class:"blocked"}}], maps: [{key:"example/game#1",repo:"example/game",decisions:[{id:"13",title:"Completed decision"}],grillings:[{id:"14",title:"Completed question"}]}] });
    const requested: string[] = [];
    const view = await composeDesk(db, {...DESK,rangerUrl:"http://127.0.0.1:7311"}, undefined, {now:NOW,fetchImpl,waitingTasks:{read:async refs=>{
      requested.push(...refs); return new Map(refs.map(ref=>[ref,source("closed","Completed task")]));
    }}});
    expect(requested).toEqual(["example/game#12","example/game#13","example/game#14"]);
    expect(view.items).toEqual([]);
    expect(view.agents.waiting).toBe(0);
  });

  it("omits closed tasks from both Ranger maps and Vigil", async () => {
    seed("github:github.com/example/game#12");
    const view = await composeDesk(db, { ...DESK, rangerUrl: "http://127.0.0.1:7311" }, { enabled: true }, {
      now: NOW,
      fetchImpl: async () => Response.json({ current: [], needsYou: [], maps: [{ key: "example/game#1", repo: "example/game", decisions: [{ id: "12", title: "Completed decision" }] }] }),
      waitingTasks: { read: async () => new Map([["example/game#12", source("closed", "Completed decision")]]) },
    });
    expect(view.items).toEqual([]);
    expect(view.agents.waiting).toBe(0);
  });

  it("serves the Desk while source checks are pending and reconciles after the refresh", async () => {
    seed("example/game#12");
    let finish: (value: WaitingTask) => void = () => { throw new Error("Reader has not started"); };
    const waitingTasks = new WaitingTasks(() => new Promise(resolve => { finish = resolve; }));
    const cold = await compose({waitingTasks});
    expect(cold.items[0]?.why).toContain("Source status could not be checked");
    finish(source("closed","Completed task"));
    await waitingTasks.warm(["example/game#12"]);
    const refreshed = (await compose({waitingTasks})).items;
    expect(refreshed).toEqual([]);
  });

  it("keeps open requests once and explicitly states missing questions and unavailable status", async () => {
    seed("example/game#12"); seed("github:github.com/example/game#12", "second"); seed("example/game#13");
    const view = await compose({ waitingTasks: { read: async () => new Map<string, WaitingTask>([
      ["example/game#12", source("open", "Choose a hull")],
      ["example/game#13", { kind: "unavailable", reason: "Source status could not be checked." }],
    ]) } });
    expect(view.items).toHaveLength(2);
    expect(view.items.find(i => i.title.includes("Choose a hull"))?.why).toBe("Open the issue to see what it needs. In game.");
    expect(view.items.find(i => i.title.includes("unavailable"))?.why).toContain("Source status could not be checked.");
    expect(view.agents.waiting).toBe(2);
  });
});

const FRESH_WINDOW_MS = 30 * 60_000;
const RETRY_WINDOW_MS = 5 * 60_000;
const UNAVAILABLE: WaitingTask = { kind: "unavailable", reason: "Source status could not be checked." };

function countedReader(initial: WaitingTask) {
  const state = { now: 0, calls: 0, task: initial };
  const reader = new WaitingTasks(async () => { state.calls++; return state.task; }, () => state.now);
  return { state, reader };
}

describe("waiting source reads", () => {
  it("extracts only explicit source questions and bounds the summary", () => {
    expect(questionSummary("## Question\n\nShould we use the ring hull?\n\nUnrelated background\n\n## Notes\nOther text")).toBe("Should we use the ring hull?");
    expect(questionSummary("## Blocking condition\n\nApprove the smaller hull export.")).toBe("Approve the smaller hull export.");
    expect(questionSummary("## Deliverable\n\nBuild a scanner.")).toBeNull();
    expect(questionSummary(null)).toBeNull();
    expect(questionSummary("Should the trader use a ring hull?")).toBe("Should the trader use a ring hull?");
    expect(questionSummary("## Question\n\nShould I approve [the export](https://example.test/export)?")).toBe("Should I approve the export?");
    expect(questionSummary("## Question\n\nShould https://example.test/export be approved?")).toBe("Should https://example.test/export be approved?");
    expect(questionSummary("## Question\n\nKeep HULL_LUMA_CALIBRATION unchanged?")).toBe("Keep HULL_LUMA_CALIBRATION unchanged?");
    expect(questionSummary(`## Decision needed\n\n${"Word ".repeat(100)}`)?.length).toBeLessThanOrEqual(300);
  });

  it("reads authoritative status with validated refs and preserves failures as uncertainty", async () => {
    const calls: unknown[] = [];
    const read: Parameters<typeof readWaitingTask>[1] = async ref => {
      calls.push(ref);
      return { type: "issue", state: "open", title: "Choose a hull", labels: [], body: "## Question\n\nShould we use the ring?", html_url: "https://github.com/example/game/issues/12" };
    };
    expect(await readWaitingTask("example/game#12", read)).toEqual({ ...source("open", "Choose a hull", "Should we use the ring?"), body: "## Question\n\nShould we use the ring?" });
    for (const ref of ["bad/repo/extra#12", "example/game#-1", "example/game#12;touch /tmp/no", "example/game#9007199254740993"]) {
      expect((await readWaitingTask(ref, read)).kind).toBe("unavailable");
    }
    expect(calls).toEqual([{ owner: "example", repo: "game", number: 12 }]);
    expect((await readWaitingTask("example/game#12", async () => ({ kind: "not_found", message: "Missing" }))).kind).toBe("unavailable");
    expect((await readWaitingTask("example/game#12", async () => ({ type: "issue", state: "unknown", title: "x", labels: [], body: null, html_url: "https://example.test" }))).kind).toBe("unavailable");
  });

  it("bounds the shared background refresh queue across callers", async () => {
    let active = 0; let maximum = 0;
    const reader = new WaitingTasks(async () => {
      active++; maximum = Math.max(maximum, active);
      await Promise.resolve(); active--;
      return source("open", "Choose a hull");
    });
    const refs = Array.from({length:20}, (_,i) => `example/game#${i+1}`);
    await Promise.all([reader.warm(refs), reader.warm(refs)]);
    expect(maximum).toBeLessThanOrEqual(6);
    expect((await reader.read(refs)).size).toBe(20);
  });

  it("deduplicates concurrent reads, refreshes status and does not retain closure after a failed refresh", async () => {
    const { state, reader } = countedReader(source("open", "Choose a hull"));
    const cold = await reader.read(["example/game#12"]);
    expect(cold.get("example/game#12")?.kind).toBe("unavailable");
    await Promise.all([reader.warm(["example/game#12", "example/game#12"]), reader.warm(["github:github.com/example/game#12"])]);
    expect(state.calls).toBe(1);
    state.task = source("closed", "Choose a hull"); state.now = FRESH_WINDOW_MS + 1;
    await reader.warm(["example/game#12"]);
    expect((await reader.read(["example/game#12"])).get("example/game#12")?.kind).toBe("closed");
    state.task = UNAVAILABLE; state.now += FRESH_WINDOW_MS + 1;
    expect((await reader.read(["example/game#12"])).get("example/game#12")?.kind).toBe("unavailable");
    const broken = new WaitingTasks(async () => { throw new Error("offline"); });
    expect((await broken.read(["example/game#12"])).get("example/game#12")?.kind).toBe("unavailable");
  });

  it("spends one GitHub read per issue per half hour, and retries a failed read after five minutes", async () => {
    const { state, reader } = countedReader(source("open", "Choose a hull"));
    await reader.warm(["example/game#12"]);
    expect(state.calls).toBe(1);
    state.now = FRESH_WINDOW_MS - 1;
    await reader.warm(["example/game#12"]);
    expect(state.calls).toBe(1);
    expect((await reader.read(["example/game#12"])).get("example/game#12")?.kind).toBe("open");
    state.now = FRESH_WINDOW_MS;
    state.task = UNAVAILABLE;
    await reader.warm(["example/game#12"]);
    expect(state.calls).toBe(2);
    state.now += RETRY_WINDOW_MS - 1;
    await reader.warm(["example/game#12"]);
    expect(state.calls).toBe(2);
    state.now += 1;
    await reader.warm(["example/game#12"]);
    expect(state.calls).toBe(3);
  });
});

const REF = "example/game#12";
const ESCALATION: Parameters<typeof rankItems>[0]["subjects"][number] = {
  subjectKey: `state:escalation:default:${REF}`, kind: "state", vocab: "escalation", ref: REF,
  goalId: null, goalWording: null, value: "needs-principal", healthy: false,
  lastResultRef: null, lastRunId: "run-1", lastEndedAt: NOW, expectedBy: null,
};

const issueTask = (body: string | null, labels: string[] = []) => readWaitingTask(REF, async () => ({
  type: "issue", state: "open", title: "Choose a hull", labels, body,
  html_url: "https://github.com/example/game/issues/12",
}));
const nodeBlock = (node: unknown) => `<!-- soma:work-graph-node\n${JSON.stringify(node)}\n-->`;
const escalationCard = (task: WaitingTask) => rankItems({
  now: NOW, subjects: [ESCALATION], ranger: null, areas: [], waitingTasks: new Map([[REF, task]]),
})[0];

describe("waiting card first sentences", () => {
  it.each([".", "?", "!"])("stops at %s followed by a space or the end", end => {
    const sentence = `Choose the hull${end}`;
    for (const paragraph of [sentence, `${sentence} Then choose the scanner.`, `${sentence}\nThen choose the scanner.`]) {
      expect(firstSentence(paragraph)).toEqual({ text: sentence, truncated: false });
    }
  });

  it("keeps punctuation inside words and permits an abbreviation to end the sentence", () => {
    expect(firstSentence("Should example.test use v1.2? Next question.")).toEqual({ text: "Should example.test use v1.2?", truncated: false });
    expect(firstSentence("Use e.g. a ring hull.")).toEqual({ text: "Use e.g.", truncated: false });
    expect(firstSentence("Keep the hull unchanged")).toEqual({ text: "Keep the hull unchanged", truncated: false });
  });

  it("keeps 160 characters and truncates longer sentences at the last word boundary", () => {
    const prefix = "Choose ".repeat(22).trimEnd();
    const sentence = `${prefix} hull?`;
    expect(sentence).toHaveLength(159);
    expect(firstSentence(`${sentence}!`)).toEqual({ text: `${sentence}!`, truncated: false });
    expect(firstSentence(`${prefix} longer hull? More background.`)).toEqual({ text: `${prefix}…`, truncated: true });
    expect(firstSentence(`${sentence} More background without punctuation`)).toEqual({ text: sentence, truncated: false });
    expect(firstSentence(`${prefix} hull with no sentence end`)).toEqual({ text: `${prefix} hull…`, truncated: true });
    expect(firstSentence("x".repeat(161))).toEqual({ text: `${"x".repeat(159)}…`, truncated: true });
  });

  it.each(["decision", "grilling", "escalation"] as const)("shortens the %s why and keeps the whole source question in Look", kind => {
    const sample = "What does a pilot live through between the hit that kills them and the dock they wake up in?";
    const paragraphs = [
      `${sample} Choose the sequence before work continues. Keep PILOT_WAKE unchanged.`,
      `${"Choose ".repeat(30)}the hull? This background stays in Look.`,
      "Choose ".repeat(60),
    ];
    const ref = "example/seelite#12";
    for (const paragraph of paragraphs) {
      const question = questionSummary(`## Question\n\n${paragraph}`);
      const card = rankItems({
        now: NOW, areas: [], conversations: true,
        subjects: kind === "escalation" ? [{ ...ESCALATION, ref }] : [],
        ranger: kind === "escalation" ? null : { current: [], needsYou: [], maps: [{ key: "map", repo: "example/seelite", [kind === "decision" ? "decisions" : "grillings"]: [{ id: "12", title: "Choose the sequence" }] }] },
        waitingTasks: new Map([[ref, source("open", "Choose the sequence", question)]]),
      })[0]!;
      expect(card.why).toBe(paragraph.startsWith(sample) ? `${sample} In seelite.` : `${"Choose ".repeat(22).trimEnd()}…`);
      expect(card.detail.summary).toContain(question!);
      if (kind !== "escalation") expect(card.detail.summary).toBe(question!);
    }
  });
});

describe("waiting cards name the next act", () => {
  it.each(["needs-principal", "overdue"])("omits closed %s escalations when ranking directly", value => {
    expect(rankItems({
      now: NOW, subjects: [{ ...ESCALATION, value }], ranger: null, areas: [],
      waitingTasks: new Map([[REF, source("closed", "Completed task")]]),
    })).toEqual([]);
  });

  it.each([
    ["decision", '"Choose a hull" waits for your go-ahead.', "Approve it so agents can start, or look first to see the plan.", "ranger.approval-needed"],
    ["grilling", 'An agent wants to settle a question with you: "Choose a hull"', "Talk it through with the agent to settle it.", "ranger.discussion-needed"],
  ] as const)("preserves the %s rule title with and without a question", (kind, title, next, code) => {
    for (const question of [null, "Should we use the ring hull?"]) {
      const task = source("open", "Issue title differs", question);
      const cards = rankItems({
        now: NOW, subjects: [], areas: [], conversations: true,
        ranger: { current: [], needsYou: [], maps: [{ key: "map", repo: "example/game", [kind === "decision" ? "decisions" : "grillings"]: [{ id: "12", title: "Choose a hull" }] }] },
        waitingTasks: new Map([[REF, task]]),
      });
      expect(cards[0]?.title).toBe(title);
      expect(cards[0]?.why).toBe(`${question ?? next} In game.`);
      expect(cards[0]?.whyPhrase?.code).toBe(question ? "ranger.question" : code);
    }
  });

  it.each([
    ["needs eye overrides grilling and autonomy", { kind: "grilling", autonomy: "approve", checkpointId: "hull-check" }, ["ranger:needs-eye"], "Your eye is the check: look at the result and approve the close."],
    ["approval with checkpoint", { kind: "build", autonomy: "approve", checkpointId: "hull-check" }, [], "Check the result against hull-check and approve the close."],
    ["approval without checkpoint", { autonomy: "approve" }, [], "Check the result and approve the close."],
    ["grilling overrides autonomy", { kind: "grilling", autonomy: "approve" }, [], "Talk it through with the agent to settle it."],
    ["decision overrides autonomy", { kind: "decision", autonomy: "propose" }, [], "Approve it so agents can start, or look first to see the plan."],
    ["proposal", { autonomy: "propose" }, [], "Read the agent's proposal on the issue and accept or refuse it."],
    ["unknown autonomy", { autonomy: "surprise" }, [], "Open the issue to see what it needs."],
  ] as const)("explains escalation: %s", async (_name, node, labels, next) => {
    const task = await issueTask(nodeBlock(node), [...labels]);
    expect(task).toMatchObject({ labels: [...labels], node });
    const card = escalationCard(task);
    expect(card?.why).toBe(`${next} In game.`);
    expect(card?.whyPhrase?.code).toBe("ranger.question");
    expect(card?.actions.map(actionText)).toEqual(["Look first", "Not now"]);
    expect(card?.actions[0]).toEqual({ id: "detail", role: "primary", wired: true });
    expect(card?.detail.links).toEqual([{ kind: "issue", url: "https://github.com/example/game/issues/12" }]);
    expect(card?.detail.summary).toBe(`${next} Answer on the issue.`);
  });

  it("uses an explicit question before labels, kind and autonomy", async () => {
    const task = await issueTask(`## Question\n\nShould we use the ring hull?\n\n${nodeBlock({ kind: "grilling", autonomy: "approve" })}`, ["ranger:needs-eye"]);
    expect(escalationCard(task)?.why).toBe("Should we use the ring hull? In game.");
  });

  it.each([null, "No metadata", "<!-- soma:work-graph-node {broken} -->", "<!-- soma:work-graph-node {", nodeBlock(null), nodeBlock([]), nodeBlock({ autonomy: 42 })])("falls back safely for missing or invalid metadata: %s", async body => {
    const task = await issueTask(body);
    expect(task).toMatchObject({ labels: [], node: null });
    expect(escalationCard(task)?.why).toBe("Open the issue to see what it needs. In game.");
  });

  it("uses needs-eye even without typed metadata", async () => {
    expect(escalationCard(await issueTask(null, ["ranger:needs-eye"]))?.why).toBe("Your eye is the check: look at the result and approve the close. In game.");
  });

  it("keeps the source status in the why and the fallback act in Look", () => {
    expect(escalationCard(UNAVAILABLE)?.why).toBe("Source status could not be checked. In game.");
    expect(escalationCard(UNAVAILABLE)?.detail.summary).toContain("Source status could not be checked. Open the issue to see what it needs.");
  });
});
