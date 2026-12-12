import { strict as assert } from "node:assert";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Page } from "playwright";
import { runWithTemporaryHome } from "./probe-temp-home";
import { wallRig } from "../src/surface/mc/testing/wall-rig";
import { wallRoutes } from "../src/surface/mc/api/wall-routes";

const { session, pair, displays } = wallRoutes;
const contract = "/api/desk/contract";

async function call(page: Page, path: string, command?: unknown, extra?: Record<string, string>) {
  return page.evaluate(async ({ path, command, extra }) => {
    const response = await fetch(path, command ? {
      method: "POST", headers: { "content-type": "application/json", ...extra }, body: JSON.stringify(command),
    } : {});
    const data = response.headers.get("content-type")?.includes("application/json")
      ? await response.json() as { audience?: string; challenge?: string } : {};
    return { status: response.status, data };
  }, { path, command, extra });
}

async function crossRead(page: Page, url: string) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Network.enable");
  let target: string | undefined;
  let status: number | undefined;
  cdp.on("Network.requestWillBeSent", event => {
    if (event.request.url === url) target = event.requestId;
  });
  cdp.on("Network.responseReceivedExtraInfo", event => {
    if (event.requestId === target) status = event.statusCode;
  });
  await page.evaluate(async path => {
    try {
      await fetch(path, { mode: "no-cors", credentials: "include", referrerPolicy: "no-referrer" });
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
    }
  }, url);
  await cdp.detach();
  assert.equal(status, 403);
}

await runWithTemporaryHome(import.meta.path, async () => {
  const dir = mkdtempSync(join(tmpdir(), "display-ui-"));
  writeFileSync(join(dir, "wall.html"), "<main>Display</main>");
  writeFileSync(join(dir, "index.html"), "<main>Day</main>");
  using rig = wallRig(undefined, undefined, { dir });
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext();
    const day = await context.newPage();
    const wall = await context.newPage();
    await day.goto(rig.day);
    await day.evaluate(origin => {
      const link = document.createElement("a");
      link.href = origin;
      link.textContent = "Open Wall";
      document.body.append(link);
    }, rig.origin);
    await day.getByRole("link", { name: "Open Wall" }).click();
    assert.equal(await day.locator("main").innerText(), "Display");
    assert.equal(day.url(), rig.origin + "/");
    await day.goto(rig.day + contract);
    await context.addCookies([{ url: rig.day, name: "day", value: "synthetic" }]);
    await wall.goto(rig.origin + session);
    const read = () => call(wall, session);
    assert.equal((await read()).data.audience, "public");
    const hostile = await browser.newContext({ bypassCSP: true });
    const foreignWall = await hostile.newPage();
    const foreignDay = await hostile.newPage();
    await foreignWall.goto(rig.origin + session);
    await foreignDay.goto(rig.day + contract);
    await crossRead(foreignWall, rig.day + contract);
    await crossRead(foreignDay, rig.origin + session);
    for (const path of ["/ws", "/ws/desk/live-work"]) {
      for (const [page, origin, expected] of [[day, rig.day, 101], [foreignWall, rig.origin, 403]] as const) {
        assert.equal(await rig.upgrade(path, origin), expected);
        const connected = await page.evaluate(url => new Promise<boolean>(resolve => {
          const ws = new WebSocket(url);
          ws.onopen = () => { ws.close(); resolve(true); };
          ws.onerror = () => resolve(false);
        }), rig.day.replace("http:", "ws:") + path);
        assert.equal(connected, expected === 101);
      }
    }
    await hostile.close();
    const target = { displayId: "screen" };
    const register = { ...target, op: "register", name: "Screen", audience: "public", ceiling: "office" };
    const manage = (command: unknown) => call(day, displays, command, rig.otp());
    assert.equal((await call(day, displays, register)).status, 403);
    assert.equal((await call(wall, displays, register)).status, 404);
    const { challenge } = (await manage(register)).data;
    assert.ok(challenge);
    assert.equal((await call(wall, pair, { challenge, audience: "personal" })).status, 400);
    assert.equal((await call(wall, pair, { challenge })).status, 204);
    assert.equal((await call(wall, pair, { challenge })).status, 403);
    const display = (await context.cookies(rig.origin))[0];
    assert.ok(display && display.httpOnly && display.secure && display.sameSite === "Strict");
    assert.ok(!(await context.cookies(rig.day)).some(cookie => cookie.name === display.name));
    assert.ok(await wall.evaluate(() => !document.cookie && !localStorage.length && !sessionStorage.length));
    const cookie = display.name + "=" + display.value;
    for (const path of [contract, displays, "/api/desk", "/api/desk/create"]) {
      const method = path.endsWith("create") ? "POST" : "GET";
      assert.equal((await fetch(rig.day + path, { method, headers: { cookie } })).status, 403);
    }
    const elevate = { ...target, op: "setAudience", audience: "office" };
    assert.equal((await call(day, displays, elevate)).status, 403);
    assert.equal((await manage({ ...elevate, audience: "personal" })).status, 403);
    assert.equal((await read()).data.audience, "public");
    assert.equal((await manage(elevate)).status, 200);
    assert.equal((await read()).data.audience, "office");
    rig.restart();
    await day.goto(rig.day + contract);
    assert.equal((await read()).data.audience, "office");
    assert.equal((await manage({ ...elevate, audience: "public" })).status, 200);
    assert.equal((await read()).data.audience, "public");
    assert.equal((await manage({ ...target, op: "revoke" })).status, 200);
    assert.equal((await read()).status, 401);
    rig.restart();
    await day.goto(rig.day + contract);
    assert.equal((await read()).status, 401);
    assert.equal((await call(day, contract)).status, 200);
    console.log("Wall Chromium passed: isolated origins, pairing, replay, ceiling, restart, revocation and independent Day");
  } finally {
    await browser.close();
  }
});
