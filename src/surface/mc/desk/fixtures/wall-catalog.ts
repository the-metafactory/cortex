import type { DeskOptions } from "../compose";
import { DEFAULT_SETTINGS } from "../../../../balance";
import { saveBalanceState } from "../balance-store";
import { DESK_PROJECTS_PATH } from "../../../../desk-api/routes";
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

export async function catalogFixture(areas: DeskOptions["areas"] = [{ id: "demo", label: "Demo", color: "blue", repos: [], goals: [] }]) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "wall-catalog-"));
  const home = join(root, "soma");
  const somaBin = join(root, "soma-cli");
  const output = join(home, "response");
  await mkdir(home);
  await writeFile(somaBin, `#!/bin/sh
[ "$#" = 5 ] && [ "$1" = goal ] && [ "$3" = --wording ] && [ "$4" = --soma-home ] || exit 2
[ "$2" = projects ] && exec cat "$5/projects"
[ "$2" = catalog ] || exit 2
exec cat "$5/response"
`, { mode: 0o700 });
  const response = {
    version: 1,
    coverage: { missions: "ready", goals: "ready" },
    records: ["Service", "Hidden mission"].map((title, index) => ({
      id: "M" + String(index + 1), kind: "mission", title, lifecycle: "unknown", source: "soma",
    })),
    links: [] as { from: string; to: string }[],
  };
  const answer = (payload: unknown = response) => writeFile(output, JSON.stringify(payload));
  await answer();
  function start(principals = [principal], catalogHome = home, projectEdits = false) {
    const db = initDatabase(join(root, "mc.db"));
    const server = startServer({
      ...DEFAULT_CONFIG, port: 0, governance: { principals, localPrincipal: principal },
    }, db, { desk: { enabled: true, displayName: "", topN: 5, rangerUrl: "", areas, sources: [], somaBin, catalogHome, projectEdits } });
    const url = `http://127.0.0.1:${server.port}${wallRoutes.catalog}`;
    const stop = () => { server.stop(true); db.close(); };
    return { db, url, stop };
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
    home, output, somaBin, response, answer, root, request, view,
    database: () => service.db,
    projectsUrl: () => new URL(DESK_PROJECTS_PATH, service.url).href,
    restart(principals?: string[], path?: string, projectEdits?: boolean) { service.stop(); service = start(principals, path, projectEdits); },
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

export function seedDiscoveryTask(db: Parameters<typeof saveBalanceState>[0], done = false, hidden?: boolean) {
  const row = { title: "Demo", weight: 50, ordering: "parallel" as const };
  const task = { ...row, id: "entry", done, title: "Review draft", children: [] };
  const tasks = hidden === undefined ? [task] : [task, { ...task, id: "hidden", title: "Private task", done: hidden }];
  saveBalanceState(db, {
    outline: { ...row, id: "base", children: [{ ...row, id: "area:demo", children: tasks }] },
    log: [], dayState: null, settings: DEFAULT_SETTINGS, history: { deficits: {}, lastSurfaced: {} },
  });
  return task;
}
