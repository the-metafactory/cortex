import { describe, expect, it } from "bun:test";
import { historyLookup, replySourcesFor, type HistoryLookupOutcome } from "../desk/mail-history-lookup";
import { HISTORY_NOTICE, refreshReplyHistory } from "../desk/mail-reply-history";
import { SourceCache, type DeskSourceConfig } from "../desk/sources/command";

const NOW = Date.parse("2026-11-20T09:00:00.000Z");
const SOURCE: DeskSourceConfig = { id: "work-mail", command: ["work"], area: "lab", everySeconds: 300, timeoutSeconds: 30 };
const recent = { kind: "mail", id: "recent@example.org", from: { address: "bob@example.org" }, subject: "Recent", receivedAt: "2026-11-20T08:00:00.000Z", unread: true, account: "work", headers: {} };
const cache = () => new SourceCache(async () => JSON.stringify({ items: [recent] }));
const target = { sourceId: "work-mail", account: "work", id: "old@example.org", from: { address: "ada@example.org" }, receivedAt: "2026-11-10T08:00:00.000Z" };
const found = (over: Partial<Extract<HistoryLookupOutcome, { kind: "found" }>> = {}): HistoryLookupOutcome => ({ kind: "found", from: "ada@example.org", receivedAt: target.receivedAt, ...over });

async function history(outcome: HistoryLookupOutcome | undefined, mail = target) {
  const asked: { account: string; id: string }[] = [];
  const lookup = outcome ? async (t: { account: string; id: string }) => { asked.push(t); return outcome; } : undefined;
  return { result: await refreshReplyHistory(mail, { sources: [SOURCE], cache: cache(), lookup }, NOW), asked };
}

describe("reply history for an original that left the recent reading", () => {
  it("finds the original by Message-ID and proceeds when nothing answered it later", async () => {
    const { result, asked } = await history(found());
    expect(result).toBe("incomplete");
    expect(asked).toEqual([{ account: "work", id: "old@example.org" }]);
  });

  it("is superseded when the lookup finds a later reply or Sent answer", async () => {
    expect((await history(found({ laterAt: "2026-11-12T08:00:00.000Z" }))).result).toBe("superseded");
    expect((await history(found({ laterAt: "2026-11-09T08:00:00.000Z" }))).result).toBe("incomplete");
  });

  it("gives a message that is gone and a failed lookup their own notices", async () => {
    const gone = (await history({ kind: "gone" })).result;
    const failed = (await history({ kind: "failed" })).result;
    expect([gone, failed]).toEqual(["gone", "lookupFailed"]);
    expect(new Set([HISTORY_NOTICE[gone], HISTORY_NOTICE[failed], HISTORY_NOTICE.unknown]).size).toBe(3);
  });

  it("stays unknown when the message found is not the one handed over", async () => {
    expect((await history(found({ from: "mallory@example.org" }))).result).toBe("unknown");
    expect((await history(found({ receivedAt: "2026-11-11T08:00:00.000Z" }))).result).toBe("unknown");
  });

  it("accepts a receive time within two minutes, since the reading and the lookup may round or order it differently", async () => {
    expect((await history(found({ receivedAt: "2026-11-10T08:01:59.000Z" }))).result).toBe("incomplete");
    expect((await history(found({ receivedAt: "2026-11-10T07:58:30.000Z" }))).result).toBe("incomplete");
    expect((await history(found({ receivedAt: "2026-11-10T08:02:01.000Z" }))).result).toBe("unknown");
  });

  it("says the message was deleted in Mail when it is in Trash, and leaves an unreadable target time unknown", async () => {
    const removed = (await history({ kind: "removed" })).result;
    expect(removed).toBe("removed");
    expect(HISTORY_NOTICE[removed]).toContain("deleted");
    expect(HISTORY_NOTICE[removed]).not.toBe(HISTORY_NOTICE.gone);
    expect((await history(found(), { ...target, receivedAt: "not a time" })).result).toBe("unknown");
    expect((await history(found({ receivedAt: undefined }))).result).toBe("unknown");
  });

  it("does not look up a message the reading lists, and stays unknown without a lookup", async () => {
    const listed = { ...target, id: "recent@example.org", from: { address: "bob@example.org" }, receivedAt: recent.receivedAt };
    const { result, asked } = await history(found(), listed);
    expect([result, asked]).toEqual(["incomplete", []]);
    expect((await history(undefined)).result).toBe("unknown");
  });
});

describe("the history lookup command", () => {
  const ref = { account: "work", id: "old@example.org" };
  const run = (code: number, stdout: string, seen: string[] = []) => async (_argv: string[], stdin: string) => { seen.push(stdin); return { code, stdout, stderr: "" }; };
  const config = { move: ["mail-move"], timeoutSeconds: 5 };

  it("asks the move command for a history and reads found, gone and failure", async () => {
    const seen: string[] = [];
    const answer = JSON.stringify({ found: true, from: "ada@example.org", receivedAt: target.receivedAt, laterAt: "2026-11-12T08:00:00.000Z" });
    expect(await historyLookup(config, run(0, answer, seen))!(ref)).toEqual({ kind: "found", from: "ada@example.org", receivedAt: target.receivedAt, laterAt: "2026-11-12T08:00:00.000Z" });
    expect(JSON.parse(seen[0]!)).toEqual({ action: "history", account: "work", messageId: "old@example.org" });
    expect(await historyLookup(config, run(0, JSON.stringify({ found: false })))!(ref)).toEqual({ kind: "gone" });
    expect(await historyLookup(config, run(1, ""))!(ref)).toEqual({ kind: "failed" });
    expect(await historyLookup(config, run(0, "not json"))!(ref)).toEqual({ kind: "failed" });
    expect(await historyLookup(config, run(0, JSON.stringify({ found: true })))!(ref)).toEqual({ kind: "found" });
    expect(await historyLookup(config, async () => { throw new Error("timed out"); })!(ref)).toEqual({ kind: "failed" });
  });

  it("treats a date that does not parse as a failed lookup, not as a message with no later reply", async () => {
    const answer = (over: Record<string, unknown>) => JSON.stringify({ found: true, from: "ada@example.org", receivedAt: target.receivedAt, ...over });
    expect(await historyLookup(config, run(0, answer({ laterAt: "tomorrow-ish" })))!(ref)).toEqual({ kind: "failed" });
    expect(await historyLookup(config, run(0, answer({ receivedAt: "yesterday" })))!(ref)).toEqual({ kind: "failed" });
  });

  it("reports a message that is only in Trash or Junk as removed, and anywhere else as gone", async () => {
    expect(await historyLookup(config, run(0, JSON.stringify({ found: false, place: "trash" })))!(ref)).toEqual({ kind: "removed" });
    expect(await historyLookup(config, run(0, JSON.stringify({ found: false, place: "junk" })))!(ref)).toEqual({ kind: "removed" });
    expect(await historyLookup(config, run(0, JSON.stringify({ found: false })))!(ref)).toEqual({ kind: "gone" });
  });

  it("uses mail.actions.history when set, else the move command", async () => {
    const used: string[][] = [];
    const record = async (argv: string[]) => { used.push(argv); return { code: 0, stdout: JSON.stringify({ found: false }), stderr: "" }; };
    await historyLookup({ move: ["mail-move"], history: ["mail-history"], timeoutSeconds: 5 }, record)!(ref);
    await historyLookup({ move: ["mail-move"], timeoutSeconds: 5 }, record)!(ref);
    expect(historyLookup({ history: ["mail-history"], timeoutSeconds: 5 }, record)).toBeDefined();
    expect(used).toEqual([["mail-history"], ["mail-move"]]);
  });

  it("builds the sources of every reply-history check with one runner", async () => {
    const used: string[] = [];
    const sources = replySourcesFor({ sources: [SOURCE], mailActions: { move: ["mail-move"], timeoutSeconds: 5 } }, undefined, async (argv) => { used.push(argv[0]!); return { code: 0, stdout: JSON.stringify({ found: false }), stderr: "" }; });
    expect(sources.sources).toEqual([SOURCE]);
    expect(await sources.lookup!(ref)).toEqual({ kind: "gone" });
    expect(used).toEqual(["mail-move"]);
    expect(replySourcesFor({ sources: [SOURCE] }, undefined).lookup).toBeUndefined();
  });

  it("is not offered without a move command", () => {
    expect(historyLookup({ timeoutSeconds: 5 }, run(0, "{}"))).toBeUndefined();
    expect(historyLookup(undefined, run(0, "{}"))).toBeUndefined();
  });
});
