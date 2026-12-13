import type { WallCommand } from "../../../desk-api";
import { randomBytes } from "node:crypto";
import { strict as assert } from "node:assert";
import { connectWebSocket, waitUntil } from "../__tests__/fixtures/websocket-client";
import { wallRoutes } from "../api/wall-routes";
import { createConnection } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEnrollment, writeEnrollment } from "../../../common/step-up/enrollment";
import { base32Decode, hotp, totpStep } from "../../../common/step-up/totp";
import { STEP_UP_HEADER } from "../api/step-up-mfa";
import { loadConfig } from "../config";
import { initDatabase } from "../db/init";
import type { LiveWorkAccess } from "../desk/live-work";
import type { DeskOptions } from "../desk/compose";
import { startServer } from "../server";

export function watchWallChanges(url: string, headers: Record<string, string>) {
  const client = connectWebSocket(url, headers);
  let code: number | undefined;
  client.ws.onclose = e => { code = e.code; };
  return { ...client, async rejected() {
    await waitUntil(() => code !== undefined, "socket retirement");
    assert.equal(code, 1008);
  } };
}

function upgradeStatus(day: string, route: string, origin: string) {
  const { host, hostname, port } = new URL(day);
  return new Promise<number>((resolve, reject) => {
    const socket = createConnection({ host: hostname, port: Number(port) });
    socket.setTimeout(3000, () => socket.destroy(new Error("WebSocket handshake timeout")));
    socket.once("error", reject);
    socket.once("close", () => { reject(new Error("Missing WebSocket handshake")); });
    socket.once("connect", () => {
      socket.write([
        `GET ${route} HTTP/1.1`, `Host: ${host}`, `Origin: ${origin}`,
        "Connection: Upgrade", "Upgrade: websocket", "Sec-WebSocket-Version: 13",
        `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}`, "", "",
      ].join("\r\n"));
    });
    let response = "";
    socket.on("data", (chunk: Buffer) => {
      response += chunk.toString("ascii");
      if (!response.includes("\r\n")) return;
      const status = /^HTTP\/1\.1 (\d{3}) /.exec(response)?.[1];
      if (status) resolve(Number(status));
      else reject(new Error("Invalid WebSocket handshake"));
      socket.destroy();
    });
  });
}

type Profile = Omit<Extract<WallCommand, { op: "register" }>, "op">;
type WorkProjects = import("zod").input<typeof import("../desk/wall-registry").wallConfig>["workProjects"];

export function wallRig(desk?: DeskOptions, liveWork?: LiveWorkAccess, ui?: { dir: string }, workProjects?: WorkProjects) {
  const dir = mkdtempSync(join(tmpdir(), "wall-mc-"));
  const secretPath = join(dir, "enrollment.json");
  const path = join(dir, "mission-control.yaml");
  const enrollment = createEnrollment(new Date().toISOString());
  writeEnrollment(secretPath, enrollment);
  const owner = "owner@example.test";
  function open(port = 0) {
    writeFileSync(path, JSON.stringify({
      governance: { principals: [owner], local_principal: owner, stepUp: { secretPath } },
      ui, port: 0, wall: { port, workProjects }, db: { path: join(dir, "test.db") },
    }));
    const config = loadConfig(path);
    const db = initDatabase(config.db.path);
    const ctx = startServer(config, db, { desk, liveWork });
    const origin = ctx.wallOrigin;
    if (!origin) throw new Error("Display listener missing");
    return { db, origin, day: `http://127.0.0.1:${ctx.port}`, notify: (principal: string) => { ctx.notifyLiveWorkChange(principal); },
      close() { ctx.stop(true); db.close(); } };
  }
  let active = open();
  const otp = () => ({ [STEP_UP_HEADER]: hotp(base32Decode(enrollment.secret), totpStep(Date.now())) });
  async function register(profile: Profile) {
    const response = await fetch(active.day + wallRoutes.displays, {
      method: "POST", headers: { ...otp(), "content-type": "application/json" },
      body: JSON.stringify({ op: "register", ...profile }),
    });
    assert.equal(response.status, 200, "Wall registration failed");
    const result: unknown = await response.json();
    assert.ok(result && typeof result === "object" && "challenge" in result &&
      typeof result.challenge === "string" && result.challenge.trim(), "Missing Wall pairing challenge");
    return result.challenge;
  }
  return {
    register,
    async registerAndPair(profile: Profile) {
      return this.pair(await register(profile));
    },
    async pair(challenge: string) {
      const { host, port } = new URL(active.origin);
      const paired = await fetch("http://127.0.0.1:" + port + wallRoutes.pair, {
        method: "POST", headers: { host, origin: active.origin, "content-type": "application/json" },
        body: JSON.stringify({ challenge }),
      });
      assert.equal(paired.status, 204);
      const cookie = paired.headers.get("set-cookie")?.split(";")[0];
      assert.ok(cookie);
      return cookie;
    },
    get day() { return active.day; },
    database: () => active.db,
    notifyLive(principal: string) { active.notify(principal); },
    get origin() { return active.origin; },
    upgrade: (route: string, origin: string) => upgradeStatus(active.day, route, origin),
    otp,
    restart() {
      const port = Number(new URL(active.origin).port);
      active.close();
      active = open(port);
    },
    [Symbol.dispose]() {
      active.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
