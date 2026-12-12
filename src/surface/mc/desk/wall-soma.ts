import { constants } from "node:fs";
import { open, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { z } from "zod";

const goalFields = z.object({
  id: z.string().regex(/^G\d{1,127}$/),
  status: z.enum(["draft", "active", "paused", "achieved", "dropped"]),
  supports: z.array(z.string().regex(/^M\d{1,127}$/)).default([]),
  sensor: z.string().min(1).optional(),
  review_by: z.iso.date().optional(),
  pursuit_window: z.int().positive().optional(),
});

async function readProfileFile(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error("Unsupported profile file");
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
}

async function checkedDirectory(path: string) {
  if (await realpath(path) !== path) throw new Error("Redirected profile directory");
  return path;
}

async function missions(profile: string) {
  const text = await readProfileFile(join(profile, "purpose.md")).catch((error: unknown) => {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    return readProfileFile(join(profile, "telos.md"));
  });
  const lines = text.split(/\r?\n/).map(line => line.trim());
  const start = lines.indexOf("## Missions");
  const heading = start < 0 ? lines.indexOf("## Goals") : start;
  if (heading < 0) throw new Error("Mission section absent");
  const seen = new Set<string>();
  const rows = [];
  for (const line of lines.slice(heading + 1)) {
    if (line.startsWith("## ")) break;
    if (!line.startsWith("- ")) continue;
    const match = /^-\s+(M\d{1,127})\b(.*)$/.exec(line);
    const id = match?.[1];
    const title = match?.[2]?.replace(/^[:\s-]+/, "").trim();
    if (!id || !title || seen.has(id)) throw new Error("Ambiguous mission identity");
    seen.add(id);
    rows.push({ id, title, lifecycle: "unknown" as const, kind: "mission" as const, source: "soma" as const });
  }
  return rows;
}

async function goals(profile: string) {
  const dir = await checkedDirectory(join(profile, "goals"));
  const rows = [];
  const links = [];
  for (const file of (await readdir(dir)).sort()) {
    if (!/^G\d+\.md$/.test(file)) continue;
    const parts = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(await readProfileFile(join(dir, file)));
    const title = parts?.[2]?.split(/\r?\n/).find(line => line.trim())?.trim().replace(/^#+\s+/, "");
    if (!parts?.[1] || !title) throw new Error("Malformed goal");
    const { id, status, supports } = goalFields.parse(Bun.YAML.parse(parts[1]));
    if (file !== id + ".md") throw new Error("Mismatched goal identity");
    rows.push({ id, title, lifecycle: status, kind: "goal" as const, source: "soma" as const });
    for (const to of new Set(supports)) links.push({ from: id, to });
  }
  return { rows, links };
}

export async function readWallSoma(home?: string) {
  const profile = home && isAbsolute(home)
    ? checkedDirectory(resolve(home)).then(root => checkedDirectory(join(root, "profile")))
    : Promise.reject(new Error("No authorized Soma home"));
  const [mission, goal] = await Promise.allSettled([profile.then(missions), profile.then(goals)]);
  return {
    coverage: {
      missions: mission.status === "fulfilled" ? "ready" : "unavailable",
      goals: goal.status === "fulfilled" ? "ready" : "unavailable",
    },
    records: [...(mission.status === "fulfilled" ? mission.value : []), ...(goal.status === "fulfilled" ? goal.value.rows : [])],
    links: goal.status === "fulfilled" ? goal.value.links : [],
  };
}
