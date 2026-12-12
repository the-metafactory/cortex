import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wallRoutes } from "../../api/wall-routes";
import { DEFAULT_CONFIG } from "../../config";
import { initDatabase } from "../../db/init";
import { startServer } from "../../server";
import type { wallCatalog } from "../wall-catalog";

type View = Extract<Awaited<ReturnType<typeof wallCatalog>>, { version: string }>;
const principal = "owner@example.invalid";

export async function catalogFixture() {
  const root = await mkdtemp(join(await realpath(tmpdir()), "wall-catalog-"));
  const home = join(root, "soma");
  const profile = join(home, "profile");
  const goals = join(profile, "goals");
  await mkdir(goals, { recursive: true });
  await writeFile(join(profile, "purpose.md"), "## Missions\n- M1: Service\n- M2: Hidden mission\n## Principles\n- Private\n");
  function start(principals = [principal], catalogHome = home) {
    const db = initDatabase(join(root, "mc.db"));
    const server = startServer({
      ...DEFAULT_CONFIG, port: 0, governance: { principals, localPrincipal: principal },
    }, db, { desk: { enabled: true, displayName: "", topN: 5, rangerUrl: "", areas: [], sources: [], catalogHome } });
    const url = `http://127.0.0.1:${server.port}${wallRoutes.catalog}`;
    const stop = () => { server.stop(true); db.close(); };
    return { url, stop };
  }
  let service = start();
  const request = (body?: unknown, headers: Record<string, string> = {}) => fetch(service.url, {
    method: body ? "POST" : "GET", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
  });
  async function view(body?: unknown) {
    const response = await request(body);
    if (response.status !== 200) throw new Error(`Catalog returned ${response.status}: ${await response.text()}`);
    return await response.json() as View;
  }
  return {
    home, profile, goals, root, request, view,
    restart(principals?: string[], path?: string) { service.stop(); service = start(principals, path); },
    async close() { service.stop(); await rm(root, { recursive: true, force: true }); },
  };
}

export const projectChange = (id: string) => ({
  op: "project", project: { id, title: "Service", lifecycle: "active", share: ["office"] },
});
export const assignmentChange = (from: string, to: string, primary = true) => ({
  op: "assign", from, to, primary, confirmed: true, weight: 0.5, share: ["office"],
});
export const publishChange = (id: string) => ({ op: "publish", id, share: ["office"] });
