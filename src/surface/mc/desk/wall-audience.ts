import { z } from "zod";

export const audience = z.enum(["public", "office", "personal"]);
type Audience = z.infer<typeof audience>;
export const wallId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
export const wallProjectId = z.string().regex(/^P[A-Za-z0-9_-]{1,127}$/);
const timestamp = z.int().nonnegative();
export const maxLeaseMs = 30_000;
const binding = { displayId: wallId, audience, revoked: z.literal(false) };

function ownFields(input: unknown): unknown {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return null;
  const descriptors = Object.getOwnPropertyDescriptors(input);
  if (Object.values(descriptors).some(field => !Object.hasOwn(field, "value"))) return null;
  return Object.create(null, descriptors);
}

export function ownEntries(input: unknown): unknown[] | null {
  if (!Array.isArray(input)) return null;
  const entries: unknown[] = [];
  for (let i = 0; i < input.length; i++) {
    const field = Object.getOwnPropertyDescriptor(input, i);
    if (!field || !Object.hasOwn(field, "value")) return null;
    entries.push(field.value);
  }
  return entries;
}

const authority = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("unregistered") }),
  z.strictObject({
    kind: z.literal("registered"),
    ...binding,
    ceiling: audience,
    lease: z.preprocess(ownFields, z.strictObject({ ...binding, issuedAt: timestamp, expiresAt: timestamp })),
  }),
]);

export function permittedAudience(serverAuthority: unknown, now: number): Audience | null {
  const parsed = authority.safeParse(ownFields(serverAuthority));
  if (!parsed.success || !timestamp.safeParse(now).success) return null;
  const display = parsed.data;
  if (display.kind === "unregistered") return "public";
  const { lease } = display;
  if (lease.displayId !== display.displayId || lease.audience !== display.audience) return null;
  if (now < lease.issuedAt || now >= lease.expiresAt) return null;
  if (lease.expiresAt - lease.issuedAt > maxLeaseMs) return null;
  if (audience.options.indexOf(display.audience) > audience.options.indexOf(display.ceiling)) return null;
  return display.audience;
}

const rows = z.preprocess(ownEntries, z.array(z.unknown()));
const facts = z.object({ records: rows, links: rows, measurements: rows });
export const publishedTo = z.preprocess(ownEntries, z.array(audience));
const record = z.object({
  publishedTo, id: wallId, kind: z.enum(["mission", "goal", "project"]), title: z.string().trim().min(1),
});
const link = z.object({ publishedTo, from: wallId, to: wallId });
const measurement = z.object({ publishedTo, id: wallId, goal: wallId, reading: z.unknown().optional() });
const reading = z.object({
  publishedTo, value: z.number(), unit: z.string().trim().min(1), at: z.iso.datetime(),
});

export function released<T extends { publishedTo: Audience[] }>(schema: z.ZodType<T>, input: unknown, target: Audience) {
  const result = schema.safeParse(ownFields(input));
  return result.success && result.data.publishedTo.includes(target) ? result.data : null;
}

function projectMeasurement(input: unknown, target: Audience, goals: ReadonlySet<string>) {
  const row = released(measurement, input, target);
  if (!row || !goals.has(row.goal)) return null;
  const { id, goal } = row;
  const detail = released(reading, row.reading, target);
  if (!detail) return { id, goal, masked: true as const };
  return { id, goal, value: detail.value, unit: detail.unit, at: detail.at };
}

function hasDuplicateIds(rows: unknown[]) {
  const seen = new Set<string>();
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const key: unknown = Object.getOwnPropertyDescriptor(row, "id")?.value;
    if (typeof key !== "string") continue;
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
}

export function projectWall(serverAuthority: unknown, input: unknown, now: number) {
  const target = permittedAudience(serverAuthority, now);
  if (!target) return null;
  const parsed = facts.safeParse(ownFields(input));
  if (!parsed.success) return null;
  if (hasDuplicateIds(parsed.data.records) || hasDuplicateIds(parsed.data.measurements)) return null;
  const records = parsed.data.records.flatMap(input => {
    const row = released(record, input, target);
    return row ? [{ id: row.id, kind: row.kind, title: row.title }] : [];
  });
  const visible = new Set(records.map(row => row.id));
  const goals = new Set(records.filter(row => row.kind === "goal").map(row => row.id));
  const links = parsed.data.links.flatMap(input => {
    const edge = released(link, input, target);
    if (!edge || !visible.has(edge.from) || !visible.has(edge.to)) return [];
    return [{ from: edge.from, to: edge.to }];
  });
  const measurements = parsed.data.measurements
    .map(row => projectMeasurement(row, target, goals))
    .filter(row => row !== null);
  return { audience: target, records, links, measurements };
}
