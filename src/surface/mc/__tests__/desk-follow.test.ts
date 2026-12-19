import { expect, test } from "bun:test";
import { followFixture } from "../desk/fixtures/follow";
import { loadMeta } from "../desk/my-day";
import { DAY_MS, startOfDay } from "../desk/time";

test("a local reminder task survives lost acknowledgment, exact replay and restart, then loses verification if removed", async () => {
  const s = await followFixture();
  try {
    const id = crypto.randomUUID();
    expect((await s.call(s.confirm, id)).status).toBe(200);
    s.restart();
    const replay = await s.call(s.confirm, id);
    const tasks = loadMeta(s.db()).inbox;
    expect(tasks).toHaveLength(1);
    expect(await replay.json()).toMatchObject({ receipt: { requestId: id, taskId: tasks[0]?.id, status: "created", due: false } });
    expect(await s.receipts()).toHaveLength(1);
    expect((await s.call({ ...s.confirm, checkAt: s.confirm.checkAt + 1 }, id)).status).toBe(409);
    expect(JSON.stringify(s.db().query("SELECT * FROM desk_follow").all())).not.toContain("print proof");
    s.db().run("UPDATE desk_my_day SET data = json_remove(data, '$.inbox[0]')");
    s.advance(60001);
    expect(await s.receipts()).toMatchObject([{ status: "unknown", due: true }]);
    s.advance(7 * DAY_MS);
    expect(await s.receipts()).toEqual([]);
  } finally { s.stop(); }
});

test("denied or stale confirmations cannot create a task", async () => {
  const s = await followFixture();
  try {
    expect((await s.call(s.confirm, undefined, { authorization: "Bearer display" })).status).toBe(403);
    expect((await s.call({ ...s.confirm, version: "0".repeat(64) })).status).toBe(409);
    s.close();
    expect((await s.call(s.confirm)).status).toBe(409);
    expect(loadMeta(s.db()).inbox).toHaveLength(0);
    expect(await s.receipts()).toEqual([]);
  } finally { s.stop(); }
});

test.each([0, 40000])("explicit retry recovers a 23:59:30 rollback after restart and %i ms", async elapsed => {
  const s = await followFixture(startOfDay(Date.now()) - 30000);
  try {
    s.db().run("CREATE TRIGGER refuse_task BEFORE UPDATE ON desk_my_day BEGIN SELECT RAISE(ABORT, 'busy'); END");
    const id = crypto.randomUUID();
    expect((await s.call(s.confirm, id)).status).toBe(503);
    s.db().run("DROP TRIGGER refuse_task");
    s.advance(elapsed);
    s.restart();
    expect(await s.receipts()).toMatchObject([{ status: "pending", due: false }]);
    expect(loadMeta(s.db()).inbox).toHaveLength(0);
    expect((await s.call(s.confirm, id, { authorization: "Bearer display" })).status).toBe(403);
    expect((await s.call({ ...s.confirm, checkAt: s.confirm.checkAt + 10 }, id)).status).toBe(409);
    expect(loadMeta(s.db()).inbox).toHaveLength(0);
    for (let n = 0; n < 2; n++) {
      expect(await (await s.call(s.confirm, id)).json()).toMatchObject({ receipt: { status: "created", requestId: id } });
    }
    expect(loadMeta(s.db()).inbox).toHaveLength(1);
    expect(await s.receipts()).toHaveLength(1);
  } finally { s.stop(); }
});

test("an existing mapping is verified once and unreadable task state reports unknown", async () => {
  const s = await followFixture();
  try {
    expect((await s.call(s.confirm)).status).toBe(200);
    const { conversationId, checkAt } = s.confirm;
    const preview = await s.call({ conversationId, checkAt });
    const result = await preview.json() as { preview: { existing: boolean; version: string } };
    expect(result.preview.existing).toBe(true);
    const follow = await s.call({ conversationId, checkAt, version: result.preview.version });
    expect(await follow.json()).toMatchObject({ receipt: { status: "existing" } });
    expect(loadMeta(s.db()).inbox).toHaveLength(1);
    s.db().run("UPDATE desk_my_day SET data = '[]'");
    expect(await s.receipts()).toMatchObject([{ status: "unknown" }, { status: "unknown" }]);
  } finally { s.stop(); }
});

test("a rolled-back intention becomes due but cannot resurrect a closed reminder", async () => {
  const s = await followFixture();
  try {
    const id = crypto.randomUUID();
    s.db().run("CREATE TRIGGER refuse_task BEFORE UPDATE ON desk_my_day BEGIN SELECT RAISE(ABORT, 'busy'); END");
    expect((await s.call(s.confirm, id)).status).toBe(503);
    s.db().run("DROP TRIGGER refuse_task");
    s.advance(60001);
    expect(await s.receipts()).toMatchObject([{ status: "pending", due: true }]);
    s.close();
    expect((await s.call(s.confirm, id)).status).toBe(409);
    expect(loadMeta(s.db()).inbox).toHaveLength(0);
  } finally { s.stop(); }
});
