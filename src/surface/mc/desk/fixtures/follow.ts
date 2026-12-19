import { expect } from "bun:test";
import { join } from "node:path";
import { openConversationHost } from "../../../../conversations/host";
import { answering, scratchHosts } from "../../../../conversations/__tests__/fixtures/scratch";
import type { DeskView, FollowPreview, FollowReceipt } from "../../../../desk-api";
import { DEFAULT_CONFIG } from "../../config";
import { initDatabase } from "../../db/init";
import { addNote, closeNote } from "../notes";
import { loadMeta } from "../my-day";
import { startServer } from "../../server";

const { dirs, hosts } = scratchHosts("desk-follow-");

export async function followFixture(startAt = Date.now()) {
  const root = await dirs.make();
  const label = "ai.meta-factory.cortex.fixture";
  const status = await openConversationHost({ dir: root, stack: "api", label, expectedLabel: label, lanes: { local: { provider: "test", model: "fixture" } }, turns: answering(() => "Local reply") });
  if (status.state !== "ready") throw new Error("Test host failed");
  hosts.push(status.host);
  let now = startAt;
  const principal = "owner@example.invalid";
  function start() {
    const db = initDatabase(join(root, "mc.db"));
    const server = startServer({ ...DEFAULT_CONFIG, port: 0, governance: { principals: [principal], localPrincipal: principal } }, db, {
      conversations: () => status, deskNow: () => now,
      desk: { enabled: true, displayName: "", topN: 5, rangerUrl: "", areas: [], sources: [] },
    });
    return { db, base: `http://127.0.0.1:${server.port}`, stop() { server.stop(true); db.close(); } };
  }
  let service = start();
  const note = addNote(service.db, "reminder", "Check the print proof", now - 500, now - 1000);
  const desk = await (await fetch(service.base + "/api/desk")).json() as DeskView;
  const card = desk.items.find(item => item.key === `reminder:${note.id}`);
  expect(card?.deadlineEvidence?.[0]?.availability).toBe("available");
  const ask = await fetch(service.base + "/api/conversations/asks", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "Why now?", startId: crypto.randomUUID(), localOnly: true, reference: { card: card?.conversationSource, evidence: card?.deadlineEvidence?.map(link => link.id) } }),
  });
  expect(ask.status).toBe(201);
  const { conversation } = await ask.json() as { conversation: { id: string } };
  await status.host.waitForIdle(conversation.id);
  const input = { conversationId: conversation.id, checkAt: now + 60_000 };
  const call = (body?: unknown, id = crypto.randomUUID(), headers: Record<string, string> = {}) => fetch(service.base + "/api/desk/follow", {
    method: body ? "POST" : "GET", headers: { "content-type": "application/json", "X-Request-Id": id, ...headers }, body: JSON.stringify(body),
  });
  const preview = await call(input);
  expect(preview.status).toBe(200);
  const { preview: proposal } = await preview.json() as { preview: FollowPreview };
  expect(proposal).toMatchObject({ title: note.text, authority: "my-day", destination: "inbox", existing: false });
  expect(loadMeta(service.db).inbox).toHaveLength(0);
  const receipts = async () => ((await (await call()).json()) as { receipts: FollowReceipt[] }).receipts;
  expect(await receipts()).toEqual([]);
  return {
    base: () => service.base, now: () => now, call, receipts, confirm: { ...input, version: proposal.version }, db: () => service.db,
    close: () => closeNote(service.db, note.id, now), advance: (ms: number) => { now += ms; },
    restart() { service.stop(); service = start(); }, stop() { service.stop(); },
  };
}
