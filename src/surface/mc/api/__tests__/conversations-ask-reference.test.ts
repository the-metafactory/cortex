import { describe, expect, test } from "bun:test";
import { openConversationHost, type HostStatus } from "../../../../conversations/host";
import { answering, scratchHosts } from "../../../../conversations/__tests__/fixtures/scratch";
import type { DeskItem } from "../../../../desk-api";
import { handleConversations } from "../conversations";
import { buildAllowedHostnames, type MutationGuardContext } from "../mutation-guard";
import { initDatabase } from "../../db/init";
import { HandledLedger } from "../../desk/actions";

const LABEL = "ai.meta-factory.cortex.fixture";
const { dirs, hosts } = scratchHosts("conversations-ask-reference-");

const guard = (): MutationGuardContext => ({ isLoopback: true, allowedHostnames: buildAllowedHostnames("127.0.0.1"), listenPort: 8767, principals: new Set() });
const desk = (areas: string[]) => ({ enabled: true, displayName: "", topN: 5, rangerUrl: "", sources: [], areas: areas.map(id => ({ id, label: id, color: "", repos: [], goals: [], policy: "local" as const })) });
const EVIDENCE_ID = "e1f0a2b3c4d5e6f7";
const card = (patch: Partial<DeskItem> = {}): DeskItem => ({
  key: "mail:synthetic-1", kind: "mail", source: "synthetic", area: "lab", urgency: "today", title: "Synthetic supplier wrote: invoice", why: "Synthetic reason.", score: 1, actions: [],
  dueAt: "2030-01-31", dueFrom: "classifier",
  detail: { summary: "Synthetic summary", history: [], refs: [], links: [] },
  conversationSource: { kind: "desk-card", key: "mail:synthetic-1", title: "Synthetic supplier wrote: invoice" },
  deadlineEvidence: [{ id: EVIDENCE_ID, kind: "mail", title: "Synthetic invoice mail", availability: "available" }],
  ...patch,
});

interface Setup { status: HostStatus; prompts: string[] }
async function open(lanes: { local?: { provider: string; model: string } }): Promise<Setup> {
  const prompts: string[] = [];
  const status = await openConversationHost({ dir: await dirs.make(), stack: "api", label: LABEL, expectedLabel: LABEL, lanes, turns: answering(request => { prompts.push(request.prompt); return "Synthetic answer"; }) });
  if (status.state === "ready") hosts.push(status.host);
  return { status, prompts };
}

const LOCAL = { local: { provider: "test", model: "m" } };
const REFERENCE = { card: { kind: "desk-card", key: "mail:synthetic-1", title: "Synthetic supplier wrote: invoice" }, evidence: [EVIDENCE_ID] };
let counter = 0;
const startId = (): string => `6f1d1c6e-3b0a-4c39-9d43-2a7f3e3c0${String(++counter).padStart(3, "0")}`;

async function ask(setup: Setup, body: object, options: { items?: DeskItem[]; areas?: string[] } = {}): Promise<Response> {
  const items = options.items ?? [card()];
  const path = "/api/conversations/asks";
  return handleConversations(
    new Request(`http://127.0.0.1:8767${path}`, { method: "POST", headers: { host: "127.0.0.1:8767", "content-type": "application/json" }, body: JSON.stringify({ startId: startId(), text: "Why is this due?", ...body }) }),
    new URL(`http://127.0.0.1:8767${path}`), guard(), () => setup.status,
    { db: initDatabase(":memory:"), runtime: { options: desk(options.areas ?? ["lab"]), ledger: new HandledLedger() }, cards: async key => items.find(item => item.key === key) },
  );
}

async function expectRefused(setup: Setup, response: Response, status: number, reason: string): Promise<void> {
  expect(response.status).toBe(status);
  const body = await response.json() as { ok: boolean; error: string; refusal: { reason: string; card: { key: string }; evidence: string[] } };
  expect(body.ok).toBe(false);
  expect(body.refusal).toMatchObject({ reason, card: { key: "mail:synthetic-1" }, evidence: [EVIDENCE_ID] });
  expect(body.error.length).toBeGreaterThan(0);
  if (setup.status.state !== "ready") throw new Error("host not ready");
  expect(await setup.status.host.list()).toEqual([]);
  expect(setup.prompts).toEqual([]);
}

describe("an ask that carries a Desk card reference", () => {
  test("reaches local processing with the card and its deadline evidence, and the response names both", async () => {
    const setup = await open(LOCAL);
    const response = await ask(setup, { reference: REFERENCE, localOnly: true });
    expect(response.status).toBe(201);
    const body = await response.json() as { conversation: { id: string; policy: string; origin: { ref: string } }; reference: unknown };
    expect(body.conversation).toMatchObject({ policy: "local", origin: { kind: "web", ref: "desk-card:mail:synthetic-1" } });
    expect(body.reference).toEqual({ card: REFERENCE.card, evidence: [{ id: EVIDENCE_ID, kind: "mail", title: "Synthetic invoice mail", availability: "available" }] });
    if (setup.status.state !== "ready") throw new Error("host not ready");
    await setup.status.host.waitForIdle(body.conversation.id);
    expect(setup.prompts).toHaveLength(1);
    expect(setup.prompts[0]).toContain("Why is this due?");
    expect(setup.prompts[0]).toContain("Synthetic supplier wrote: invoice");
    expect(setup.prompts[0]).toContain("Synthetic invoice mail");
    expect(setup.prompts[0]).toContain("2030-01-31");
  });

  test("the same question without a reference carries none", async () => {
    const setup = await open(LOCAL);
    const response = await ask(setup, {});
    expect(response.status).toBe(201);
    const body = await response.json() as { conversation: { id: string; origin: { ref: string } }; reference?: unknown };
    expect(body.reference).toBeUndefined();
    expect(body.conversation.origin.ref).toBe("desk-ask");
    if (setup.status.state !== "ready") throw new Error("host not ready");
    await setup.status.host.waitForIdle(body.conversation.id);
    expect(setup.prompts).toHaveLength(1);
    expect(setup.prompts[0]).not.toContain("Synthetic supplier wrote: invoice");
    expect(setup.prompts[0]).not.toContain("Attached Desk card");
  });

  test("refuses revoked evidence with a typed reason and forwards nothing", async () => {
    const setup = await open(LOCAL);
    const revoked = card({ deadlineEvidence: [{ id: EVIDENCE_ID, kind: "mail", title: "Synthetic invoice mail", availability: "revoked" }] });
    await expectRefused(setup, await ask(setup, { reference: REFERENCE, localOnly: true }, { items: [revoked] }), 409, "evidence-revoked");
  });

  test("refuses a card whose area is no longer configured as revoked", async () => {
    const setup = await open(LOCAL);
    await expectRefused(setup, await ask(setup, { reference: REFERENCE, localOnly: true }, { areas: ["elsewhere"] }), 409, "evidence-revoked");
  });

  test("refuses missing evidence, a missing card and never substitutes another card", async () => {
    const setup = await open(LOCAL);
    const without = card({ deadlineEvidence: [] });
    await expectRefused(setup, await ask(setup, { reference: REFERENCE, localOnly: true }, { items: [without] }), 409, "evidence-missing");
    const other = card({ key: "mail:synthetic-2", conversationSource: { kind: "desk-card", key: "mail:synthetic-2", title: "Another card" } });
    await expectRefused(setup, await ask(setup, { reference: REFERENCE, localOnly: true }, { items: [other] }), 409, "evidence-missing");
  });

  test("refuses when local processing is unavailable and never falls back to cloud", async () => {
    const setup = await open({});
    await expectRefused(setup, await ask(setup, { reference: REFERENCE, localOnly: true }), 503, "local-unavailable");
    const cloud = await open({ cloud: { provider: "test", model: "m" } } as never);
    await expectRefused(cloud, await ask(cloud, { reference: REFERENCE, localOnly: true }), 503, "local-unavailable");
  });

  test("checks availability when the question is sent, not when the reference was attached", async () => {
    const setup = await open(LOCAL);
    const first = await ask(setup, { reference: REFERENCE, localOnly: true });
    expect(first.status).toBe(201);
    const later = await ask(setup, { reference: REFERENCE, localOnly: true }, { items: [] });
    expect(later.status).toBe(409);
    expect((await later.json() as { refusal: { reason: string } }).refusal.reason).toBe("evidence-missing");
  });

  test("rejects a reference that is not explicitly local-only instead of dropping either", async () => {
    const setup = await open(LOCAL);
    expect((await ask(setup, { reference: REFERENCE })).status).toBe(400);
    expect((await ask(setup, { reference: { ...REFERENCE, extra: true }, localOnly: true })).status).toBe(400);
    expect((await ask(setup, { localOnly: false })).status).toBe(400);
  });
});
