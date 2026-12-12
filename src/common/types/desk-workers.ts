import { z } from "zod";

const WORKER_REPOSITORY_PATTERN = String.raw`(?:(?:github|gitlab):[\w.-]+\/)?[\w.-]+(?:\/[\w.-]+)+`;
export const WORKER_REPOSITORY_REF = new RegExp(`^${WORKER_REPOSITORY_PATTERN}$`);
export const WORKER_NODE_REF = new RegExp(`^${WORKER_REPOSITORY_PATTERN}#[1-9]\\d*$`);
const target = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/);
const peers = z.array(target).max(32)
  .refine(ids => !ids.includes("auto") && new Set(ids).size === ids.length);
export const WorkerPlacementSchema = z.strictObject({
  target,
  prefer: peers.optional(),
  exclude: peers.optional(),
}).refine(choice => choice.target === "auto" || (choice.prefer === undefined && !choice.exclude?.includes(choice.target)));
export type WorkerPlacement = z.infer<typeof WorkerPlacementSchema>;

export function readWorkerPlacement(value: string | undefined): WorkerPlacement | null | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") return null;
  let raw: unknown;
  try { raw = JSON.parse(value); }
  catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  const parsed = WorkerPlacementSchema.safeParse(raw);
  if (!parsed.success || JSON.stringify(raw) !== value.replace(/[ \r\n\t]/g, "")) return null;
  return parsed.data;
}

const ARGV = z.array(z.string().min(1)).min(1);
const nodePlaceholder = (arg: string): boolean => arg.includes("{ref}") || arg.includes("{id}");

const presetPlacement = (arg: string) => arg === "--placement" || arg.startsWith("--placement=");
const startCommand = ARGV.refine(argv => !argv.some(presetPlacement), "Placement must come from a confirmed brief").refine(argv => argv.some(arg => arg.includes("{id}")) && argv.some(arg => arg.includes("{map}")), "must pass the node with {id} and the map with {map}");
const statusCommand = ARGV.refine(argv => argv.some(nodePlaceholder), "must pass the node with {ref} or {id}");
const stopCommand = ARGV.refine(argv => argv.some(nodePlaceholder) && argv.some(arg => arg.includes("{map}")) && argv.some(arg => arg.includes("{generation}")), "must pass the node, the map with {map} and the generation with {generation}");

export const supportsPlacement = (workers: { supportsPlacement?: boolean; start: string[] }): boolean =>
  workers.supportsPlacement === true && !workers.start.some(arg => arg === "--" || presetPlacement(arg));

export const WorkerHandoffOptionsSchema = z.object({
  maps: z.array(z.string().trim().max(320).regex(WORKER_NODE_REF)).min(1).max(50).refine(maps => new Set(maps).size === maps.length, "mc.desk.workers.maps names a map twice"),
  start: startCommand,
  supportsPlacement: z.boolean().optional(),
  stop: stopCommand,
  status: statusCommand.optional(),
  timeoutSeconds: z.number().int().min(1).max(600).default(120),
}).strict().refine(workers => !workers.supportsPlacement || supportsPlacement(workers),
  "Placement requires a start command that accepts a separate --placement argument");
export type WorkerHandoffOptions = z.infer<typeof WorkerHandoffOptionsSchema>;
