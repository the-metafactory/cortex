import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { WallRegistry, wallConfig, wallCommand } from "../wall-registry";
import { projectWall } from "../wall-audience";
import { DAY_MS } from "../time";

const display = { displayId: "hall", name: "Hall", audience: "public", ceiling: "office" } as const;
const target = { displayId: display.displayId };
function approve(registry: WallRegistry) {
  const response = registry.manage({ op: "rotate", ...target });
  if (!response?.challenge) throw new Error("Approval failed");
  return response.challenge;
}

test("configured policy bounds pairing, active leases, rotation, restart and revocation", () => {
  using db = new Database(":memory:");
  let now = Date.now();
  const open = () => new WallRegistry(db, [display], () => now);
  const registry = open();
  expect(registry.manage({ op: "register", ...display })).toBeNull();
  const expired = approve(registry);
  now += 120_000;
  expect(registry.pair(expired)).toBeNull();
  const code = approve(registry);
  const pair = registry.pair(code);
  if (!pair) throw new Error("Pairing failed");
  expect(registry.pair(code)).toBeNull();
  expect(db.serialize().includes(Buffer.from(pair.credential))).toBe(false);
  expect(registry.resolve(pair.credential)?.audience).toBe("public");
  expect(registry.manage({ op: "setAudience", ...target, audience: "personal" })).toBeNull();
  expect(registry.manage({ op: "setAudience", ...target, audience: "office" })).toEqual({ ok: true });
  const authority = open().resolve(pair.credential);
  const facts = { records: [], measurements: [], links: [] };
  expect(projectWall(authority, facts, now)?.audience).toBe("office");
  expect(projectWall(authority, facts, now + 30_000)).toBeNull();
  const replacement = approve(registry);
  expect(registry.resolve(pair.credential)).toBeNull();
  const rotated = registry.pair(replacement);
  if (!rotated) throw new Error("Rotation failed");
  expect(registry.resolve(rotated.credential)?.audience).toBe("public");
  registry.manage({ op: "revoke", ...target });
  expect(open().resolve(rotated.credential)).toBeNull();
  const pending = approve(registry);
  registry.manage({ op: "revoke", ...target });
  expect(registry.pair(pending)).toBeNull();
});

test("expiry caps the final lease and removing configuration retires the binding", () => {
  using db = new Database(":memory:");
  let now = Date.now();
  const registry = new WallRegistry(db, [display], () => now);
  const pair = registry.pair(approve(registry));
  if (!pair) throw new Error("Pairing failed");
  now += 30 * DAY_MS - 1;
  expect(registry.resolve(pair.credential)?.lease.expiresAt).toBe(now + 1);
  now++;
  expect(registry.resolve(pair.credential)).toBeNull();
  const active = registry.pair(approve(registry));
  if (!active) throw new Error("Pairing failed");
  expect(new WallRegistry(db, [], () => now).resolve(active.credential)).toBeNull();
});

test("invalid and ambiguous policies are refused", () => {
  expect(wallCommand.safeParse({ ...display, op: "register", audience: "personal" }).success).toBe(false);
  expect(wallConfig.safeParse({ port: 1234, displays: [display, display] }).success).toBe(false);
});
