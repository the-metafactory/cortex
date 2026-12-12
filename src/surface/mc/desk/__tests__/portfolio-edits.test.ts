import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFile, readFile } from "node:fs/promises";
import { catalogFixture, projectChange } from "../fixtures/wall-catalog";
import { DEFAULT_SETTINGS } from "../../../../balance";
import { saveBalanceState } from "../balance-store";
import { DESK_DISCOVERY_PATH, DESK_PROJECTS_PATH } from "../../../../desk-api/routes";

let fixture: Awaited<ReturnType<typeof catalogFixture>>;
const expectedRevision = "a".repeat(64);
const revision = "b".repeat(64);
const project = { id: "P1", title: "Orchard", lifecycle: "draft", parent: null, contributesTo: [], addGoals: [], excludeGoals: [] };
const change = { expectedRevision, confirmed: true, project };
const requestId = crypto.randomUUID();
const receipt = { requestId, projectId: project.id, previousRevision: expectedRevision, revision, appliedAt: "2026-01-01T00:00:00Z" };
const success = { version: 1, status: "applied", projects: [{ ...project, effectiveGoals: [] }], revision, receipt };
const submit = (payload: unknown = change, headers: Record<string, string> = {}) => fetch(fixture.projectsUrl(), {
  method: "POST", body: typeof payload === "string" ? payload : JSON.stringify(payload),
  headers: { "Content-Type": "application/json", "X-Request-Id": requestId, ...headers },
});

beforeEach(async () => {
  fixture = await catalogFixture();
  await writeFile(fixture.somaBin, `#!/bin/sh
if [ "$2" = catalog ]; then exec cat "$5/response"; fi
[ "$2" = project-edit ] || exit 2
input=$(cat)
case "$input" in
  *'"op":"read"'*) exec cat "$5/snapshot" ;;
esac
printf '%s' "$input" >> "$5/submission"
exec cat "$5/result"
`);
  await writeFile(fixture.home + "/snapshot", JSON.stringify({ version: 1, status: "missing", projects: [], revision: expectedRevision }));
  await writeFile(fixture.home + "/result", JSON.stringify(success));
});
afterEach(async () => { await fixture.close(); });

test("project edits require a separate opt-in and unambiguous confirmed principal input", async () => {
  expect(new URL(fixture.projectsUrl()).pathname).toBe("/api/desk/portfolio/projects");
  expect((await submit()).status).toBe(403);
  fixture.restart(undefined, fixture.home, true);
  expect((await submit(change, { authorization: "Bearer wall1_example" })).status).toBe(403);
  expect((await submit(change, { origin: "https://foreign.invalid" })).status).toBe(403);
  expect((await submit(change, { "X-Request-Id": "x" })).status).toBe(400);
  expect((await submit({ ...change, confirmed: false })).status).toBe(400);
  expect((await submit({ ...change, somaHome: "other" })).status).toBe(400);
  expect((await submit(JSON.stringify(change).replace("{", '{"confirmed":false,'))).status).toBe(400);
  expect(await Bun.file(fixture.home + "/submission").exists()).toBe(false);
});

test("an approved edit passes its request identity to Soma and returns only a matching receipt", async () => {
  fixture.restart(undefined, fixture.home, true);
  const response = await fixture.request(undefined, { "X-Desk-Portfolio": "1" });
  expect((await response.json()).portfolio).toEqual({ status: "ready", projects: [], editor: { revision: expectedRevision } });
  const legacy = await fixture.request({ expectedVersion: (await fixture.view()).version, change: projectChange("P1") });
  expect(legacy.status).toBe(409);
  const result = await submit();
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual({ status: "applied", receipt });
  expect(JSON.parse(await readFile(fixture.home + "/submission", "utf8"))).toEqual({ ...change, version: 1, requestId });
  await writeFile(fixture.home + "/result", JSON.stringify({ ...success, receipt: { ...receipt, requestId: crypto.randomUUID() } }));
  expect((await submit()).status).toBe(503);
  await writeFile(fixture.home + "/result", JSON.stringify({ version: 1, status: "conflict" }));
  expect((await submit()).status).toBe(409);
});

test("an inconsistent hierarchy withholds the editor and never reaches the write command", async () => {
  fixture.restart(undefined, fixture.home, true);
  await writeFile(fixture.home + "/snapshot", JSON.stringify({
    version: 1, status: "ready", revision: expectedRevision,
    projects: [{ ...project, parent: "Pmissing", effectiveGoals: [] }],
  }));
  const catalog = await fixture.request(undefined, { "X-Desk-Portfolio": "1" });
  expect(await catalog.json()).toMatchObject({ portfolio: { status: "unavailable", projects: [] } });
  expect((await submit()).status).toBe(503);
  expect(await Bun.file(fixture.home + "/submission").exists()).toBe(false);
});

test("JSON media types accept case and whitespace but reject other formats", async () => {
  fixture.restart(undefined, fixture.home, true);
  expect((await submit(change, { "Content-Type": "text/plain" })).status).toBe(415);
  expect((await submit(change, { "Content-Type": "Application/JSON ; charset=utf-8" })).status).toBe(200);
});

test("discovery declines unapproved changes and display callers before any strategy write", async () => {
  const url = () => new URL(DESK_DISCOVERY_PATH, fixture.projectsUrl());
  const send = (body: unknown, headers: Record<string, string> = {}) => fetch(url(), {
    method: "POST", body: typeof body === "string" ? body : JSON.stringify(body),
    headers: { "content-type": "application/json", "X-Request-Id": requestId, ...headers },
  });
  expect((await send({})).status).toBe(403);
  fixture.restart(undefined, fixture.home, true);
  expect((await send({}, { authorization: "Bearer token" })).status).toBe(403);
  expect((await send({}, { cookie: "__Host-cortex-wall=display" })).status).toBe(403);
  expect((await send({}, { origin: "https://foreign.invalid" })).status).toBe(403);
  expect((await (await fixture.request()).json()).portfolio).toBeUndefined();
  const response = await fixture.request(undefined, { "X-Desk-Portfolio": "1" });
  expect((await response.json()).portfolio.discovery).toBeUndefined();
  const full = await fixture.request(undefined, { "X-Desk-Portfolio": "1", "X-Desk-Discovery": "1" });
  const expectedVersion = (await full.json()).portfolio.discovery.version;
  const action = { kind: "refresh", repositories: ["github:github.com/example/media"], desk: false };
  const request = { approved: true, expectedVersion, action };
  expect((await send(request, { "X-Request-Id": "invalid" })).status).toBe(400);
  expect((await send({ ...request, approved: false })).status).toBe(400);
  expect((await send({ ...request, somaHome: "/private" })).status).toBe(400);
  expect((await send(JSON.stringify(request).replace("{", '{"approved":false,'))).status).toBe(400);
  expect((await send(request)).status).toBe(403);
  await writeFile(fixture.home + "/snapshot", "{}");
  expect((await send(request)).status).toBe(503);
  expect(await Bun.file(fixture.home + "/submission").exists()).toBe(false);
});

test("discovery refreshes configured Desk leaves without a Soma write and survives a service restart", async () => {
  fixture.restart(undefined, fixture.home, true);
  const row = { title: "Demo", weight: 50, ordering: "parallel" as const };
  const task = { ...row, id: "entry", title: "Review draft", children: [] };
  saveBalanceState(fixture.database(), {
    outline: { ...row, id: "base", children: [{ ...row, id: "area:demo", children: [task] }] },
    log: [], dayState: null, settings: DEFAULT_SETTINGS, history: { deficits: {}, lastSurfaced: {} },
  });
  const read = async () => (await (await fixture.request(undefined, { "X-Desk-Portfolio": "1", "X-Desk-Discovery": "1" })).json()).portfolio;
  const expectedVersion = (await read()).discovery.version;
  const send = () => fetch(new URL(DESK_DISCOVERY_PATH, fixture.projectsUrl()), {
    method: "POST", headers: { "content-type": "application/json", "X-Request-Id": requestId },
    body: JSON.stringify({ approved: true, expectedVersion, action: { kind: "refresh", repositories: [], desk: true } }),
  });
  const first = await send();
  expect(first.status).toBe(200);
  expect(await first.json()).toMatchObject({
    work: [{ source: "desk", projects: [], title: task.title }],
    discovery: { inbox: [{ kind: "project", source: "desk" }] },
    receipt: { requestId, replayed: false },
  });
  fixture.restart(undefined, fixture.home, true);
  expect((await read()).work).toHaveLength(1);
  expect((await (await send()).json()).receipt.replayed).toBe(true);
  expect(await Bun.file(fixture.home + "/submission").exists()).toBe(false);
  expect(JSON.stringify(await fixture.view())).not.toContain(task.title);
});
