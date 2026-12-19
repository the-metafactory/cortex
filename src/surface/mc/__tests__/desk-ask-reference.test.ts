import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { initDatabase } from "../db/init";
import { saveClassification } from "../desk/classify";
import { composeDesk, type DeskOptions } from "../desk/compose";
import { verifyDeadlineMail } from "../desk/evidence-owner";
import { withAskReference, resolveReference } from "../desk/ask-reference";
import { SourceCache, type CommandRunner } from "../desk/sources/command";
import { MIN, NOW, RULES } from "./desk-interrupt-fixture";

describe("a card served by the Desk", () => {
  const base: DeskOptions = { enabled: true, displayName: "Ada", topN: 5, rangerUrl: "", areas: [], interruptions: RULES, sources: [{ id: "mail", command: ["mail"], everySeconds: 60, timeoutSeconds: 3 }] };
  const runner = (account: string): CommandRunner => async () => JSON.stringify({ items: [{ kind: "mail", account, id: "due-1", from: { name: "Supplier", address: "supplier@example.org" }, subject: "Invoice", receivedAt: new Date(NOW - 5 * MIN).toISOString(), unread: true, dueAt: "2030-01-31" }] });

  it("checks current access even when the source reading is cached and binds the account", async () => {
    const db = initDatabase(":memory:");
    const dir = mkdtempSync(join(tmpdir(), "evidence-owner-"));
    const state = join(dir, "availability");
    const owner = `const { action, account, messageId } = await Bun.stdin.json();
      if (action !== "availability" || messageId !== "due-1") process.exit(1);
      const status = await Bun.file(Bun.argv.at(-1)).text();
      console.log(JSON.stringify({account: status === "wrong" ? "other" : account, messageId, status: status === "wrong" ? "available" : status}));`;
    const desk = { ...base, sources: base.sources.map(source => ({ ...source, availability: [process.execPath, "-e", owner, state] })) };
    const sourceCache = new SourceCache(runner("sample"));
    const cards = async (key: string) => (await composeDesk(db, desk, undefined, { now: NOW, sourceCache })).items.find(item => item.key === key);
    try {
      writeFileSync(state, "available");
      const served = await cards("mail:due-1");
      const evidence = served!.deadlineEvidence!;
      expect(evidence).toMatchObject([{ kind: "mail", availability: "available" }]);
      const reference = { card: served!.conversationSource!, evidence: evidence.map(link => link.id) };
      expect((await resolveReference(reference, cards, desk)).view.evidence).toEqual(evidence);
      const queued = withAskReference(served!);
      await verifyDeadlineMail([queued], desk.sources, sourceCache.cached(), NOW, undefined, AbortSignal.abort());
      expect(queued.deadlineEvidence?.[0]?.availability).toBe("unverified");
      const queuedIds = queued.deadlineEvidence?.map(link => link.id) ?? [];
      expect(queuedIds).toEqual(reference.evidence);
      expect((await resolveReference({ ...reference, evidence: queuedIds }, cards, desk)).view.evidence).toEqual(evidence);
      const ambiguous = withAskReference(served!);
      const second = await new SourceCache(runner("second")).read(desk.sources, NOW);
      await verifyDeadlineMail([ambiguous], desk.sources, [...sourceCache.cached(), ...second], NOW);
      expect(ambiguous.deadlineEvidence?.[0]?.availability).toBe("unverified");
      const other = await composeDesk(db, desk, undefined, { now: NOW, sourceCache: new SourceCache(runner("second")) });
      expect(other.items.find(item => item.key === served!.key)!.deadlineEvidence![0]!.id).not.toBe(reference.evidence[0]!);
      for (const status of ["revoked", "missing", "wrong", "offline"]) {
        writeFileSync(state, status);
        const reason = status === "wrong" || status === "offline" ? "unverified" : status;
        await expect(resolveReference(reference, cards, desk)).rejects.toMatchObject({ reason: "evidence-" + reason });
      }
      writeFileSync(state, "available");
      await expect(resolveReference({ ...reference, evidence: ["not-served"] }, cards, desk)).rejects.toMatchObject({ reason: "evidence-missing" });
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("checks only a classifier reference bound to the same source message", async () => {
    const db = initDatabase(":memory:");
    const mail = { kind: "mail" as const, id: "reply@example.test", account: "fixture", from: { address: "supplier@example.test" }, subject: "Invoice", receivedAt: new Date(NOW - MIN).toISOString(), unread: true };
    const availability = [process.execPath, "-e", 'const {account,messageId} = await Bun.stdin.json(); console.log(JSON.stringify({account,messageId,status:"available"}));'];
    const desk = {
      ...base, sources: base.sources.map(source => ({ ...source, availability })),
      mailClassifier: { baseUrl: "https://llm.example/v1", model: "fixture", timeoutSeconds: 5, maxPerPass: 10 },
    };
    const key = "mail:" + mail.id;
    const sourceCache = new SourceCache(async () => JSON.stringify({ items: [mail] }));
    const check = async (ref: string, account = mail.account) => {
      saveClassification(db, mail.id, { category: "action", reason: "Invoice due", deadline: "2030-01-31", evidence: [{ kind: "mail", ref, title: "Invoice" }] }, "fixture", NOW, { ...mail, sourceId: "mail", account });
      const view = await composeDesk(db, desk, undefined, { now: NOW, sourceCache, evidenceKey: key });
      return view.items.find(item => item.key === key)?.deadlineEvidence?.[0]?.availability;
    };
    try {
      expect(await check(mail.id)).toBe("available");
      expect(await check(mail.id, "different")).toBe("unverified");
      expect(await check("unrelated@example.test")).toBe("unverified");
    } finally {
      db.close();
    }
  });

  it("refuses evidence without a configured owner", async () => {
    const db = initDatabase(":memory:");
    const view = await composeDesk(db, base, undefined, { now: NOW, sourceCache: new SourceCache(runner("sample")) });
    db.close();
    expect(view.items.find(item => item.key === "mail:due-1")?.deadlineEvidence?.[0]?.availability).toBe("unverified");
  });
});
