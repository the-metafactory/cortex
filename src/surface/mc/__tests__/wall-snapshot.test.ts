import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wallRig } from "../testing/wall-rig";
import { exerciseWallSnapshot } from "../testing/wall-snapshot-scenario";

test("Wall snapshots and change frames follow live display authority", exerciseWallSnapshot, 10000);

test("only fixed Wall assets are available from the isolated origin, without Day fallback", async () => {
  const dir = mkdtempSync(join(tmpdir(), "static-wall-"));
  try {
    writeFileSync(join(dir, "index.html"), "Private Day");
    using rig = wallRig(undefined, undefined, { dir });
    const { host, port } = new URL(rig.origin);
    const read = (path: string) => fetch("http://127.0.0.1:" + port + path, { headers: { host } });
    expect((await read("/")).status).toBe(404);
    writeFileSync(join(dir, "wall.html"), "Display");
    writeFileSync(join(dir, "wall.js"), "display()");
    symlinkSync("index.html", join(dir, "wall.css"));
    const page = await read("/");
    expect(await page.text()).toBe("Display");
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(page.headers.get("content-security-policy")).toContain("script-src 'self'");
    expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(await (await read("/wall.js")).text()).toBe("display()");
    for (const path of ["/index.html", "/wall.css", "/day.js", "/wall.js.map", "/other/wall.html"]) {
      expect((await read(path)).status).toBe(404);
    }
    expect((await read("/wall.html?other=x")).status).toBe(403);
    const navigation = { host, "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
    const click = { ...navigation, "sec-fetch-user": "?1" };
    const base = "http://127.0.0.1:" + port;
    expect((await fetch(base, { headers: navigation })).status).toBe(403);
    expect((await fetch(base, { headers: click })).status).toBe(200);
    expect((await fetch(base + "/wall.js", { headers: click })).status).toBe(403);
    expect((await fetch(base + "/api/desk/wall/v1/snapshot", { headers: click })).status).toBe(403);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
