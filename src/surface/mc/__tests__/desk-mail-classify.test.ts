import { NOT_LOCAL_CONTENT } from "../desk/source-boundary";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { rmSync } from "node:fs";
import { seedStudioRepo } from "./__fixtures__/studio-git";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { initDatabase } from "../db/init";
import { composeDesk, type DeskOptions } from "../desk/compose";
import { mailItems, meetingFor, type MailInput } from "../desk/rank";
import { SourceCache, type CommandRunner, type SourceEvent, type SourceMail } from "../desk/sources/command";
import {
  buildMessages,
  chatClassifier,
  MAX_REASON,
  MailClassifier,
  MissingKey,
  readClassifications,
  saveClassification,
  validateAnswer,
  type EndpointConfig,
  type ClassifierRequest,
  type ClassifierRunner,
  type MailClassification,
} from "../desk/classify";
import { classifierLines } from "../dashboard-v2/components/desk-settings";
import { setCorrection } from "../desk/corrections";
import { parseThreadFile } from "../desk/studio/format";
import { MailSimilarity } from "../desk/mail-similar";
import { logMailDecision } from "../desk/mail-log";
import { McSchema } from "../../../common/types/config";
import type { EvidenceLinks } from "../desk/mail-triage";

const NOW = new Date("2026-10-31T09:00:00").getTime();
const at = (hhmm: string, dayOffset = 0): string => new Date(new Date(`2026-10-31T${hhmm}:00`).getTime() + dayOffset * 86_400_000).toISOString();
const event = (id: string, title: string, start: string): SourceEvent & { sourceId: string } => ({ id, title, start, sourceId: "work-calendar" });
const KUNDEN = event("k1", "Switch-Kundenmeeting 2026", at("14:00", 2));
const KUNDEN_KEY = "cal:work-calendar:k1";

const mail = (id: string, subject: string, over: Partial<SourceMail> = {}): SourceMail & { area: string | null; sourceId: string } => ({
  kind: "mail", id, from: { name: "Sender", address: `${id}@example.org` }, subject, receivedAt: at("08:00"), unread: true,
  firstParagraph: "Hello.", area: null, sourceId: "work-mail", ...over,
});
const NEWSLETTER = mail("n1", "Newsletter November 2026", { from: { name: "Christina Grimm Music", address: "news@grimm.example" } });

const CONFIG: EndpointConfig = { baseUrl: "https://llm.example/v1", model: "chat-fast", timeoutSeconds: 5, maxPerPass: 10 };
const quiet = (): void => undefined;

let db: Database;
beforeEach(() => { db = initDatabase(":memory:"); });
afterEach(() => { db.close(); });

describe("the rules fallback", () => {
  it("never matches a meeting on a shared year", () => {
    expect(meetingFor(NEWSLETTER.subject, [KUNDEN], NOW)).toBeUndefined();
    const [item] = mailItems({ now: NOW, mail: [NEWSLETTER], events: [KUNDEN], vips: new Set() });
    expect(item?.why).not.toContain("Kundenmeeting");
    expect(item?.score).toBeLessThan(20);
  });

  it("does not boost mail on a lone topic word or a conflicting workshop date", () => {
    const events = [event("sync", "Harbor sync", at("10:00")), event("workshop", "Harbor workshop", at("12:00"))];
    for (const subject of ["Agenda Kundenmeeting", "Harbor opening", "Re: Harbor opening on 12.1.2027", "Re: Harbor workshop on 12.1.2027", "Harbor workshop 2027-01-12"]) {
      const [item] = mailItems({ now: NOW, mail: [mail("arrival", subject, { receivedAt: at("09:00") })], events: [...events, KUNDEN], vips: new Set() });
      expect(item?.score).toBe(15);
      expect(item?.whyPhrase?.code).toBe("mail.received");
      expect(item?.whyContent?.meetingTitle).toBeUndefined();
    }
  });

  it("prefers stronger evidence over proximity and abstains on tied occurrences unless the date resolves them", () => {
    const weak = event("sync", "Harbor sync", at("10:00"));
    const today = event("today", "Harbor workshop", at("11:00"));
    const tomorrow = event("tomorrow", "Harbor workshop", at("11:00", 1));
    const subject = "Re: Harbor workshop";
    const [item] = mailItems({ now: NOW, mail: [mail("arrival", subject, { receivedAt: at("09:00") })], events: [weak, today], vips: new Set() });
    expect(item?.score).toBe(55);
    expect(item?.whyPhrase?.code).toBe("mail.meeting-possible");
    expect(item?.whyContent?.meetingTitle).toBe(today.title);
    expect(meetingFor(subject, [today, tomorrow], NOW)).toBeUndefined();
    expect(meetingFor(subject + " 1.11.2026", [today, tomorrow], NOW)).toBe(tomorrow);
    expect(meetingFor(subject + " moved from 31.10.2026 to 1.11.2026", [today], NOW)).toBeUndefined();
  });
});

describe("the classifier answer", () => {
  const keys = new Set([KUNDEN_KEY]);

  it("accepts a valid answer and tolerates extra fields", () => {
    expect(validateAnswer({ category: "meeting", meetingKey: KUNDEN_KEY, reason: "It sets the agenda.", summary: "x".repeat(700), suggestedAction: "forward" }, keys))
      .toEqual({ category: "meeting", meetingKey: KUNDEN_KEY, reason: "It sets the agenda." });
  });

  it("treats an empty meeting key as none", () => {
    expect(validateAnswer({ category: "fyi", meetingKey: "", reason: "News." }, keys)).toEqual({ category: "fyi", reason: "News." });
  });

  it("drops a meeting key on bulk mail", () => {
    expect(validateAnswer({ category: "bulk", meetingKey: KUNDEN_KEY, reason: "A newsletter." }, keys)).toEqual({ category: "bulk", reason: "A newsletter." });
  });

  it("rejects an unknown category, an unknown meeting key and a long reason", () => {
    expect(validateAnswer({ category: "spam", reason: "x" }, keys)).toBeNull();
    expect(validateAnswer({ category: "meeting", meetingKey: "cal:x:y", reason: "x" }, keys)).toBeNull();
    expect(validateAnswer({ category: "fyi", reason: "x".repeat(MAX_REASON + 1) }, keys)).toBeNull();
    expect(validateAnswer({ category: "fyi" }, keys)).toBeNull();
  });
});

describe("ranking with classifications", () => {
  const rank = (classified: Record<string, MailClassification>, vips: string[] = []) =>
    mailItems({
      now: NOW,
      mail: [NEWSLETTER, mail("a1", "Please sign the form"), mail("f1", "Team news"), mail("m1", "Slides for Monday"), mail("v1", "Lunch?")],
      events: [KUNDEN],
      vips: new Set(vips),
      classified: new Map(Object.entries(classified)),
    });

  it("folds bulk low, links a meeting, ranks action above fyi, keeps VIPs first and shows the reason", () => {
    const items = rank({
      n1: { category: "bulk", reason: "A music newsletter" },
      a1: { category: "action", reason: "The sender asks you to sign a form." },
      f1: { category: "fyi", reason: "Team news." },
      m1: { category: "meeting", meetingKey: KUNDEN_KEY, reason: "It sends the slides for the customer meeting." },
      v1: { category: "fyi", reason: "A lunch question." },
    }, ["v1@example.org"]);
    const by = new Map(items.map((i) => [i.key, i]));
    const score = (k: string): number => by.get(`mail:${k}`)?.score ?? NaN;
    expect(by.get("mail:n1")?.why).toBe("A music newsletter.");
    expect(by.get("mail:n1")?.eventKey).toBeUndefined();
    expect(score("n1")).toBeLessThan(20);
    expect(by.get("mail:m1")).toMatchObject({ eventKey: KUNDEN_KEY, urgency: "today" });
    expect(by.get("mail:m1")?.why).toMatch(/^It sends the slides for the customer meeting\. The meeting is /);
    expect(score("a1")).toBeGreaterThan(score("f1"));
    expect(score("v1")).toBeGreaterThan(score("m1"));
    expect(by.get("mail:v1")?.why).toBe("Sender is on your VIP list. A lunch question.");
    expect(by.get("mail:a1")?.detail.history).toContain("The mail classifier sorted it as action.");
  });

  it("does not link a meeting that is no longer ahead", () => {
    const [item] = mailItems({ now: NOW, mail: [mail("m1", "Slides")], events: [], vips: new Set(), classified: new Map([["m1", { category: "meeting", meetingKey: KUNDEN_KEY, reason: "Slides." }]]) });
    expect(item?.eventKey).toBeUndefined();
    expect(item?.score).toBeLessThan(30);
  });
});

describe("the classification pass", () => {
  const input = (mails: SourceMail[], now = NOW) => ({ now, mail: mails.map((m) => ({ ...m, sourceId: "work-mail" })), events: [KUNDEN], vips: ["boss@example.org"] });

  it("classifies each inbox mail once, caches it and sends the contract stdin", async () => {
    const seen: ClassifierRequest[] = [];
    const run: ClassifierRunner = async (req) => {
      seen.push(req);
      return { category: "bulk", reason: "A newsletter." };
    };
    const c = new MailClassifier(CONFIG, run, quiet);
    const read = mail("r1", "Old", { unread: false });
    await c.kick(db, input([NEWSLETTER, read]));
    await c.kick(db, input([NEWSLETTER, read]));
    expect(seen).toHaveLength(2);
    expect(seen[0]).toEqual({
      sourcePolicy: "cloud",
      mail: { id: "n1", from: NEWSLETTER.from, subject: NEWSLETTER.subject, sourceId: "work-mail", firstParagraph: "Hello.", receivedAt: NEWSLETTER.receivedAt },
      meetings: [{ key: KUNDEN_KEY, title: KUNDEN.title, start: KUNDEN.start, sourceId: "work-calendar", sourcePolicy: "cloud" }],
      vips: ["boss@example.org"],
      unimportant: [],
      corrections: [],
      examples: [],
      examplesBasis: "sender",
    });
    expect(readClassifications(db, ["n1", "r1"])).toEqual(new Map([["n1", { category: "bulk", reason: "A newsletter." }], ["r1", { category: "bulk", reason: "A newsletter." }]]));
  });

  it("offers meetings two weeks ahead and links one only once it is within three days", async () => {
    const later = event("k9", "Board retreat", at("10:00", 9));
    const seen: ClassifierRequest[] = [];
    const c = new MailClassifier(CONFIG, async (req) => { seen.push(req); return { category: "meeting", meetingKey: "cal:work-calendar:k9", reason: "Retreat agenda." }; }, quiet);
    await c.kick(db, { now: NOW, mail: [{ ...mail("r9", "Retreat agenda"), sourceId: "work-mail" }], events: [KUNDEN, later], vips: [] });
    expect(seen[0]?.meetings.map((m) => m.key)).toEqual([KUNDEN_KEY, "cal:work-calendar:k9"]);
    const classified = readClassifications(db, ["r9"]);
    const rankAt = (now: number) => mailItems({ now, mail: [mail("r9", "Retreat agenda", { receivedAt: new Date(now).toISOString() })], events: [later], vips: new Set(), classified })[0];
    expect(rankAt(NOW)?.eventKey).toBeUndefined();
    expect(rankAt(NOW + 7 * 86_400_000)?.eventKey).toBe("cal:work-calendar:k9");
  });

  it("says once that the key is missing and keeps the mail pending", async () => {
    let calls = 0;
    const logged: string[] = [];
    const c = new MailClassifier(CONFIG, () => { calls += 1; return Promise.reject(new MissingKey("the classifier key was not found")); }, (m) => logged.push(m));
    await c.kick(db, input([mail("a", "A"), mail("b", "B")]));
    await c.kick(db, input([mail("a", "A"), mail("b", "B")], NOW + 60_000));
    expect(calls).toBe(2);
    expect(logged).toEqual(["desk: mail classifier: the classifier key was not found"]);
  });

  it("logs the latency per mail", async () => {
    let t = 0;
    const logged: string[] = [];
    const c = new MailClassifier(CONFIG, async () => { t += 700; return { category: "fyi", reason: "News." }; }, (m) => logged.push(m), () => t);
    await c.kick(db, input([mail("a", "A"), mail("b", "B")]));
    expect(logged).toEqual(["desk: mail classifier: sorted 2 of 2 mails, 700 ms per mail"]);
  });

  it("classifies at most maxPerPass mails per pass", async () => {
    let calls = 0;
    const c = new MailClassifier({ ...CONFIG, maxPerPass: 2 }, async () => { calls += 1; return { category: "fyi", reason: "News." }; }, quiet);
    const result = await c.kick(db, input([mail("a", "A"), mail("b", "B"), mail("c", "C")]));
    expect(calls).toBe(2);
    expect(result.classified).toBe(2);
  });

  it("leaves a failed or invalid answer uncached and retries it only after a pause", async () => {
    let clock = NOW;
    const answers: (() => Promise<unknown>)[] = [
      () => Promise.reject(new Error("timed out after 5 s")),
      () => Promise.resolve({ category: "meeting", meetingKey: "cal:x:nope", reason: "x" }),
      () => Promise.resolve({ category: "fyi", reason: "News." }),
    ];
    let calls = 0;
    const logged: string[] = [];
    const c = new MailClassifier(CONFIG, () => answers[calls++]?.() ?? Promise.reject(new Error("no more")), (m) => logged.push(m), () => clock);
    const one = await c.kick(db, input([mail("a", "A"), mail("b", "B", { receivedAt: at("07:00") })]));
    expect(one).toMatchObject({ classified: 0, failed: 2 });
    expect(readClassifications(db, ["a", "b"]).size).toBe(0);
    expect(logged).toContain("desk: mail classifier: timed out after 5 s");
    clock = NOW + 60_000;
    await c.kick(db, input([mail("a", "A")], clock));
    expect(calls).toBe(2);
    clock = NOW + 11 * 60_000;
    await c.kick(db, input([mail("a", "A")], clock));
    expect(readClassifications(db, ["a"]).get("a")?.category).toBe("fyi");
  });
});

describe("composeDesk with a classifier", () => {
  const DESK: DeskOptions = {
    enabled: true, displayName: "Ada", topN: 5, rangerUrl: "", areas: [{ id: "fixture", label: "Fixture", color: "", policy: "cloud", repos: [], goals: [] }],
    sources: [
      { id: "work-calendar", area: "fixture", command: ["cal"], everySeconds: 300, timeoutSeconds: 5 },
      { id: "work-mail", area: "fixture", command: ["mail"], everySeconds: 300, timeoutSeconds: 5 },
    ],
    mailClassifier: { ...CONFIG, apiKeyEnv: "DESK_TEST_KEY_THAT_IS_UNSET" },
  };
  const runner: CommandRunner = async ([cmd]) => JSON.stringify(cmd === "cal" ? { events: [KUNDEN] } : { items: [NEWSLETTER] });

  it("shows arrival evidence for unrelated mail and a meeting hint for a strong match", async () => {
    const sync = event("sync", "Harbor sync", at("10:00"));
    const workshop = event("workshop", "Harbor workshop", at("11:00"));
    const items = [
      mail("unrelated", "Re: Harbor opening on 12.1.2027", { receivedAt: at("09:00") }),
      mail("strong", "Re: Harbor workshop", { receivedAt: at("09:00") }),
    ];
    const sourceCache = new SourceCache(async ([command]) =>
      JSON.stringify(command === "cal" ? { events: [sync, workshop] } : { items }));
    const view = await composeDesk(db, { ...DESK, mailClassifier: undefined }, undefined, { now: NOW, sourceCache });

    const unrelated = view.items.find(item => item.key === "mail:unrelated");
    expect(unrelated).toMatchObject({ score: 15, whyPhrase: { code: "mail.received" } });
    expect(unrelated?.whyContent?.meetingTitle).toBeUndefined();
    expect(view.items.find(item => item.key === "mail:strong")).toMatchObject({
      score: 55,
      whyPhrase: { code: "mail.meeting-possible", params: { meetingStart: workshop.start } },
      whyContent: { meetingTitle: workshop.title },
    });
  });

  it("answers from the rules first, then from the cache, without waiting for the model", async () => {
    let release: (v: unknown) => void = () => undefined;
    const c = new MailClassifier(DESK.mailClassifier ?? CONFIG, () => new Promise((r) => { release = r; }), quiet);
    const deps = { now: NOW, sourceCache: new SourceCache(runner), mailClassifier: c };
    const first = await composeDesk(db, DESK, undefined, deps);
    expect(first.items.find((i) => i.key === "mail:n1")?.why).toMatch(/^It arrived /);
    expect(first.mailClassifier).toEqual({ kind: "endpoint", host: "llm.example", model: "chat-fast", keyNeeded: true, keyFound: false });
    release({ category: "bulk", reason: "A newsletter from a music school." });
    await c.kick(db, { now: NOW, mail: [], events: [], vips: [] });
    const second = await composeDesk(db, DESK, undefined, deps);
    expect(second.items.find((i) => i.key === "mail:n1")?.why).toBe("A newsletter from a music school.");
  });

  it("hands the command the per-mail corrections from the log, not per-source ones, and shows it in Settings", async () => {
    setCorrection(db, "mail", "work-mail", "less", NOW - 1000);
    setCorrection(db, "goal", "vigil", "always", NOW);
    const stats = { messageId: "s1", account: "work", sourceId: "work-mail", sender: "ops@stats.example", senderDomain: "stats.example", listId: null, category: "bulk", subject: "Weekly numbers", summary: null };
    logMailDecision(db, stats, "kept", "correction", NOW - 500);
    logMailDecision(db, { ...stats, messageId: "s2" }, "archive", "desk", NOW - 400);
    const command = { command: ["/opt/desk/bin/desk-classify-mail.ts"], timeoutSeconds: 75, maxPerPass: 10 };
    const seen: ClassifierRequest[] = [];
    const c = new MailClassifier(command, async (req) => { seen.push(req); return { category: "fyi", reason: "News." }; }, quiet);
    const view = await composeDesk(db, { ...DESK, mailClassifier: command }, undefined, { now: NOW, sourceCache: new SourceCache(runner), mailClassifier: c });
    await c.kick(db, { now: NOW, mail: [], events: [], vips: [] });
    expect(seen[0]?.corrections).toEqual([{ kind: "mail", source: "ops@stats.example", mode: "keep", label: "“Weekly numbers” from ops@stats.example: the person would keep it in the inbox", labelPhrase: { code: "mail.correction", params: { subject: "Weekly numbers", sender: "ops@stats.example", action: "kept", learnedAction: "keep", category: "bulk" } } }]);
    expect(view.mailClassifier).toEqual({ kind: "command", command: "desk-classify-mail.ts", keyNeeded: false, keyFound: false });
    expect(classifierLines(view.mailClassifier ?? null)[0]).toBe("A command sorts your inbox mail: desk-classify-mail.ts.");
  });

  it("holds local and unknown content out of every cloud classifier context", async () => {
    const command = { command: ["classifier"], timeoutSeconds: 5, maxPerPass: 10 };
    const seen: ClassifierRequest[] = [];
    const c = new MailClassifier(command, async (req) => { seen.push(req); return { category: "fyi", reason: "Personal fixture." }; }, quiet, () => NOW, new MailSimilarity(undefined));
    const areas = [ { id: "personal", label: "Personal", color: "", policy: "cloud" as const, repos: [], goals: [] }, { id: "company", label: "Company", color: "", policy: "local" as const, repos: [], goals: [] } ];
    const sources = [ ["personal-mail", "personal"], ["work-mail", "company"], ["unknown-mail", null], ["personal-calendar", "personal"], ["work-calendar", "company"] ].map(([id, area]) => ({ id: id ?? "", ...(area ? { area } : {}), command: [id ?? ""], everySeconds: 300, timeoutSeconds: 5 }));
    const scopedRunner: CommandRunner = async ([id]) => JSON.stringify(id?.endsWith("calendar") ? { events: [{ ...KUNDEN, id: id, title: id === "personal-calendar" ? "Personal gathering" : "COMPANY_CALENDAR_SENTINEL" }] } : { items: [{ ...NEWSLETTER, id: id, account: id, subject: id === "personal-mail" ? "Personal fixture" : "COMPANY_MAIL_SENTINEL" }] });
    for (const sourceId of ["personal-mail", "work-mail", null]) logMailDecision(db, { messageId: `history-${sourceId}`, account: sourceId, sourceId, sender: "news@grimm.example", senderDomain: "grimm.example", listId: null, category: "fyi", subject: sourceId === "personal-mail" ? "Personal history" : "COMPANY_HISTORY_SENTINEL", summary: null }, "kept", "correction", NOW - 1000);
    const noteThread = (area: string, text: string) => `---\ntype: question\nareas: [${area}]\nstate: active\nopened: 2026-10-31\n---\n\n## Question\n\n${area} question\n\n## Where I stand\n\nExploring.\n\n## Ivy’s notes\n\n### 2026-10-31T08:00:00Z\ntrigger: synthetic\nmodel: fixture\n\n${text}\n`;
    expect(parseThreadFile("threads/personal.md", noteThread("personal", "Personal note"))).toMatchObject({ ok: true, value: { notes: [{ text: "Personal note" }] } });
    const dir = seedStudioRepo("cloud-scope-", { personal: noteThread("personal", "Personal note"), company: noteThread("company", "COMPANY_NOTE_SENTINEL"), unknown: noteThread("unknown", "COMPANY_UNKNOWN_NOTE_SENTINEL") });
    try { await composeDesk(db, { ...DESK, areas, sources, studio: { dir, maxActive: 5 }, mailClassifier: command }, undefined, { now: NOW, sourceCache: new SourceCache(scopedRunner), mailClassifier: c }); }
    finally { rmSync(dir, { recursive: true, force: true }); }
    await c.kick(db, { now: NOW, mail: [], events: [], vips: [] });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.sourcePolicy).toBe("cloud");
    expect(seen[0]?.mail.account).toBe("personal-mail");
    expect(seen[0]?.meetings).toHaveLength(1);
    expect(seen[0]?.notes).toHaveLength(1);
    expect(seen[0]?.notes?.[0]?.areas).toEqual(["personal"]);
    expect(seen[0]?.corrections).toHaveLength(1);
    expect(seen[0]?.examples).toHaveLength(1);
    expect(JSON.stringify(seen)).not.toContain("COMPANY_");
  });

  it("ignores cached classifications when no classifier is configured", async () => {
    const c = new MailClassifier(CONFIG, async () => ({ category: "action", reason: "Do it." }), quiet);
    await c.kick(db, { now: NOW, mail: [{ ...NEWSLETTER }], events: [], vips: [] });
    const { mailClassifier: _off, ...plain } = DESK;
    const view = await composeDesk(db, plain, undefined, { now: NOW, sourceCache: new SourceCache(runner), mailClassifier: c });
    expect(view.items.find((i) => i.key === "mail:n1")?.why).toMatch(/^It arrived /);
    expect(view.mailClassifier).toBeNull();
  });
});

describe("the OpenAI-compatible provider", () => {
  const request: ClassifierRequest = {
    mail: { id: "n1", from: NEWSLETTER.from, subject: NEWSLETTER.subject, firstParagraph: "", receivedAt: NEWSLETTER.receivedAt }, meetings: [], vips: [], unimportant: [],
    corrections: [{ kind: "mail", source: "ops@stats.example", mode: "keep", label: "“Weekly numbers” from ops@stats.example: the person would keep it" }],
    examples: [{ category: "bulk", subject: "Weekly numbers", summary: "The numbers.", sender: "ops@stats.example", action: "archive", decidedAt: "2026-10-30T08:00:00.000Z", similarity: 0.93, weight: 1 }],
    examplesBasis: "content",
  };

  it("posts the request as JSON with the key from the named env var and parses a fenced answer", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fake = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return Response.json({ choices: [{ message: { content: "```json\n{\"category\":\"bulk\",\"reason\":\"A newsletter.\"}\n```" } }] });
    }) as unknown as typeof fetch;
    const run = chatClassifier({ ...CONFIG, baseUrl: "https://llm.example/v1/", apiKeyEnv: "K" }, fake, async () => "sk-test");
    expect(await run(request, 1000, NOT_LOCAL_CONTENT)).toEqual({ category: "bulk", reason: "A newsletter." });
    expect(calls[0]?.url).toBe("https://llm.example/v1/chat/completions");
    expect((calls[0]?.init.headers as Record<string, string>).authorization).toBe("Bearer sk-test");
    const body = JSON.parse(calls[0]?.init.body as string) as { model: string; messages: { content: string }[] };
    expect(body.model).toBe("chat-fast");
    expect(body.messages).toEqual(buildMessages(request));
    const { examplesBasis: _basis, ...endpointRequest } = request;
    expect(JSON.parse(body.messages[1]?.content ?? "")).toEqual(endpointRequest);
    expect(body.messages[0]?.content).toContain("predictedAction");
  });

  it("trusts the configured CA file for a gateway with a private certificate", async () => {
    const ca = join(tmpdir(), `desk-ca-${process.pid}.pem`);
    await Bun.write(ca, "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n");
    let tls: unknown;
    const fake = (async (_url: string, init: RequestInit & { tls?: unknown }) => {
      tls = init.tls;
      return Response.json({ choices: [{ message: { content: "{\"category\":\"fyi\",\"reason\":\"News.\"}" } }] });
    }) as unknown as typeof fetch;
    try {
      await chatClassifier({ ...CONFIG, caFile: ca }, fake, async () => null)(request, 1000, NOT_LOCAL_CONTENT);
      expect(tls).toEqual({ ca: "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n" });
      await chatClassifier(CONFIG, fake, async () => null)(request, 1000, NOT_LOCAL_CONTENT);
      expect(tls).toBeUndefined();
      await expect(chatClassifier({ ...CONFIG, caFile: `${ca}.missing` }, fake, async () => null)(request, 1000, NOT_LOCAL_CONTENT)).rejects.toThrow(`the classifier CA file could not be read: ${ca}.missing`);
    } finally {
      await Bun.file(ca).delete();
    }
  });

  it("refuses to call without a configured key, and reports an HTTP error", async () => {
    let called = false;
    const fake = (async () => { called = true; return new Response("no", { status: 401 }); }) as unknown as typeof fetch;
    await expect(chatClassifier({ ...CONFIG, apiKeyFile: "/nope" }, fake, async () => null)(request, 1000, NOT_LOCAL_CONTENT)).rejects.toThrow("the classifier key was not found");
    expect(called).toBe(false);
    await expect(chatClassifier(CONFIG, fake, async () => null)(request, 1000, NOT_LOCAL_CONTENT)).rejects.toThrow("HTTP 401");
  });
});

describe("the classifier config", () => {
  const parse = (baseUrl: string) => McSchema.safeParse({ desk: { mail: { classifier: { baseUrl, model: "m" } } } }).success;

  it("needs https unless the endpoint is on loopback", () => {
    expect(parse("https://api.example/v1")).toBe(true);
    expect(parse("http://127.0.0.1:11434/v1")).toBe(true);
    expect(parse("http://llm.example/v1")).toBe(false);
  });
});

describe("Settings", () => {
  it("shows the provider read-only and whether its key was found", () => {
    expect(classifierLines({ kind: "endpoint", host: "api.spark.switch.ch", model: "coder", keyNeeded: true, keyFound: false }).join(" "))
      .toBe("A model sorts your inbox mail: coder at api.spark.switch.ch. Its API key was not found, so the Desk sorts mail by shared words until it is. Change it in the stack config.");
    expect(classifierLines(null)[0]).toMatch(/^The Desk sorts inbox mail by the words/);
  });
});

const REVIEW = event("r1", "Budget review", at("14:00", 1));
const REVIEW_KEY = "cal:work-calendar:r1";
const FAR = event("f1", "Offsite", at("10:00", 9));
const LINKS: EvidenceLinks = { mail: "message://%3C{ref}%3E", note: "https://notes.example/?nodeid={ref}" };

const ANNA = mail("m1", "Budget numbers", { from: { name: "Anna Muster", address: "anna@example.org" }, firstParagraph: "Here are the numbers.", url: "message://%3Cm1%3E" });


const itemFor = (stored: MailClassification, input: Partial<MailInput> = {}) => {
  saveClassification(db, "m1", stored, "coder", NOW);
  const [item] = mailItems({ now: NOW, mail: [ANNA], events: [REVIEW, FAR], vips: new Set(), classified: readClassifications(db, ["m1"]), links: LINKS, onDesk: new Set([REVIEW_KEY]), ...input });
  if (!item) throw new Error("no mail item");
  return item;
};

const storeRaw = (details: string): void => {
  db.query("INSERT INTO desk_mail_classes (message_id, category, meeting_key, reason, model, classified_at, details) VALUES (?, ?, ?, ?, ?, ?, ?)").run("m1", "reply", null, "Anna asks for a reply.", "coder", NOW, details);
};

describe("a mail item from a cached classification", () => {
  it("renders as before when the entry has no triage fields", () => {
    const item = itemFor({ category: "reply", reason: "Anna asks for a reply." });
    expect(item.detail.summary).toBe("Here are the numbers.");
    expect(item.detail.evidence).toBeUndefined();
    expect(item.suggestion).toBeUndefined();
    expect(item.actions.map((a) => [a.id, a.role])).toEqual([["open", "primary"], ["mail.unimportant", "secondary"], ["mail.snooze", "secondary"]]);
  });

  it("shows the summary, a suggestion line and each evidence entry as a link", () => {
    const item = itemFor({
      category: "reply",
      reason: "Anna asks for a reply.",
      summary: "Anna sends the Q4 numbers and asks whether they fit the plan.",
      suggestedAction: "reply",
      evidence: [
        { kind: "event", ref: REVIEW_KEY, title: "Budget review" },
        { kind: "mail", ref: "<prev@example.org>", title: "Q3 numbers" },
        { kind: "note", ref: "abc 1", title: "Budget plan" },
        { kind: "event", ref: "cal:work-calendar:f1", title: "Offsite" },
      ],
    });
    expect(item.detail.summary).toBe("Anna sends the Q4 numbers and asks whether they fit the plan.");
    expect(item.suggestion).toBe("Suggested: reply");
    expect(item.detail.evidence).toEqual([
      { kind: "event", title: "Budget review", eventKey: REVIEW_KEY },
      { kind: "mail", title: "Q3 numbers", url: "message://%3Cprev%40example.org%3E" },
      { kind: "note", title: "Budget plan", url: "https://notes.example/?nodeid=abc%201" },
      { kind: "event", title: "Offsite" },
    ]);
    expect(item.actions.filter((a) => a.role === "primary").map((a) => a.id)).toEqual(["open"]);
  });

  it("lists mail and note evidence without a link when no link template is configured", () => {
    const item = itemFor({ category: "fyi", reason: "News.", evidence: [{ kind: "mail", ref: "x@example.org", title: "Earlier mail" }] }, { links: {} });
    expect(item.detail.evidence).toEqual([{ kind: "mail", title: "Earlier mail" }]);
  });

  it("makes showing the meeting the primary action for link-meeting", () => {
    const item = itemFor({ category: "meeting", meetingKey: REVIEW_KEY, reason: "It is about the budget review.", suggestedAction: "link-meeting" }, { trash: true });
    expect(item.actions.map((a) => [a.id, a.role])).toEqual([["meeting.show", "primary"], ["open", "secondary"], ["mail.trash", "secondary"]]);
    expect(item.actions[0]?.target).toBe(REVIEW_KEY);
    expect(item.suggestion).toBeUndefined();
  });

  it("adds no Show on the meeting for a meeting that is not on the Desk", () => {
    const item = itemFor({ category: "meeting", meetingKey: REVIEW_KEY, reason: "It is about the budget review.", suggestedAction: "link-meeting" }, { onDesk: new Set() });
    expect(item.actions[0]).toMatchObject({ id: "open", role: "primary" });
    expect(item.actions.some((a) => a.id === "meeting.show")).toBe(false);
  });

  it("keeps Seen, delete primary on an fyi mail that suggests link-meeting", () => {
    const item = itemFor({ category: "fyi", meetingKey: REVIEW_KEY, reason: "For the review.", suggestedAction: "link-meeting" }, { trash: true });
    expect(item.actions[0]).toMatchObject({ id: "mail.seen", role: "primary" });
    expect(item.actions.some((a) => a.id === "meeting.show")).toBe(false);
  });

  it("adds no action and no line for link-meeting without a meeting on the Desk", () => {
    const item = itemFor({ category: "reply", reason: "Anna asks.", suggestedAction: "link-meeting" });
    expect(item.actions.some((a) => a.id === "meeting.show")).toBe(false);
    expect(item.suggestion).toBeUndefined();
  });

  it("drops an unknown suggestion and unknown evidence kinds but keeps the rest", () => {
    storeRaw(JSON.stringify({
      summary: "Anna wants an answer.",
      suggestedAction: "forward",
      evidence: [{ kind: "chat", ref: "c1", title: "A chat" }, { kind: "note", ref: "n1", title: "Plan" }],
    }));
    const [item] = mailItems({ now: NOW, mail: [ANNA], events: [], vips: new Set(), classified: readClassifications(db, ["m1"]), links: LINKS });
    expect(item?.detail.summary).toBe("Anna wants an answer.");
    expect(item?.suggestion).toBeUndefined();
    expect(item?.detail.evidence).toEqual([{ kind: "note", title: "Plan", url: "https://notes.example/?nodeid=n1" }]);
  });

  it("renders as before when the stored details are not readable", () => {
    storeRaw("{not json");
    const [item] = mailItems({ now: NOW, mail: [ANNA], events: [], vips: new Set(), classified: readClassifications(db, ["m1"]) });
    expect(item?.detail.summary).toBe("Here are the numbers.");
    expect(item?.why).toBe("Anna asks for a reply.");
  });

  it("ignores triage fields on a mail from a sender marked unimportant", () => {
    const item = itemFor({ category: "reply", reason: "Anna asks.", summary: "A summary.", suggestedAction: "reply" }, { unimportant: new Set(["anna@example.org"]) });
    expect(item.detail.summary).toBe("Here are the numbers.");
    expect(item.suggestion).toBeUndefined();
  });
});

describe("the evidence link config", () => {
  const parse = (mailTemplate: string) => McSchema.safeParse({ desk: { mail: { links: { mail: mailTemplate } } } }).success;

  it("needs a URL scheme, {ref}, and no script or data URL", () => {
    expect(parse("message://%3C{ref}%3E")).toBe(true);
    expect(parse("message://%3C%3E")).toBe(false);
    expect(parse("javascript:alert('{ref}')")).toBe(false);
    expect(parse("data:text/html,{ref}")).toBe(false);
    expect(parse("{ref}")).toBe(false);
  });
});
