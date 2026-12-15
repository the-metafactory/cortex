import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DeskMailDetailResponse, DeskView } from "../../../desk-api/wire";
import { DESK_API_VERSION } from "../../../desk-api/api-version";
import { DESK_MAIL_DETAIL_PATH } from "../../../desk-api/routes";
import { DEFAULT_CONFIG } from "../config";
import { initDatabase } from "../db/init";
import { hideMail } from "../desk/mail-snooze";
import type { SourceMail } from "../desk/sources/command";
import { startServer } from "../server";
import { localDay } from "../desk/time";
import { postDeskJson } from "./fixtures/mail-round-rig";
import { mailDesk } from "./desk-mail-fixtures";

const NOW = Date.parse("2026-12-15T10:00:00Z");
const PRINCIPAL = "principal@example.test";
const SENDER = "correspondent@example.test";
const ACCOUNT = "fixture-mailbox";
const ID = "reply@example.test";
const KEY = `mail:${ID}`;
const PREVIOUS = "previous@example.test";
const CURRENT_TEXT = "Thank you.\n\nThe second section needs a measured estimate.";
const CURRENT: SourceMail = {
  kind: "mail", id: ID, account: ACCOUNT, from: { address: SENDER }, subject: "Re: Fixture exchange",
  receivedAt: "2026-12-15T09:00:00Z", unread: true, firstParagraph: "Thank you.", headers: { inReplyTo: `<${PREVIOUS}>` },
};

const found = (messageId: string, overrides: object = {}) => ({
  status: "found", account: ACCOUNT, messageId, place: "inbox", from: SENDER, receivedAt: CURRENT.receivedAt,
  text: CURRENT_TEXT, quoted: "> Quoted question", truncated: false, references: [], ...overrides,
});

const prior = (messageId: string, overrides: object = {}) => found(messageId, {
  place: "sent", from: PRINCIPAL, to: [SENDER], receivedAt: "2025-02-10T09:00:00Z",
  text: "A previous exchange from Sent.", ...overrides,
});

const FIXTURE_COMMAND = `import { appendFileSync, readFileSync } from "node:fs";
const [fixturePath, callPath] = Bun.argv.slice(2);
const request = JSON.parse(await Bun.stdin.text());
appendFileSync(callPath, JSON.stringify(request) + "\\n");
const answer = JSON.parse(readFileSync(fixturePath, "utf8"))[request.messageId];
if (answer?.delayMs) await Bun.sleep(answer.delayMs);
if (answer?.oversize) process.stdout.write("x".repeat(3400000));
else if (answer?.fail) { process.stderr.write("fixture private diagnostic"); process.exit(1); }
else process.stdout.write(JSON.stringify(answer?.output ?? answer));
`;

function openFixture(answers: Record<string, unknown>, options: { mail?: SourceMail[]; junk?: SourceMail[]; reader?: boolean; timeoutSeconds?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "desk-mail-detail-"));
  const script = join(dir, "detail.ts");
  const responses = join(dir, "responses.json");
  const calls = join(dir, "calls.jsonl");
  const listing = join(dir, "listing.json");
  writeFileSync(script, FIXTURE_COMMAND);
  writeFileSync(responses, JSON.stringify(answers));
  writeFileSync(calls, "");
  writeFileSync(listing, JSON.stringify({ items: options.mail ?? [CURRENT], junk: options.junk }));
  const command = [Bun.which("bun")!, script, responses, calls];
  const desk = mailDesk({ timeoutSeconds: options.timeoutSeconds ?? 5, ...(options.reader === false ? { history: command } : { detail: command }) });
  const db = initDatabase(":memory:");
  let now = NOW;
  const server = startServer({
    ...DEFAULT_CONFIG, port: 0, governance: { principals: [PRINCIPAL], localPrincipal: PRINCIPAL },
  }, db, { deskNow: () => now, desk: {
    ...desk, areas: [{ id: "private", label: "Private", color: "", policy: "local", repos: [], goals: [] }],
    sources: [{ id: "fixture", area: "private", command: ["/bin/cat", listing], everySeconds: 30, timeoutSeconds: 3 }],
  } });
  const base = `http://127.0.0.1:${server.port}`;
  return {
    db,
    base,
    setNow: (at: number) => { now = at; },
    calls: () => readFileSync(calls, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as unknown),
    list: async (): Promise<DeskView> => (await fetch(`${base}/api/desk`)).json() as Promise<DeskView>,
    request: (input: unknown = { key: KEY }, headers: Record<string, string> = {}) =>
      fetch(base + DESK_MAIL_DETAIL_PATH, { method: "POST", headers: { "content-type": "application/json", origin: base, ...headers }, body: JSON.stringify(input) }),
    close: async () => {
      server.stop(true);
      await Bun.sleep(50);
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

let fixture: ReturnType<typeof openFixture> | undefined;
afterEach(async () => { await fixture?.close(); fixture = undefined; });

const body = (response: Response): Promise<DeskMailDetailResponse> => response.json() as Promise<DeskMailDetailResponse>;
const requestFor = (messageId: string) => ({ action: "detail", account: ACCOUNT, messageId });

async function waitForCurrentRead(rig: ReturnType<typeof openFixture>): Promise<void> {
  const until = Date.now() + 1500;
  while (rig.calls().length === 0 && Date.now() < until) await Bun.sleep(10);
  expect(rig.calls()).toEqual([requestFor(ID)]);
}

async function expectNoDetailAfterRemoval(rig: ReturnType<typeof openFixture>): Promise<void> {
  expect(await body(await rig.request())).toEqual({ status: "unknown" });
  expect((await rig.list()).items.some(item => item.key === KEY)).toBe(false);
  expect(rig.calls()).toEqual([]);
}

describe("Desk mail detail through the configured command", () => {
  it("reads the complete reply with quoted history only on demand and follows the exact Sent reference", async () => {
    fixture = openFixture({ [ID]: found(ID, { references: [PREVIOUS] }), [PREVIOUS]: prior(PREVIOUS) });
    const view = await fixture.list();
    expect(view.items.find(item => item.key === KEY)?.excerpt).toBe("Thank you.");
    expect(JSON.stringify(view)).not.toContain("measured estimate");
    expect(fixture.calls()).toEqual([]);

    const response = await fixture.request();
    expect(response.status).toBe(200);
    expect(response.headers.get("x-desk-api-version")).toBe(DESK_API_VERSION);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await body(response)).toMatchObject({
      status: "found", current: { text: CURRENT_TEXT, quoted: "> Quoted question", truncated: false },
      prior: [{ status: "found", messageId: PREVIOUS, place: "sent", receivedAt: "2025-02-10T09:00:00Z" }],
      historyLimited: false,
    });
    expect(fixture.calls()).toEqual([requestFor(ID), requestFor(PREVIOUS)]);
    expect(JSON.stringify(await fixture.list())).not.toContain("measured estimate");
  });

  it("keeps uncertain quotations inline, marks a truncated read and limits verified reference lookups", async () => {
    const references = ["older@example.test", "missing@example.test", "failed@example.test", "wrong@example.test", PREVIOUS];
    const inline = CURRENT_TEXT + "\n\nA line that might be quoted.";
    fixture = openFixture({
      [ID]: found(ID, { text: inline, quoted: undefined, truncated: true, references: [...references, ID] }),
      [PREVIOUS]: prior(PREVIOUS, { to: ["other@example.test"], text: "forbidden fixture text" }),
      "wrong@example.test": prior("wrong@example.test", { account: "other-mailbox" }),
      "failed@example.test": { fail: true },
      "missing@example.test": { status: "missing", messageId: "missing@example.test", account: ACCOUNT },
    });
    await fixture.list();
    const result = await body(await fixture.request());
    expect(result).toMatchObject({
      status: "found", current: { text: inline, truncated: true }, historyLimited: true,
      prior: [
        { status: "forbidden", messageId: PREVIOUS }, { status: "unknown", messageId: "wrong@example.test" },
        { status: "failed", messageId: "failed@example.test" }, { status: "missing", messageId: "missing@example.test" },
      ],
    });
    expect(result).not.toHaveProperty("current.quoted");
    expect(JSON.stringify(result)).not.toContain("forbidden fixture text");
    expect(JSON.stringify(result)).not.toContain("fixture private diagnostic");
    expect(fixture.calls()).toEqual([requestFor(ID), ...references.slice(1).reverse().map(requestFor)]);
  });

  it("requires the stack principal, direct local transport, and a current unambiguous visible card", async () => {
    fixture = openFixture({ [ID]: found(ID) });
    expect(await body(await fixture.request())).toEqual({ status: "unknown" });
    await fixture.list();
    const denials: Record<string, string>[] = [
      { "cf-access-authenticated-user-email": "unauthorized@example.test" },
      { origin: "https://remote.example.test" }, { host: "remote.example.test" }, { "x-forwarded-for": "192.0.2.4" },
    ];
    for (const headers of denials) {
      const refused = await fixture.request(undefined, headers);
      expect(refused.status).toBe(403);
      expect(refused.headers.get("cache-control")).toBe("no-store");
    }
    expect(await body(await fixture.request({ key: "mail:forged@example.test" }))).toEqual({ status: "unknown" });
    expect(await body(await fixture.request({ key: KEY, account: ACCOUNT }))).toEqual({ status: "invalid" });
    expect(await body(await fixture.request({ key: "x".repeat(5000) }))).toEqual({ status: "invalid" });
    expect((await fetch(fixture.base + DESK_MAIL_DETAIL_PATH)).status).toBe(405);
    hideMail(fixture.db, { ...CURRENT, sourceId: "fixture" }, NOW);
    expect(await body(await fixture.request())).toEqual({ status: "unknown" });
    expect(fixture.calls()).toEqual([]);
  });

  it("refuses mail snoozed after its card was published", async () => {
    fixture = openFixture({ [ID]: found(ID) });
    expect((await fixture.list()).items.some(item => item.key === KEY)).toBe(true);
    const snoozed = await postDeskJson(fixture.base, "/api/desk/mail", {
      action: "snooze", key: KEY, until: { kind: "date", date: "2026-12-17" },
    });
    expect(snoozed.status).toBe(200);
    await expectNoDetailAfterRemoval(fixture);
  });

  it("refuses an inbox copy also listed as Junk and never accepts the Junk card key", async () => {
    fixture = openFixture({ [ID]: found(ID) }, { junk: [CURRENT] });
    const view = await fixture.list();
    expect(view.items.some(item => item.key === KEY)).toBe(false);
    expect(await body(await fixture.request())).toEqual({ status: "unknown" });
    expect(await body(await fixture.request({ key: `junk:${ID}` }))).toEqual({ status: "invalid" });
    expect(fixture.calls()).toEqual([]);
  });

  it("refuses mail moved to a My day task since its card was published", async () => {
    fixture = openFixture({ [ID]: found(ID) });
    const card = (await fixture.list()).items.find(item => item.key === KEY);
    expect(card?.todoFingerprint).toBeDefined();
    const moved = await postDeskJson(fixture.base, "/api/desk/my-day", {
      date: localDay(NOW), requestId: crypto.randomUUID(),
      command: { op: "todo", key: KEY, fingerprint: card?.todoFingerprint },
    });
    expect(moved.status).toBe(200);
    await expectNoDetailAfterRemoval(fixture);
  });

  it("refuses an ambiguous account before invoking the command", async () => {
    fixture = openFixture({ [ID]: found(ID) }, { mail: [CURRENT, { ...CURRENT, account: "other-mailbox" }] });
    await fixture.list();
    expect(await body(await fixture.request())).toEqual({ status: "unknown" });
    expect(fixture.calls()).toEqual([]);
  });

  it("does not send a detail request to an older history-only adapter", async () => {
    fixture = openFixture({}, { reader: false });
    await fixture.list();
    expect(await body(await fixture.request())).toEqual({ status: "unavailable" });
    expect(fixture.calls()).toEqual([]);
  });

  it.each([
    [found(ID, { account: "other-mailbox" }), "unknown"],
    [found("different@example.test"), "unknown"],
    [found(ID, { from: "different@example.test" }), "unknown"],
    [found(ID, { receivedAt: "2026-12-15T08:00:00Z" }), "unknown"],
    [{ status: "missing", messageId: ID, account: ACCOUNT }, "missing"],
    [{ found: true, place: "inbox" }, "failed"],
    [{ oversize: true }, "failed"],
    [{ delayMs: 1500, output: found(ID) }, "failed"],
  ] satisfies [unknown, DeskMailDetailResponse["status"]][])("returns a typed refusal for invalid identity or unreadable output, case %#", async (output, status) => {
    fixture = openFixture({ [ID]: output }, { timeoutSeconds: 1 });
    await fixture.list();
    expect(await body(await fixture.request())).toEqual({ status });
    expect(fixture.calls()).toEqual([requestFor(ID)]);
  });

  it("caps cumulative output and skips further commands after exhausting the budget", async () => {
    const nearest = "nearest@example.test";
    const farther = "farther@example.test";
    const oldest = "oldest@example.test";
    const payload = { text: "\0".repeat(262144), quoted: "\0".repeat(262144) };
    fixture = openFixture({
      [ID]: found(ID, { ...payload, references: [oldest, farther, nearest] }),
      [PREVIOUS]: prior(PREVIOUS, payload),
      [nearest]: prior(nearest, payload),
      [farther]: prior(farther),
      [oldest]: prior(oldest),
    });
    await fixture.list();
    const result = await body(await fixture.request());
    expect(result).toMatchObject({ status: "found", prior: [
      { status: "found", messageId: PREVIOUS },
      { status: "failed", messageId: nearest },
      { status: "failed", messageId: farther },
      { status: "failed", messageId: oldest },
    ] });
    expect(fixture.calls()).toEqual([requestFor(ID), requestFor(PREVIOUS), requestFor(nearest)]);
  });

  it("requires a fresh reading at admission and preserves an authorized read as the cache ages", async () => {
    fixture = openFixture({ [ID]: { delayMs: 400, output: found(ID) }, [PREVIOUS]: prior(PREVIOUS) });
    await fixture.list();
    const request = fixture.request();
    await waitForCurrentRead(fixture);
    fixture.setNow(NOW + 31_000);
    expect(await body(await fixture.request())).toEqual({ status: "unknown" });
    expect(await body(await request)).toMatchObject({ status: "found", current: { text: CURRENT_TEXT } });
    expect(fixture.calls()).toEqual([requestFor(ID), requestFor(PREVIOUS)]);
  });

  it("rechecks visibility before returning a reply that was hidden during its read", async () => {
    fixture = openFixture({ [ID]: { delayMs: 400, output: found(ID) } });
    await fixture.list();
    const request = fixture.request();
    await waitForCurrentRead(fixture);
    hideMail(fixture.db, { ...CURRENT, sourceId: "fixture" }, NOW);
    expect(await body(await request)).toEqual({ status: "unknown" });
  });
});
