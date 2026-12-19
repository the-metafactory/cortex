import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { loadMeta, saveMeta } from "../desk/balance-sync";
import { addVip } from "../desk/vips";
import { saveClassification } from "../desk/classify";
import { expect, test } from "bun:test";
import type { AttentionRequest, AttentionResponse, DeskView } from "../../../desk-api";
import { DESK_ATTENTION_PATH } from "../../../desk-api/routes";
import { DEFAULT_CONFIG } from "../config";
import { initDatabase } from "../db/init";
import { startDeskPushes } from "../desk/push";
import { HandledLedger } from "../desk/actions";
import type { DeskOptions } from "../desk/compose";
import { startServer } from "../server";
import { FakeTransport, MIN, NOW, RULES, vipMail } from "./desk-interrupt-fixture";

function fixture(authorized: boolean, browserOnly = false, classify = false, later = 30, initial = NOW, filename = ":memory:") {
  let clock = initial;
  const principal = "owner@example.invalid";
  const db = initDatabase(filename);
  const items: (ReturnType<typeof vipMail> & { dueAt?: string })[] = [{ ...vipMail("later", NOW - MIN), dueAt: new Date(NOW + later * MIN).toISOString() }, { ...vipMail("today", NOW - MIN), dueAt: new Date(NOW + 7 * MIN).toISOString() }];
  if (classify) {
    items[1] = vipMail("today", NOW - MIN);
    for (const { id } of items) saveClassification(db, id, { category: "action", reason: "Due", deadline: new Date(NOW + 7 * MIN).toISOString() }, "fixture", NOW);
  }
  const desk: DeskOptions = {
    ...(classify ? { mailClassifier: { baseUrl: "http://127.0.0.1:1/v1", model: "fixture", timeoutSeconds: 1, maxPerPass: 1 } } : {}),
    enabled: true, displayName: "", topN: 5, rangerUrl: "", areas: [{ id: "work", label: "Work", color: "blue", repos: [], goals: [] }],
    interruptions: { ...RULES, transport: browserOnly ? "none" : RULES.transport, everySeconds: 3600 },
    sources: [{ id: "sample", command: ["echo", JSON.stringify({ items })], everySeconds: 86400, timeoutSeconds: 5 }],
  };
  const server = startServer({ ...DEFAULT_CONFIG, port: 0, hostname: "127.0.0.1", governance: { principals: authorized ? [principal] : ["other@example.invalid"], localPrincipal: principal } }, db, {
    deskNow: () => clock,
    desk,
  });
  const base = "http://127.0.0.1:" + String(server.port);
  const read = async () => (await fetch(base + "/api/desk")).json() as Promise<DeskView>;
  const post = (body: AttentionRequest, id: string = crypto.randomUUID(), headers: Record<string, string> = {}) =>
    fetch(base + DESK_ATTENTION_PATH, { method: "POST", headers: { "Content-Type": "application/json", "X-Request-Id": id, ...headers }, body: JSON.stringify(body) });
  const deliver = async (transport: FakeTransport) => {
    const loop = startDeskPushes(db, { options: desk, now: () => clock, ledger: new HandledLedger() }, undefined, () => transport);
    if (!loop) throw new Error("Expected a delivery loop");
    try { await loop.tick(); } finally { loop.stop(); }
  };
  return { db, deliver, read, post, advance: (time: number) => { clock = time; }, close: () => { server.stop(true); db.close(); } };
}

const morning = { phase: "personal", until: NOW + 10 * MIN } as const;

test("only the configured local stack principal may set attention", async () => {
  const rig = fixture(false);
  try {
    expect((await rig.post(morning)).status).toBe(403);
  } finally { rig.close(); }
});

test("a personal morning holds routine pushes, preserves timed obligations and expires without changing the plan", async () => {
  const rig = fixture(true);
  try {
    const before = await rig.read();
    expect((await rig.post(morning, undefined, { authorization: "Bearer display" })).status).toBe(403);
    expect((await rig.post({ ...morning, until: NOW })).status).toBe(400);
    const preview = await rig.post(morning);
    expect(preview.status).toBe(200);
    const { frame, version, confirmed } = await preview.json() as AttentionResponse;
    expect(confirmed).toBe(false);
    expect(frame.held).toEqual([{ key: "mail:later", reason: "personal" }]);
    expect(frame.shares).toContainEqual({ title: "Work", weight: 50 });
    expect((await rig.read()).attention).toBeUndefined();
    expect((await rig.post({ ...morning, phase: "work", version })).status).toBe(409);
    const id = crypto.randomUUID();
    const confirm = () => rig.post({ ...morning, version }, id);
    expect(await (await confirm()).json()).toMatchObject({ frame, confirmed: true, version });
    expect((await confirm()).status).toBe(200);
    expect((await rig.post({ ...morning, version })).status).toBe(409);
    const active = await rig.read();
    expect(active.attention).toEqual(frame);
    const transport = new FakeTransport();
    await rig.deliver(transport);
    expect(transport.sent.map(push => push.key)).toEqual(["mail:today"]);
    rig.advance(morning.until);
    const after = await rig.read();
    expect(after.attention).toBeUndefined();
    expect(after.myDay?.revision).toBe(before.myDay?.revision);
    expect(after.items.find(row => row.key === "mail:later")?.interrupt?.delivery).toBe("pending");
    await rig.deliver(transport);
    expect(transport.sent.map(push => push.key)).toEqual(["mail:today", "mail:later"]);
  } finally { rig.close(); }
});

test("an evening work preview must be recent and match the approved interval", async () => {
  const evening = NOW + 9 * 60 * MIN;
  const rig = fixture(true, false, false, 30, evening);
  try {
    const work = { phase: "work", until: evening + 60 * MIN } as const;
    const preview = async () => { await rig.read(); return (await rig.post(work)).json() as Promise<AttentionResponse>; };
    const first = await preview();
    rig.advance(evening + 6 * MIN);
    await rig.read();
    expect((await rig.post({ ...work, version: first.version })).status).toBe(409);
    const latest = await preview();
    expect((await rig.post({ ...work, version: latest.version })).status).toBe(200);
    expect((await rig.read()).attention?.phase).toBe("work");
    rig.advance(work.until);
    expect((await rig.read()).attention).toBeUndefined();
  } finally { rig.close(); }
});

test("browser-only notifications honor the same temporary holds", async () => {
  const rig = fixture(true, true);
  try {
    await rig.read();
    const { version } = await (await rig.post(morning)).json() as AttentionResponse;
    expect((await rig.post({ ...morning, version })).status).toBe(200);
    const view = await rig.read();
    expect(view.items.find(item => item.key === "mail:later")?.interrupt?.delivery).toBe("held");
    expect(view.items.find(item => item.key === "mail:today")?.interrupt?.delivery).toBe("off");
  } finally { rig.close(); }
});

test("planning uses the served classified deadline without writing mail rounds or any other records", async () => {
  const rig = fixture(true, true, true);
  try {
    const day = await rig.read();
    expect(day.items.find(item => item.key === "mail:today")?.dueFrom).toBe("classifier");
    const changes = () => rig.db.query("SELECT total_changes() AS n").get();
    const before = changes();
    const first = await (await rig.post(morning)).json() as AttentionResponse;
    expect(first.frame.held.map(row => row.key)).toEqual(["mail:later"]);
    const second = await (await rig.post(morning)).json() as AttentionResponse;
    expect((await rig.post({ ...morning, version: first.version })).status).toBe(409);
    expect((await rig.post({ ...morning, version: second.version })).status).toBe(200);
    expect(changes()).toEqual(before);
  } finally { rig.close(); }
});

test("only attention inputs invalidate Day across connections", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-attention-"));
  const file = join(dir, "desk.db");
  const rig = fixture(true, false, false, 30, NOW, file);
  const writer = new Database(file);
  try {
    await rig.read();
    writer.run("CREATE TABLE unrelated (id INTEGER)");
    const preview = await rig.post(morning);
    expect(preview.status).toBe(200);
    writer.run("INSERT INTO desk_item_defers(item_key,kind,title,wait,label,state,created_at) VALUES ('reminder:x','reminder','test','time','later','snoozed',?)", [NOW]);
    expect((await rig.post(morning)).status).toBe(409);
  } finally {
    writer.close();
    rig.close();
    rmSync(dir, { recursive: true });
  }
});

test("a deadline changed after loading Day requires a refresh before preview", async () => {
  const rig = fixture(true, true, true);
  try {
    await rig.read();
    saveClassification(rig.db, "today", { category: "action", reason: "changed" }, "fixture", NOW);
    expect((await rig.post(morning)).status).toBe(409);
  } finally { rig.close(); }
});

test("an outdated deadline invalidates a preview before the next poll", async () => {
  const rig = fixture(true);
  try {
    await rig.read();
    const { version } = await (await rig.post(morning)).json() as AttentionResponse;
    saveClassification(rig.db, "today", { category: "action", reason: "changed" }, "fixture", NOW);
    expect((await rig.post({ ...morning, version })).status).toBe(409);
  } finally { rig.close(); }
});

test("a long phase explains aged-out work without rearming expired alerts", async () => {
  const rig = fixture(true, false, false, 120);
  try {
    const work = { phase: "work", until: NOW + 90 * MIN } as const;
    await rig.read();
    const { version } = await (await rig.post(work)).json() as AttentionResponse;
    expect((await rig.post({ ...work, version })).status).toBe(200);
    rig.advance(NOW + 70 * MIN);
    expect((await rig.read()).attention?.held.map(row => row.key)).toContain("mail:later");
    const transport = new FakeTransport();
    await rig.deliver(transport);
    rig.advance(work.until);
    await rig.deliver(transport);
    expect(transport.sent).toEqual([]);
  } finally { rig.close(); }
});

test("active protection survives a competing interval and retries after the Day snapshot expires", async () => {
  const rig = fixture(true, false, false, -1440);
  addVip(rig.db, "boss@example.com", null, NOW);
  try {
    await rig.read();
    const { frame, version } = await (await rig.post(morning)).json() as AttentionResponse;
    expect(frame.held.map(item => item.key)).toContain("mail:later");
    const id = crypto.randomUUID();
    const confirm = () => rig.post({ ...morning, version }, id);
    expect((await confirm()).status).toBe(200);
    expect((await rig.post({ phase: "work", until: NOW + MIN })).status).toBe(409);
    rig.advance(NOW + 2 * MIN);
    expect(await (await confirm()).json()).toMatchObject({ version, confirmed: true, frame: morning });
    expect((await rig.post({ ...morning, version, phase: "work" }, id)).status).toBe(409);
    expect((await rig.read()).attention?.phase).toBe("personal");
    rig.advance(morning.until);
    expect((await confirm()).status).toBe(409);
  } finally { rig.close(); }
});

test("a plan changed after Day loaded cannot supply an obsolete preview", async () => {
  const rig = fixture(true);
  try {
    await rig.read();
    const meta = loadMeta(rig.db);
    saveMeta(rig.db, { ...meta, revision: meta.revision + 1 });
    expect((await rig.post(morning)).status).toBe(409);
    await rig.read();
    expect((await rig.post(morning)).status).toBe(200);
  } finally { rig.close(); }
});
