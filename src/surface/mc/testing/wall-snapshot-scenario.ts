import { strict as assert } from "node:assert";
import type { WallCommand, WallSnapshot, WallCatalog, WallCatalogEdit, WallDisplays, WallLayoutResponse } from "../../../desk-api";
import { DESK_API_VERSION } from "../../../desk-api";
import { wallRoutes } from "../api/wall-routes";
import { connectWebSocket, waitUntil } from "../__tests__/fixtures/websocket-client";
import { wallRig } from "./wall-rig";

function watch(url: string, headers: Record<string, string>) {
  const client = connectWebSocket(url, headers);
  let code: number | undefined;
  client.ws.onclose = e => { code = e.code; };
  return { ...client, async rejected() {
    await waitUntil(() => code !== undefined, "socket retirement");
    assert.equal(code, 1008);
  } };
}

export async function exerciseWallSnapshot() {
  let started = false;
  let hold = false;
  using rig = wallRig({ enabled: true, displayName: "", topN: 5, rangerUrl: "", areas: [], sources: [] },
    () => {
      if (hold) { started = true; return new Promise<null>(() => undefined); }
      return { version: 1, observedAt: Date.now(), spotlightRunId: null, sources: [{ source: "soma", state: "ready" }],
        runs: [{ id: "run1", source: "soma", sessionId: "session", title: "Private run", state: "waiting", waitingOn: "principal" }] };
    });
  const { host, port } = new URL(rig.origin);
  const listener = "http://127.0.0.1:" + port;
  const wall = { host, origin: rig.origin };
  const post = (url: string, body: unknown, headers: Record<string, string> = {}) => fetch(url, {
    method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const displays = rig.day + wallRoutes.displays;
  const discovery = await (await fetch(displays)).json() as WallDisplays;
  assert.deepEqual(discovery, { origin: rig.origin, displays: [] });
  const manage = (command: WallCommand) => post(displays, command, rig.otp());
  const displayId = "lobby";
  const registration = await manage({ op: "register", displayId, name: "Lobby", audience: "personal", ceiling: "personal" });
  const { challenge } = await registration.json() as { challenge: string };
  const cookie = await rig.pair(challenge);
  const headers = { ...wall, cookie };
  const snapshot = listener + wallRoutes.snapshot;
  const socket = "ws://127.0.0.1:" + port + wallRoutes.changes;
  const read = async (identity: Record<string, string> = headers, query = "") => {
    const response = await fetch(snapshot + query, { headers: identity });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("x-desk-api-version"), DESK_API_VERSION);
    const body = await response.json() as WallSnapshot;
    assert.ok(body.expiresAt > body.observedAt && body.expiresAt <= body.observedAt + 30_000);
    return body;
  };
  const edit = async (change: WallCatalogEdit["change"]) => {
    const url = rig.day + wallRoutes.catalog;
    const { version } = await (await fetch(url)).json() as WallCatalog;
    assert.equal((await post(url, { change, expectedVersion: version })).status, 200);
  };
  const project = (id: string, share: ("public" | "office")[]) => edit({
    op: "project", project: { id, share, title: id, lifecycle: "active" },
  });
  await project("Pprivate", []);
  await project("Poffice", ["office"]);
  await project("Ppublic", ["public", "office"]);
  assert.deepEqual(await (await fetch(listener + wallRoutes.capabilities, { headers: wall })).json(), { version: 1 });
  const anonymous = await read(wall);
  assert.equal(anonymous.audience, "public");
  assert.deepEqual(anonymous.strategy?.records.map(row => row.id), ["Ppublic"]);
  assert.doesNotMatch(JSON.stringify(anonymous), /Pprivate|Poffice|Private run/);
  const personal = await read();
  assert.equal(personal.audience, "personal");
  assert.equal(personal.strategy?.totals.project, 3);
  assert.equal(personal.operational.liveWork?.runs[0]?.title, "Private run");
  assert.equal(personal.strategy.coverage.goals, "unavailable");
  assert.equal((await read(headers, "?view=current&horizon=now&comparison=previous-week")).strategy?.view, "current");
  for (const query of ["view=other", "horizon=bad", "comparison=last", "severity=yes", "audience=public", "view=current&view=current", "__proto__=x"]) {
    assert.equal((await fetch(snapshot + "?" + query, { headers })).status, 400);
  }
  assert.equal((await post(snapshot, {}, headers)).status, 404);
  assert.equal((await fetch(snapshot, { headers: { ...headers, origin: rig.day } })).status, 403);
  assert.equal((await fetch(listener + wallRoutes.changes, { headers: { host } })).status, 403);
  assert.equal((await fetch(rig.day + wallRoutes.snapshot, { headers: { cookie } })).status, 403);
  assert.equal(await connectWebSocket(socket, { ...headers, origin: rig.day }).opened(), false);
  assert.equal(await connectWebSocket(socket + "?view=other", headers).opened(), false);
  const first = watch(socket, headers);
  assert.equal(await first.opened(), true);
  hold = true;
  const pending = fetch(snapshot, { headers });
  await waitUntil(() => started, "pending snapshot");
  assert.equal((await manage({ op: "setAudience", displayId, audience: "office" })).status, 200);
  assert.equal((await pending).status, 401);
  await first.rejected();
  hold = false;
  const office = await read();
  assert.equal(office.audience, "office");
  assert.deepEqual(office.strategy?.records.map(row => row.id), ["Poffice", "Ppublic"]);
  assert.doesNotMatch(JSON.stringify(office), /Pprivate|Private run/);
  const second = watch(socket, headers);
  assert.equal(await second.opened(), true);
  const layouts = (body: unknown) => post(rig.day + wallRoutes.layouts, body, rig.otp());
  const layout = await layouts({ op: "read", displayId });
  const { document, presets } = await layout.json() as WallLayoutResponse;
  const save = (next: typeof document) => layouts({ op: "save", displayId, requestId: crypto.randomUUID(), document: next });
  const rename = await save({ ...document, layouts: document.layouts.map(row => ({ ...row, name: "Private label" })) });
  assert.equal(rename.status, 200);
  const renamed = await rename.json() as WallLayoutResponse;
  await project("Phidden", []);
  await Bun.sleep(80);
  assert.deepEqual(second.frames, []);
  await project("Pvisible", ["office"]);
  await second.waitForFrames(1);
  assert.deepEqual(second.frames, ["changed"]);
  const updated = await save({ ...renamed.document, layouts: renamed.document.layouts.map(row =>
    ({ ...row, preset: "overview", panels: presets.overview })) });
  assert.equal(updated.status, 200);
  await second.waitForFrames(2);
  assert.deepEqual(second.frames, ["changed", "changed"]);
  const refreshed = await read();
  assert.equal(refreshed.panels.length, 4);
  assert.doesNotMatch(JSON.stringify(refreshed), /Private label|live-work|needs-you|coming-up/);
  assert.equal((await manage({ op: "revoke", displayId })).status, 200);
  await second.rejected();
  assert.equal((await fetch(snapshot, { headers })).status, 401);
  assert.equal((await fetch(rig.day + wallRoutes.catalog)).status, 200);
}
