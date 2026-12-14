import { describe, expect, it } from "bun:test";
import { initDatabase } from "../db/init";
import { composeDesk, type DeskOptions } from "../desk/compose";
import { AskRefused, resolveReference } from "../desk/ask-reference";
import { SourceCache, type CommandRunner } from "../desk/sources/command";
import { MIN, NOW, RULES } from "./desk-interrupt-fixture";

describe("a card served by the Desk", () => {
  const desk: DeskOptions = { enabled: true, displayName: "Ada", topN: 5, rangerUrl: "", areas: [], interruptions: RULES, sources: [{ id: "mail", command: ["mail"], everySeconds: 60, timeoutSeconds: 3 }] };
  const runner: CommandRunner = async () => JSON.stringify({ items: [{ kind: "mail", id: "due-1", from: { name: "Supplier", address: "supplier@example.org" }, subject: "Invoice", receivedAt: new Date(NOW - 5 * MIN).toISOString(), unread: true, dueAt: "2030-01-31" }] });

  it("serves a source reference and deadline evidence that resolve at send time", async () => {
    const db = initDatabase(":memory:");
    const view = await composeDesk(db, desk, undefined, { now: NOW, sourceCache: new SourceCache(runner) });
    const served = view.items.find(item => item.key === "mail:due-1");
    expect(served?.conversationSource).toEqual({ kind: "desk-card", key: "mail:due-1", title: served!.title });
    const evidence = served?.deadlineEvidence ?? [];
    expect(evidence).toHaveLength(1);
    expect(evidence[0]).toMatchObject({ kind: "mail", availability: "available" });
    db.close();
    const cards = async (key: string) => view.items.find(item => item.key === key);
    const resolved = await resolveReference({ card: served!.conversationSource!, evidence: evidence.map(link => link.id) }, cards, desk);
    expect(resolved.view.evidence).toEqual(evidence);
    expect(resolved.card.key).toBe("mail:due-1");
    await expect(resolveReference({ card: served!.conversationSource!, evidence: ["not-served"] }, cards, desk)).rejects.toBeInstanceOf(AskRefused);
  });
});
