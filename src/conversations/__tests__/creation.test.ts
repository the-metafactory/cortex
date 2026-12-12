import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { answering, scratchHosts } from "./fixtures/scratch";
import { fixtureOwner, type FixtureOwner } from "./fixtures/owner";
import { CREATABLE_TYPES, CREATION_CATALOG, OWNER_BLOCKERS, type CreatableType } from "../catalog";
import { ConversationCreation, capabilities, ProposeSchema, unavailableHere, type Actor, type CapabilityStatus, type ProposalView } from "../creation";
import { ConversationError, openConversationHost, type ConversationHost } from "../host";
import { CREATION_KIND, GRANT_KIND, type OwnerWriter, type OwnerWriters, type Policy } from "../types";

const LABEL = "ai.meta-factory.cortex.test";
const lane = { provider: "test", model: "m" };
const PRINCIPAL = "local-principal@loopback";
const web: Actor = { principal: PRINCIPAL, transport: "web" };
const discord: Actor = { principal: PRINCIPAL, transport: "discord" };
const { dirs, hosts } = scratchHosts("conversations-creation-");

async function open(dir: string, writers: OwnerWriters = {}): Promise<ConversationHost> {
  const status = await openConversationHost({ dir, stack: "test", label: LABEL, expectedLabel: LABEL, lanes: { local: lane, cloud: lane }, turns: answering(() => "ok") });
  if (status.state !== "ready") throw new Error(status.reason);
  hosts.push(status.host);
  await status.host.attachSources({ resolvers: {}, readbacks: {}, writers });
  return status.host;
}

async function setup(writers: (owner: FixtureOwner) => OwnerWriters = owner => ({ "graph-node": owner.writer, "balance-task": owner.writer, routine: owner.writer, "tana-note": owner.writer }), timeoutMs = 2_000) {
  const owner = fixtureOwner();
  const host = await open(await dirs.make(), writers(owner));
  const creation = new ConversationCreation(host, { timeoutMs });
  const start = async (policy: Policy = "cloud") => (await host.create({ title: "Synthetic proposals", links: [], origin: { kind: "web" }, policy }, PRINCIPAL)).id;
  return { owner, host, creation, start };
}

const node = { repository: "example/synthetic", parent: "1", title: "Synthetic node", checkpoint: "synthetic", body: "From the exchange" };
const refused = async (run: Promise<unknown>, status: ConversationError["status"]): Promise<string> => {
  const error = await run.then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(ConversationError);
  expect((error as ConversationError).status).toBe(status);
  return (error as ConversationError).message;
};
const confirmOf = (view: ProposalView) => ({ revision: view.proposal.revision, digest: view.digest });

describe("creation catalog", () => {
  test("lists every owner-qualified type with ready, blocked or unsupported status and never maps observation rows to a writer", async () => {
    const { creation } = await setup(owner => ({ "graph-node": owner.writer }));
    const types = creation.capabilities();
    const byType = new Map(types.map(t => [t.type, t]));
    expect(types.length).toBeGreaterThan(4);
    expect(CREATABLE_TYPES.every(type => byType.has(type))).toBe(true);
    expect(byType.get("graph-node")).toMatchObject({ row: "O01", status: "ready" });
    expect(byType.get("balance-task")).toMatchObject({ row: "O04", status: "blocked:3030" });
    expect(byType.get("balance-project")).toMatchObject({ row: "O05", status: "blocked:3031" });
    expect(byType.get("flow")).toMatchObject({ row: "O14", status: "blocked:3146" });
    expect(byType.get("routine")?.fixed.map(f => f.value).join(" ")).toContain("Created paused");
    expect(byType.get("routine")?.fields.some(f => /enable|run|resume/i.test(f.name))).toBe(false);
    expect(byType.get("desk-source-card")).toMatchObject({ row: "O22", status: "unsupported" });
    expect(byType.get("settings")).toMatchObject({ row: "O25", status: "unsupported" });
    expect(byType.has("card")).toBe(false);
  });

  test("names each unavailable type's own blocking node from the coverage matrix, never the closed coverage node", () => {
    const expected: Record<CreatableType, CapabilityStatus> = {
      "graph-node": "blocked:3033", "graph-map": "blocked:3034", "graph-ruling": "blocked:3457", "graph-close": "blocked:3457",
      "balance-task": "blocked:3030", "balance-project": "blocked:3031", "balance-inbox-task": "blocked:3032",
      "studio-thread": "blocked:3141", "studio-capture": "blocked:3142", "studio-note": "blocked:3140", "studio-response": "blocked:3138", "studio-close": "blocked:3139",
      flow: "blocked:3146", routine: "blocked:3035", "calendar-event": "blocked:3036", reminder: "blocked:3037",
      "soma-goal": "blocked:3038", "tana-note": "blocked:3039", "desk-note": "blocked:3040", "mail-draft": "blocked:3041",
      "work-brief": "blocked:3160", "work-start": "blocked:3160", "work-cancel": "blocked:3160",
    };
    const listed = capabilities({});
    const statuses = Object.fromEntries(listed.filter(c => c.status !== "unsupported").map(c => [c.type, c.status]));
    expect(statuses).toEqual(expected);
    expect(listed.some(c => c.status === "blocked:2972")).toBe(false);
  });

  test("reports a type with a writer as ready whatever its blocker", () => {
    const owner = fixtureOwner();
    const listed = capabilities({ "studio-note": owner.writer, flow: owner.writer });
    const byType = new Map(listed.map(c => [c.type, c.status]));
    expect(byType.get("studio-note")).toBe("ready");
    expect(byType.get("flow")).toBe("ready");
    expect(byType.get("studio-thread")).toBe("blocked:3141");
  });

  test("every catalog field name is a valid proposal key, and keys that are not lower camel case are refused", () => {
    const names = CREATABLE_TYPES.flatMap(type => CREATION_CATALOG[type].fields.map(f => f.name));
    expect(names).toContain("reviewOn");
    for (const name of names) expect(ProposeSchema.safeParse({ proposalId: randomUUID(), fields: { [name]: "x" } }).success).toBe(true);
    for (const bad of ["ReviewOn", "review_on", "review-on", "1st", ""]) expect(ProposeSchema.safeParse({ proposalId: randomUUID(), fields: { [bad]: "x" } }).success).toBe(false);
  });

  test("the blocker map names a node for exactly the creatable types", () => {
    expect(Object.keys(OWNER_BLOCKERS).sort()).toEqual([...CREATABLE_TYPES].sort());
  });
});

describe("conversation creation proposals", () => {
  test("an edited proposal is confirmed once: equal retries share one operation and result, stale or altered confirmations are refused", async () => {
    const { owner, host, creation, start } = await setup();
    const id = await start();
    const proposalId = randomUUID();
    const first = await creation.propose(id, { proposalId, type: "graph-node", fields: { ...node, title: "Draft" }, entryId: "7" }, web);
    expect(first.view.feedback).toBe("proposed");
    expect(first.view.proposal.revision).toBe(1);
    expect((await creation.propose(id, { proposalId, type: "graph-node", fields: { ...node, title: "Draft" }, entryId: "7" }, web)).duplicate).toBe(true);
    await refused(creation.propose(id, { proposalId, type: "graph-node", fields: node, entryId: "7" }, web), 409);
    const edited = await creation.revise(id, proposalId, { revision: 1, fields: node }, web);
    expect(edited.proposal.revision).toBe(2);
    expect(edited.sentence).toContain("Synthetic node");
    await refused(creation.confirm(id, proposalId, confirmOf(first.view), web), 409);
    await refused(creation.confirm(id, proposalId, { revision: 2, digest: first.view.digest }, web), 409);
    const done = await creation.confirm(id, proposalId, confirmOf(edited), web);
    expect(done.feedback).toBe("created");
    expect(done.operation).toMatchObject({ operationId: `${id}:${proposalId}:2`, state: "created", canonicalId: "fixture-1", url: "fixture://owner/fixture-1", authority: { kind: "confirmation", transport: "web" } });
    const again = await creation.confirm(id, proposalId, confirmOf(edited), web);
    expect(again.operation).toEqual(done.operation);
    expect(owner.effects).toHaveLength(1);
    expect(owner.calls).toHaveLength(1);
    expect(owner.effects[0]?.activation).toBe("none");
    expect(owner.effects[0]?.provenance).toEqual({ conversationId: id, proposalId, revision: 2, operationId: `${id}:${proposalId}:2`, entryId: "7", link: `?desk=conversation&conversation=${id}` });
    await refused(creation.revise(id, proposalId, { revision: 2, fields: { ...node, title: "Changed after" } }, web), 409);
    const { entries } = await host.entries(id, 100, undefined);
    expect(entries.filter(e => e.kind === CREATION_KIND).map(e => e.data)).toEqual([expect.objectContaining({ canonicalId: "fixture-1", entryId: "7", operationId: `${id}:${proposalId}:2` })]);
  });

  test("a card or unclear request asks for type and destination first; unknown and observation-only types are refused, not coerced", async () => {
    const { owner, creation, start } = await setup();
    const id = await start();
    await refused(creation.propose(id, { proposalId: randomUUID(), type: "settings", fields: {} }, web), 409);
    expect(await refused(creation.propose(id, { proposalId: randomUUID(), type: "card", fields: {} }, web), 409)).toContain("not a type in the creation catalog");
    const proposalId = randomUUID();
    const card = await creation.propose(id, { proposalId, intent: "make a card for the workshop", fields: { title: "Workshop exercise" } }, web);
    expect(card.view.feedback).toBe("choose");
    expect(await refused(creation.confirm(id, proposalId, confirmOf(card.view), web), 409)).toContain("Choose what to create");
    await refused(creation.revise(id, proposalId, { revision: 1, type: "desk-source-card" }, web), 409);
    const typed = await creation.revise(id, proposalId, { revision: 1, type: "balance-task" }, web);
    expect(typed).toMatchObject({ feedback: "proposed", missing: ["Area"], proposal: { type: "balance-task", fields: { title: "Workshop exercise" } } });
    expect(await refused(creation.confirm(id, proposalId, confirmOf(typed), web), 400)).toContain("Area");
    const placed = await creation.revise(id, proposalId, { revision: 2, fields: { title: "Workshop exercise", area: "work" } }, web);
    expect((await creation.confirm(id, proposalId, confirmOf(placed), web)).feedback).toBe("created");
    const blocked = await creation.propose(id, { proposalId: randomUUID(), type: "flow", fields: { name: "f", definition: "steps: []" } }, web);
    expect(blocked.view).toMatchObject({ feedback: "unavailable", capability: { status: "blocked:3146" } });
    await refused(creation.confirm(id, blocked.view.proposal.proposalId, confirmOf(blocked.view), web), 409);
    expect(owner.effects).toHaveLength(1);
  });

  test("placement sent through generic proposals is validated before display and confirmation", async () => {
    const { creation, start } = await setup(owner => ({ "work-brief": owner.writer }));
    const id = await start();
    const type = "work-brief";
    for (const placement of ["oops", '{"target":"a","token":"secret"}', '{"target":"a","target":"b"}', '{"target":"a","exclude":["a"]}']) {
      await refused(creation.propose(id, { proposalId: randomUUID(), type, fields: { placement } }, web), 400);
    }
    const { view } = await creation.propose(id, { proposalId: randomUUID(), type, fields: { placement: '{"target":"auto"}' } }, web);
    expect(view.sentence).toContain('{"target":"auto"}');
  });

  test("placement requires fresh confirmation even with standing permission and cannot grant it", async () => {
    const { owner, creation, start } = await setup(fixture => ({ "work-start": fixture.writer }));
    const id = await start();
    const type = "work-start";
    const fields = { node: "example/demo#22" };
    const ordinary = await creation.propose(id, { proposalId: randomUUID(), type, fields }, web);
    await creation.confirm(id, ordinary.view.proposal.proposalId, { ...confirmOf(ordinary.view), grant: { scope: "conversation" } }, web);
    const proposalId = randomUUID();
    const placement = '{"target":"worker-a"}';
    const choice = { proposalId, type, fields: { ...fields, placement } };
    const { view } = await creation.propose(id, choice, web);
    expect(view.sentence).toContain(placement);
    expect(view.feedback).toBe("proposed");
    expect(owner.effects).toHaveLength(1);
    await refused(creation.confirm(id, proposalId, confirmOf(ordinary.view), web), 409);
    const confirmed = await creation.confirm(id, proposalId, { ...confirmOf(view), grant: { scope: "global" } }, web);
    expect(confirmed.operation?.authority?.kind).toBe("confirmation");
    expect(confirmed.proposal.grantNotice).toContain("not granted");
    expect((await creation.grants(PRINCIPAL)).length).toBe(1);
    expect((await creation.propose(id, choice, web)).duplicate).toBe(true);
    await refused(creation.propose(id, { ...choice, fields }, web), 409);
    expect(owner.effects).toHaveLength(2);
  });

  test("standing permission defaults to this conversation and type, a global grant is explicit, and revoking keeps history and created objects", async () => {
    const { owner, host, creation, start } = await setup();
    const here = await start();
    const there = await start();
    const first = await creation.propose(here, { proposalId: randomUUID(), type: "graph-node", fields: node }, web);
    await creation.confirm(here, first.view.proposal.proposalId, { ...confirmOf(first.view), grant: { scope: "conversation" } }, web);
    const [grant] = await creation.grants(PRINCIPAL);
    expect(grant).toMatchObject({ type: "graph-node", scope: "conversation", conversationId: here });
    const auto = await creation.propose(here, { proposalId: randomUUID(), type: "graph-node", fields: { ...node, title: "Second" } }, web);
    expect(auto.view.operation).toMatchObject({ state: "created", authority: { kind: "grant", scope: "conversation", grantId: grant?.grantId } });
    const otherType = await creation.propose(here, { proposalId: randomUUID(), type: "balance-task", fields: { area: "work", title: "Task" } }, web);
    expect(otherType.view.feedback).toBe("proposed");
    const elsewhere = await creation.propose(there, { proposalId: randomUUID(), type: "graph-node", fields: node }, web);
    expect(elsewhere.view.feedback).toBe("proposed");
    await creation.confirm(there, elsewhere.view.proposal.proposalId, { ...confirmOf(elsewhere.view), grant: { scope: "global" } }, web);
    const third = await start();
    expect((await creation.propose(third, { proposalId: randomUUID(), type: "graph-node", fields: node }, web)).view.feedback).toBe("created");
    for (const g of await creation.grants(PRINCIPAL)) await creation.revoke(g.grantId, web);
    const after = await creation.propose(third, { proposalId: randomUUID(), type: "graph-node", fields: node }, web);
    expect(after.view.feedback).toBe("proposed");
    const grants = await creation.grants(PRINCIPAL);
    expect(grants).toHaveLength(2);
    expect(grants.every(g => g.revokedAt)).toBe(true);
    expect((await creation.list(here, web)).proposals.filter(p => p.feedback === "created")).toHaveLength(2);
    expect(owner.effects).toHaveLength(4);
    const kinds = (await host.entries(here, 100, undefined)).entries.filter(e => e.kind === GRANT_KIND).map(e => (e.data as { action: string }).action);
    expect(kinds).toEqual(["granted", "revoked"]);
  });

  test("a grant belongs to the principal who gave it, and a refused confirmation grants nothing", async () => {
    const { owner, host, creation, start } = await setup();
    const mine = await start();
    const first = (await creation.propose(mine, { proposalId: randomUUID(), type: "graph-node", fields: node }, web)).view;
    await creation.confirm(mine, first.proposal.proposalId, { ...confirmOf(first), grant: { scope: "global" } }, web);
    const otherPrincipal = "second-principal@example.invalid";
    const theirs = (await host.create({ title: "Other principal", links: [], origin: { kind: "web" }, policy: "cloud" }, otherPrincipal)).id;
    const other: Actor = { principal: otherPrincipal, transport: "web" };
    expect((await creation.propose(theirs, { proposalId: randomUUID(), type: "graph-node", fields: node }, other)).view.feedback).toBe("proposed");
    expect(await creation.grants(otherPrincipal)).toEqual([]);
    const [grant] = await creation.grants(PRINCIPAL);
    await refused(creation.revoke(grant?.grantId ?? "", other), 404);
    owner.mode = "fail";
    const failing = (await creation.propose(mine, { proposalId: randomUUID(), type: "balance-task", fields: { area: "a", title: "t" } }, web)).view;
    expect((await creation.confirm(mine, failing.proposal.proposalId, { ...confirmOf(failing), grant: { scope: "conversation" } }, web)).feedback).toBe("failed");
    expect((await creation.grants(PRINCIPAL)).map(g => g.type)).toEqual(["graph-node"]);
    expect(owner.effects).toHaveLength(1);
  });

  test("a revoked grant is rechecked before execution", async () => {
    const { owner, creation, start } = await setup();
    const id = await start();
    const first = await creation.propose(id, { proposalId: randomUUID(), type: "routine", fields: { name: "r", target: "t", schedule: "daily", timezone: "Europe/Zurich" } }, web);
    await creation.confirm(id, first.view.proposal.proposalId, { ...confirmOf(first.view), grant: { scope: "conversation" } }, web);
    const [grant] = await creation.grants(PRINCIPAL);
    if (!grant) throw new Error("no grant");
    await creation.revoke(grant.grantId, web);
    const next = await creation.propose(id, { proposalId: randomUUID(), type: "routine", fields: { name: "r2", target: "t", schedule: "daily", timezone: "Europe/Zurich" } }, web);
    expect(next.view.feedback).toBe("proposed");
    expect(owner.effects).toHaveLength(1);
  });

  test("a timeout or lost answer stays uncertain, is never retried blindly, and Check settles it from the owner's readback", async () => {
    const { owner, creation, start } = await setup(undefined, 50);
    const id = await start();
    owner.mode = "hang";
    const proposal = (await creation.propose(id, { proposalId: randomUUID(), type: "graph-node", fields: node }, web)).view;
    const timed = await creation.confirm(id, proposal.proposal.proposalId, confirmOf(proposal), web);
    expect(timed.feedback).toBe("uncertain");
    expect(timed.operation?.history.at(-1)?.detail).toContain("did not answer");
    owner.mode = "create";
    expect((await creation.confirm(id, proposal.proposal.proposalId, confirmOf(proposal), web)).feedback).toBe("uncertain");
    expect(owner.calls).toHaveLength(1);
    await refused(creation.revise(id, proposal.proposal.proposalId, { revision: 1, fields: { ...node, title: "x" } }, web), 409);
    const checked = await creation.check(id, proposal.proposal.proposalId, web);
    expect(checked).toMatchObject({ feedback: "created", operation: { canonicalId: "fixture-1" } });
    expect(owner.effects).toHaveLength(1);

    owner.mode = "lose-answer";
    const lost = (await creation.propose(id, { proposalId: randomUUID(), type: "graph-node", fields: node }, web)).view;
    expect((await creation.confirm(id, lost.proposal.proposalId, confirmOf(lost), web)).feedback).toBe("uncertain");
    owner.objects.clear();
    const gone = await creation.check(id, lost.proposal.proposalId, web);
    expect(gone.feedback).toBe("failed");
    owner.mode = "create";
    const retry = await creation.revise(id, lost.proposal.proposalId, { revision: 1, fields: node }, web);
    expect(retry.proposal.revision).toBe(2);
    const created = await creation.confirm(id, lost.proposal.proposalId, confirmOf(retry), web);
    expect(created).toMatchObject({ feedback: "created", earlier: [expect.objectContaining({ revision: 1, state: "failed" })] });

    owner.mode = "no-id";
    const blank = (await creation.propose(id, { proposalId: randomUUID(), type: "graph-node", fields: node }, web)).view;
    expect((await creation.confirm(id, blank.proposal.proposalId, confirmOf(blank), web)).feedback).toBe("uncertain");
  });

  test("feedback distinguishes accepted, failed and created", async () => {
    const { owner, creation, start } = await setup();
    const id = await start();
    owner.mode = "accept";
    const queued = (await creation.propose(id, { proposalId: randomUUID(), type: "graph-node", fields: node }, web)).view;
    expect((await creation.confirm(id, queued.proposal.proposalId, confirmOf(queued), web)).feedback).toBe("accepted");
    expect((await creation.check(id, queued.proposal.proposalId, web)).feedback).toBe("accepted");
    owner.objects.set(`${id}:${queued.proposal.proposalId}:1`, "fixture-late");
    expect((await creation.check(id, queued.proposal.proposalId, web)).operation?.canonicalId).toBe("fixture-late");
    owner.mode = "fail";
    const refusedByOwner = (await creation.propose(id, { proposalId: randomUUID(), type: "graph-node", fields: node }, web)).view;
    const failed = await creation.confirm(id, refusedByOwner.proposal.proposalId, confirmOf(refusedByOwner), web);
    expect(failed).toMatchObject({ feedback: "failed", operation: { history: expect.arrayContaining([expect.objectContaining({ detail: "The fixture owner refused this payload." })]) } });
  });

  test("identity, interface and strictest-policy gates apply to every proposal, confirmation and revocation", async () => {
    const { owner, host, creation, start } = await setup();
    const id = await start();
    const other: Actor = { principal: "someone-else@example.invalid", transport: "web" };
    await refused(creation.propose(id, { proposalId: randomUUID(), type: "graph-node", fields: node }, other), 403);
    const view = (await creation.propose(id, { proposalId: randomUUID(), type: "graph-node", fields: node }, discord)).view;
    await refused(creation.list(id, other), 403);
    await refused(creation.confirm(id, view.proposal.proposalId, confirmOf(view), other), 403);
    expect((await creation.confirm(id, view.proposal.proposalId, { ...confirmOf(view), grant: { scope: "conversation" } }, discord)).operation?.authority).toEqual({ kind: "confirmation", transport: "discord" });
    const [grant] = await creation.grants(PRINCIPAL);
    if (!grant) throw new Error("no grant");
    await refused(creation.revoke(grant.grantId, other), 404);

    const local = await start("local");
    await refused(creation.propose(local, { proposalId: randomUUID(), type: "balance-task", fields: { area: "a", title: "t" } }, discord), 403);
    const leaving = (await creation.propose(local, { proposalId: randomUUID(), type: "tana-note", fields: { text: "private" } }, web)).view;
    expect(leaving.refusal).toContain("local-only");
    await refused(creation.confirm(local, leaving.proposal.proposalId, confirmOf(leaving), web), 403);
    const staying = (await creation.propose(local, { proposalId: randomUUID(), type: "balance-task", fields: { area: "a", title: "t" } }, web)).view;
    await refused(creation.confirm(local, staying.proposal.proposalId, confirmOf(staying), discord), 403);
    expect((await creation.confirm(local, staying.proposal.proposalId, confirmOf(staying), web)).feedback).toBe("created");

    await host.organize(id, { state: "archived" });
    await refused(creation.propose(id, { proposalId: randomUUID(), type: "graph-node", fields: node }, web), 409);
    expect(owner.effects).toHaveLength(2);
  });
});

describe("owner suggestions at propose", () => {
  const withSuggest = (owner: FixtureOwner, suggest: NonNullable<OwnerWriter["suggest"]>): OwnerWriters => ({ "studio-capture": { ...owner.writer, suggest } });
  const capture = (creation: ConversationCreation, id: string, fields: Record<string, string>) =>
    creation.propose(id, { proposalId: randomUUID(), type: "studio-capture", fields }, web);

  test("asks once before revision 1 when the destination is absent, merges known fields, and revise never asks again", async () => {
    const asked: { fields: Record<string, string>; policy: Policy }[] = [];
    const { creation, start } = await setup(owner => withSuggest(owner, (fields, context) => {
      asked.push({ fields, policy: context.policy });
      return Promise.resolve({ fields: { thread: "alpha", unknown: "x" }, reason: "It is about alpha." });
    }));
    const id = await start("local");
    const body = { proposalId: randomUUID(), type: "studio-capture", fields: { text: "A thought", thread: " " } };
    const { view } = await creation.propose(id, body, web);
    expect(view.proposal).toMatchObject({ revision: 1, fields: { text: "A thought", thread: "alpha" }, suggestion: "It is about alpha." });
    expect(view.sentence).toBe("Create a studio capture “A thought” in thread alpha.");
    expect(asked).toEqual([{ fields: { text: "A thought" }, policy: "local" }]);
    expect((await creation.propose(id, body, web)).duplicate).toBe(true);
    const cleared = await creation.revise(id, view.proposal.proposalId, { revision: 1, fields: { text: "A thought", thread: "" } }, web);
    expect(cleared.proposal.fields.thread).toBe("");
    expect(cleared.proposal.suggestion).toBeUndefined();
    expect(asked).toHaveLength(1);
  });

  test("an edit that keeps the destination keeps the filer's reason; changing the thread drops it", async () => {
    const { creation, start } = await setup(owner => withSuggest(owner, () => Promise.resolve({ fields: { thread: "alpha" }, reason: "It is about alpha." })));
    const id = await start();
    const { view } = await capture(creation, id, { text: "A thought" });
    const edited = await creation.revise(id, view.proposal.proposalId, { revision: 1, fields: { text: "A sharper thought", thread: "alpha" } }, web);
    expect(edited.proposal.suggestion).toBe("It is about alpha.");
    const moved = await creation.revise(id, view.proposal.proposalId, { revision: 2, fields: { text: "A sharper thought", thread: "beta" } }, web);
    expect(moved.proposal.suggestion).toBeUndefined();
  });

  test("a given destination, a throw, null or an empty reason leave the fields as proposed with no suggestion", async () => {
    let calls = 0;
    const answers = [() => Promise.reject(new Error("filer down")), () => Promise.resolve(null), () => Promise.resolve({ fields: { thread: "alpha" }, reason: " " })];
    const { creation, start } = await setup(owner => withSuggest(owner, () => answers[calls++]?.() ?? Promise.resolve(null)));
    const id = await start();
    const given = await capture(creation, id, { text: "Given", thread: "beta" });
    expect(given.view.proposal.fields).toEqual({ text: "Given", thread: "beta" });
    expect(calls).toBe(0);
    for (const text of ["Thrown", "Null", "Blank"]) {
      const { view } = await capture(creation, id, { text });
      expect(view.proposal.fields).toEqual({ text });
      expect(view.proposal.suggestion).toBeUndefined();
    }
    expect(calls).toBe(3);
  });
});

describe("operation journal recovery", () => {
  test("a running operation is reconciled through owner readback when the owner attaches, before new input or confirmation", async () => {
    const dir = await dirs.make();
    const owner = fixtureOwner();
    const first = await open(dir);
    const id = (await first.create({ title: "Crash", links: [], origin: { kind: "web" }, policy: "cloud" }, PRINCIPAL)).id;
    const lost = await first.propose(id, "p-lost", 1, "graph-node", "d");
    const found = await first.propose(id, "p-found", 1, "graph-node", "d");
    for (const op of [lost, found]) { await first.transition(op.operationId, "confirmed"); await first.transition(op.operationId, "running"); }
    owner.objects.set(found.operationId, "fixture-recovered");
    await first.close();
    hosts.splice(hosts.indexOf(first), 1);
    const status = await openConversationHost({ dir, stack: "test", label: LABEL, expectedLabel: LABEL, lanes: { cloud: lane }, turns: answering(() => "ok") });
    if (status.state !== "ready") throw new Error(status.reason);
    hosts.push(status.host);
    expect((await status.host.operations(id)).map(o => o.state).sort()).toEqual(["uncertain", "uncertain"]);
    const reconciled = await status.host.attachSources({ resolvers: {}, readbacks: {}, writers: { "graph-node": owner.writer } });
    expect(reconciled.sort()).toEqual([found.operationId, lost.operationId].sort());
    const states = Object.fromEntries((await status.host.operations(id)).map(o => [o.proposalId, o]));
    expect(states["p-found"]).toMatchObject({ state: "created", canonicalId: "fixture-recovered" });
    expect(states["p-lost"]?.state).toBe("uncertain");
    expect(owner.calls).toHaveLength(0);
  });
});

describe("refusal texts", () => {
  test("an unavailable type is refused with one period before Nothing was created, for every creatable type without a writer", async () => {
    const { owner, creation, start } = await setup(() => ({}));
    const id = await start();
    const texts = await Promise.all(CREATABLE_TYPES.map(async type => {
      const { view } = await creation.propose(id, { proposalId: randomUUID(), type, fields: {} }, web);
      return refused(creation.confirm(id, view.proposal.proposalId, confirmOf(view), web), 409);
    }));
    expect(texts).toHaveLength(CREATABLE_TYPES.length);
    for (const text of texts) {
      expect(text).toMatch(/ is unavailable here: .+[^.]\. Nothing was created\.$/);
      expect(text).not.toContain("..");
    }
    expect(texts[CREATABLE_TYPES.indexOf("flow")]).toBe("Flow is unavailable here: No Pulse writer is connected on this stack yet. Nothing was created.");
    expect(texts[CREATABLE_TYPES.indexOf("balance-task")]).toBe("Balance task is unavailable here: No Balance writer is connected on this stack yet. Nothing was created.");
    expect(owner.calls).toHaveLength(0);
  });

  test("a reason the source supplies for a type it withholds replaces the generic sentence in the catalog and the refusal; other types keep theirs", async () => {
    const { owner, host, creation, start } = await setup(() => ({}));
    const reason = "Notes go to the note writer set up on this stack, so the Desk does not keep them itself.";
    await host.attachSources({ resolvers: {}, readbacks: {}, writers: {}, withheld: { "desk-note": reason } });
    const byType = new Map(creation.capabilities().map(t => [t.type, t]));
    expect(byType.get("desk-note")).toMatchObject({ status: `blocked:${OWNER_BLOCKERS["desk-note"]}`, reason });
    expect(byType.get("tana-note")?.reason).toBe("No Tana writer is connected on this stack yet.");
    const id = await start();
    const { view } = await creation.propose(id, { proposalId: randomUUID(), type: "desk-note", fields: { text: "Synthetic note" } }, web);
    expect(view.capability?.reason).toBe(reason);
    expect(await refused(creation.confirm(id, view.proposal.proposalId, confirmOf(view), web), 409)).toBe(`Keep-in-mind note is unavailable here: ${reason.slice(0, -1)}. Nothing was created.`);
    expect(owner.calls).toHaveLength(0);
  });

  test("a withheld reason never wins over a connected writer", async () => {
    const { owner, host, creation } = await setup(() => ({}));
    await host.attachSources({ resolvers: {}, readbacks: {}, writers: { "desk-note": owner.writer }, withheld: { "desk-note": "Off." } });
    const desk = creation.capabilities().find(t => t.type === "desk-note");
    expect(desk?.status).toBe("ready");
    expect(desk?.reason).toBeUndefined();
  });

  test("a capability without a reason falls back to its status with one period", () => {
    const capability = { type: "flow", row: "O14", label: "Flow", owner: "Pulse", status: "blocked:3146" as const, fields: [], fixed: [] };
    expect(unavailableHere(capability)).toBe("Flow is unavailable here: blocked:3146. Nothing was created.");
  });

  test("catalog, egress, archived, stale and digest refusals contain no double period", async () => {
    const { host, creation, start } = await setup();
    const id = await start();
    const texts: string[] = [];
    for (const type of ["settings", "desk-source-card", "ranger-job", "card"]) texts.push(await refused(creation.propose(id, { proposalId: randomUUID(), type, fields: {} }, web), 409));
    const proposalId = randomUUID();
    const first = (await creation.propose(id, { proposalId, type: "graph-node", fields: node }, web)).view;
    const edited = await creation.revise(id, proposalId, { revision: 1, fields: { ...node, title: "Edited" } }, web);
    texts.push(await refused(creation.confirm(id, proposalId, confirmOf(first), web), 409));
    texts.push(await refused(creation.confirm(id, proposalId, { revision: edited.proposal.revision, digest: first.digest }, web), 409));
    const local = await start("local");
    const leaving = (await creation.propose(local, { proposalId: randomUUID(), type: "tana-note", fields: { text: "private" } }, web)).view;
    texts.push(await refused(creation.confirm(local, leaving.proposal.proposalId, confirmOf(leaving), web), 403));
    await host.organize(id, { state: "archived" });
    texts.push(await refused(creation.propose(id, { proposalId: randomUUID(), type: "graph-node", fields: node }, web), 409));
    expect(texts).toHaveLength(8);
    for (const text of texts) expect(text).not.toContain("..");
  });
});
