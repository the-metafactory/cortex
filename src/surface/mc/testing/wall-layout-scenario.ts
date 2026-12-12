import { strict as assert } from "node:assert";
import type { WallLayoutDocument, WallLayoutRequest, WallLayoutResponse } from "../../../desk-api";
import { DESK_API_VERSION } from "../../../desk-api";
import { wallRoutes } from "../api/wall-routes";
import { wallRig } from "./wall-rig";

export async function exerciseWallLayouts() {
  using rig = wallRig();
  const displayId = "hall";
  const read = { op: "read", displayId } as const;
  const { host, port } = new URL(rig.origin);
  const listener = "http://127.0.0.1:" + port;
  const wall = { host, origin: rig.origin };
  const post = (url: string, data: unknown, headers: Record<string, string>) => fetch(url, {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(data),
  });
  const manage = (data: unknown) => post(rig.day + wallRoutes.displays, data, rig.otp());
  const request = (data: WallLayoutRequest) => post(rig.day + wallRoutes.layouts, data, rig.otp());
  const success = async (data: WallLayoutRequest) => {
    const response = await request(data);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("x-desk-api-version"), DESK_API_VERSION);
    return await response.json() as WallLayoutResponse;
  };
  const save = (document: WallLayoutDocument): WallLayoutRequest => ({
    op: "save", displayId, requestId: crypto.randomUUID(), document,
  });
  const registration = await manage({ op: "register", displayId, name: "Hall", audience: "office", ceiling: "office" });
  const { challenge } = await registration.json() as { challenge: string };
  assert.equal((await request(read)).status, 403);
  const paired = await post(listener + wallRoutes.pair, { challenge }, wall);
  assert.equal(paired.status, 204);
  const cookie = paired.headers.get("set-cookie")?.split(";")[0];
  assert.ok(cookie);
  assert.equal((await post(rig.day + wallRoutes.layouts, read, {})).status, 403);
  const { document, presets } = await success(read);
  assert.deepEqual(document.layouts[0]?.panels, presets.operational);
  const morning = { id: "new:1", name: "Morning", preset: "overview" as const, panels: presets.overview };
  const create = save({ ...document, active: morning.id, layouts: [...document.layouts, morning] });
  const first = (await success(create)).document;
  assert.notEqual(first.active, morning.id);
  const savedMorning = { ...morning, id: first.active };
  const originalLayouts = [...document.layouts, savedMorning];
  assert.deepEqual(first.layouts, originalLayouts);
  const editedPanels = presets.overview.filter(panel => panel.id !== "needs-you");
  assert.equal(editedPanels.length, presets.overview.length - 1);
  const editedLayouts = [...document.layouts, { ...savedMorning, panels: editedPanels }];
  const update = save({ ...first, layouts: editedLayouts });
  assert.equal((await post(listener + wallRoutes.layouts, update, { ...wall, cookie })).status, 404);
  assert.equal((await post(rig.day + wallRoutes.layouts, update, { ...rig.otp(), cookie })).status, 403);
  const second = (await success(update)).document;
  assert.notEqual(second.revision, first.revision);
  const expected = { ...first, revision: second.revision, layouts: editedLayouts };
  assert.deepEqual(second, expected);
  assert.equal((await request(save(first))).status, 409);
  rig.restart();
  assert.deepEqual((await success(read)).document, expected);
  assert.deepEqual((await success(update)).document, expected);
  const reset = await success(save({ ...expected, layouts: originalLayouts }));
  assert.notEqual(reset.document.revision, expected.revision);
  const restored = { ...first, revision: reset.document.revision, layouts: originalLayouts };
  assert.deepEqual(reset.document, restored);
  assert.deepEqual((await success(read)).document, restored);
  assert.equal((await manage({ op: "revoke", displayId })).status, 200);
  assert.equal((await request(update)).status, 403);
  assert.equal((await request(save(reset.document))).status, 403);
  assert.equal((await request(read)).status, 403);
}
