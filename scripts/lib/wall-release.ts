import assert from "node:assert/strict";
import { z } from "zod";
import { DESK_API_VERSION } from "../../src/desk-api";
import { wallRoutes } from "../../src/desk-api/routes";

const manifest = z.object({ version: z.string().regex(/^\d+\.\d+\.\d+$/) });
const contract = z.object({ version: z.literal(DESK_API_VERSION), routes: z.array(z.string()) });

export function verifyWallRelease(arc: unknown, api: unknown, declarations: string) {
  const cortex = manifest.parse(arc).version;
  const desk = contract.parse(api);
  for (const path of [wallRoutes.snapshot, wallRoutes.changes, wallRoutes.capabilities]) {
    assert.ok(desk.routes.includes("GET " + path), "Missing Wall route " + path);
  }
  assert.ok(declarations.includes('export declare const DESK_API_VERSION = "' + desk.version + '";'), "Desk declaration version mismatch");
  return { cortex, desk: desk.version };
}
