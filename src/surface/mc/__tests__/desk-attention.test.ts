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

function fixture(authorized: boolean, browserOnly = false) {
  let clock = NOW;
  const principal = "owner@example.invalid";
  const db = initDatabase(":memory:");
  const items = [{ ...vipMail("later", NOW - MIN), dueAt: new Date(NOW + 30 * MIN).toISOString() }, { ...vipMail("today", NOW - MIN), dueAt: new Date(NOW + 7 * MIN).toISOString() }];
  const desk: DeskOptions = {
    enabled: true, displayName: "", topN: 5, rangerUrl: "", areas: [{ id: "work", label: "Work", color: "blue", repos: [], goals: [] }],
    interruptions: { ...RULES, transport: browserOnly ? "none" : RULES.transport, everySeconds: 3600 },
    sources: [{ id: "sample", command: ["echo", JSON.stringify({ items })], everySeconds: 3600, timeoutSeconds: 5 }],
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
  return { deliver, read, post, advance: (time: number) => { clock = time; }, close: () => { server.stop(true); db.close(); } };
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
  const rig = fixture(true);
  try {
    const evening = NOW + 9 * 60 * MIN;
    rig.advance(evening);
    const work = { phase: "work", until: evening + 60 * MIN } as const;
    const preview = async () => (await rig.post(work)).json() as Promise<AttentionResponse>;
    const first = await preview();
    rig.advance(evening + 6 * MIN);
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
    const { version } = await (await rig.post(morning)).json() as AttentionResponse;
    expect((await rig.post({ ...morning, version })).status).toBe(200);
    const view = await rig.read();
    expect(view.items.find(item => item.key === "mail:later")?.interrupt?.delivery).toBe("held");
    expect(view.items.find(item => item.key === "mail:today")?.interrupt?.delivery).toBe("off");
  } finally { rig.close(); }
});
