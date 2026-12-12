import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { DESK_API_VERSION } from "../../src/desk-api";
import { wallRoutes } from "../../src/desk-api/routes";
import { verifyWallRelease } from "../lib/wall-release";

const root = resolve(import.meta.dir, "../..");
const generated = resolve(root, "src/desk-api/generated");
const manifest = Bun.YAML.parse(await Bun.file(resolve(root, "arc-manifest.yaml")).text());
const api = await Bun.file(resolve(generated, "desk-api-contract.json")).json() as { routes: string[]; version: string };
const types = await Bun.file(resolve(generated, "desk-api.d.ts")).text();

test("Wall release checks the generated Desk routes, declarations and Arc version", () => {
  const release = verifyWallRelease(manifest, api, types);
  expect(release.desk).toBe(DESK_API_VERSION);
  expect(Bun.semver.order(release.cortex, "6.54.0")).toBeGreaterThanOrEqual(0);
  expect(() => verifyWallRelease({}, api, types)).toThrow();
  expect(() => verifyWallRelease(manifest, { ...api, version: "2.5.0" }, types)).toThrow();
  expect(() => verifyWallRelease(manifest, api, types.replace(DESK_API_VERSION, "2.5.0"))).toThrow("declaration version mismatch");
});

test.each([wallRoutes.snapshot, wallRoutes.changes, wallRoutes.capabilities])("release refuses a missing %s", path => {
  const routes = api.routes.filter(route => route !== "GET " + path);
  expect(() => verifyWallRelease(manifest, { ...api, routes }, types)).toThrow("Missing Wall route");
});
