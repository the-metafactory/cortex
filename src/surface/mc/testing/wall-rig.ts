import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEnrollment, writeEnrollment } from "../../../common/step-up/enrollment";
import { base32Decode, hotp, totpStep } from "../../../common/step-up/totp";
import { STEP_UP_HEADER } from "../api/step-up-mfa";
import { loadConfig } from "../config";
import { initDatabase } from "../db/init";
import { startServer } from "../server";

export function wallRig() {
  const dir = mkdtempSync(join(tmpdir(), "wall-mc-"));
  const secretPath = join(dir, "enrollment.json");
  const path = join(dir, "mission-control.yaml");
  const enrollment = createEnrollment(new Date().toISOString());
  writeEnrollment(secretPath, enrollment);
  const owner = "owner@example.test";
  function open(port = 0) {
    writeFileSync(path, JSON.stringify({
      governance: { principals: [owner], local_principal: owner, stepUp: { secretPath } },
      port: 0, wall: { port }, db: { path: join(dir, "test.db") },
    }));
    const config = loadConfig(path);
    const db = initDatabase(config.db.path);
    const ctx = startServer(config, db);
    const origin = ctx.wallOrigin;
    if (!origin) throw new Error("Display listener missing");
    return { origin, day: `http://127.0.0.1:${ctx.port}`, close() { ctx.stop(true); db.close(); } };
  }
  let active = open();
  return {
    get day() { return active.day; },
    get origin() { return active.origin; },
    otp: () => ({ [STEP_UP_HEADER]: hotp(base32Decode(enrollment.secret), totpStep(Date.now())) }),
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
