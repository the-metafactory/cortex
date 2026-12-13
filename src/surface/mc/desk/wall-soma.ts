import { realpath } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { z } from "zod";
import { runCommand } from "../common/spawn";
import type { DeskOptions } from "./compose";

const coverage = z.enum(["ready", "unavailable"]);
export const goalId = z.string().regex(/^G\d{1,127}$/);
const missionId = z.string().regex(/^M\d{1,127}$/);
const fields = {
  title: z.string().trim().min(1).regex(/^[^\r\n]+$/),
  source: z.literal("soma"),
};
const record = z.discriminatedUnion("kind", [
  z.strictObject({ ...fields, id: missionId, kind: z.literal("mission"), lifecycle: z.literal("unknown") }),
  z.strictObject({
    ...fields, id: goalId, kind: z.literal("goal"),
    lifecycle: z.enum(["draft", "active", "paused", "achieved", "dropped"]),
  }),
]);
const catalog = z.strictObject({
  version: z.literal(1),
  coverage: z.strictObject({ missions: coverage, goals: coverage }),
  records: z.array(record).max(2048),
  links: z.array(z.strictObject({ from: goalId, to: missionId })),
}).refine(result => {
  const ids = new Set<string>();
  const edges = new Set<string>();
  const counts = { mission: 0, goal: 0 };
  for (const row of result.records) {
    if (result.coverage[row.kind === "mission" ? "missions" : "goals"] !== "ready" || ids.has(row.id)) return false;
    if (++counts[row.kind] > 1024) return false;
    ids.add(row.id);
  }
  for (const { from, to } of result.links) {
    const key = from + "/" + to;
    if (!ids.has(from) || !ids.has(to) || edges.has(key)) return false;
    edges.add(key);
  }
  return true;
});

type Source = z.infer<typeof catalog>;
const unavailable = (): Source => ({
  version: 1, coverage: { missions: "unavailable", goals: "unavailable" }, records: [], links: [],
});

export type WallSomaOptions = Pick<DeskOptions, "catalogHome" | "somaBin" | "projectEdits">;

export function readStrategicSource(desk: WallSomaOptions) {
  const command = desk.projectEdits === true ? { input: JSON.stringify({ version: 1, op: "read" }) } : "projects";
  return somaCatalogCommand(desk, command);
}

export async function somaCatalogCommand(options: WallSomaOptions, command: "catalog" | "projects" | { input: string }): Promise<unknown> {
  const { catalogHome, somaBin } = options;
  if (!catalogHome || !isAbsolute(catalogHome) || !somaBin) return null;
  try {
    const home = resolve(catalogHome);
    if (await realpath(catalogHome) !== home) return null;
    const edit = typeof command === "object";
    if (edit && (options.projectEdits !== true || !isAbsolute(somaBin))) return null;
    const result = await runCommand([somaBin, "goal", edit ? "project-edit" : command, "--wording", "--soma-home", home],
      edit ? 6000 : 3000, edit ? command.input : undefined, undefined, true, { maxOutputBytes: 1024 * 1024 });
    if (result.code !== 0 || result.signal !== null) return null;
    return JSON.parse(result.stdout);
  } catch (error) {
    if (error instanceof Error) return null;
    throw error;
  }
}

export async function readWallSoma(options: WallSomaOptions = {}): Promise<Source> {
  const result = catalog.safeParse(await somaCatalogCommand(options, "catalog"));
  return result.success ? result.data : unavailable();
}
