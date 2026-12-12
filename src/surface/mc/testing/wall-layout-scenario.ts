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
  const update = save({
    ...first, layouts: first.layouts.map(row => row.id === first.active ? { ...row, panels: row.panels.slice(1) } : row),
  });
  assert.equal((await post(listener + wallRoutes.layouts, update, { ...wall, cookie })).status, 404);
  assert.equal((await post(rig.day + wallRoutes.layouts, update, { ...rig.otp(), cookie })).status, 403);
  const second = (await success(update)).document;
  assert.notEqual(second.revision, first.revision);
  assert.equal((await request(save(first))).status, 409);
  rig.restart();
  assert.deepEqual((await success(update)).document, second);
  assert.deepEqual((await success(read)).document, second);
  const active = second.layouts.find(row => row.id === second.active);
  assert.ok(active);
  const reset = await success(save({ ...second, layouts: [{ ...active, panels: presets[active.preset] }] }));
  assert.deepEqual(reset.document.layouts, [{ ...morning, id: active.id }]);
  assert.equal((await manage({ op: "revoke", displayId })).status, 200);
  assert.equal((await request(update)).status, 403);
  assert.equal((await request(save(reset.document))).status, 403);
  assert.equal((await request(read)).status, 403);
}
