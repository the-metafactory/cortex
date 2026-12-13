import { healthPreference, healthLog } from "./portfolio-health";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { PortfolioDiscovery, PortfolioWork } from "../../../desk-api/wire/portfolio-discovery";
import { audience, wallProjectId } from "./wall-audience";

const opaque = z.string().regex(/^[a-f0-9]{64}$/);
export const discoveryRepository = z.string().regex(/^github:github\.com\/[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/)
  .refine(value => !value.endsWith("/.") && !value.endsWith("/.."));
const source = z.union([discoveryRepository, z.literal("desk")]);
const name = z.string().trim().min(1).max(512).regex(/^[^\r\n]+$/);
const selector = z.string().min(1).max(512).regex(/^[^\r\n]+$/).refine(value => value.trim() === value);
export const discoveryPath = selector.refine(value => !value.includes("\\") && value.split("/").every(segment => segment && segment !== "." && segment !== ".."));
const rule = z.strictObject({
  source, project: wallProjectId, map: z.int().positive().optional(), label: selector.optional(), pathPrefix: discoveryPath.optional(),
}).refine(entry => entry.source !== "desk" || (entry.map === undefined && entry.label === undefined));
const override = z.strictObject({ source, work: opaque, project: wallProjectId, mode: z.enum(["include", "exclude"]) });
const choice = { decision: z.enum(["accept", "reject"]), project: wallProjectId.optional() };
const suggestion = z.strictObject({
  id: opaque, kind: z.enum(["project", "assignment", "stale"]), source, title: name,
  work: opaque.optional(), project: wallProjectId.optional(),
});
const timestamp = z.int().nonnegative();
const release = z.strictObject({
  project: wallProjectId, audience,
  fields: z.array(z.enum(["title", "progress", "health", "trend", "attention"])).max(5),
  work: z.array(opaque).max(1024),
});
const publication = release.extend({
  requestId: z.uuid(), fingerprint: opaque, contributions: z.array(wallProjectId).max(1024),
  stamps: z.record(opaque, opaque),
  samples: z.array(z.strictObject({ day: timestamp, proof: opaque, progress: z.number().min(0).max(1) })).max(31),
});
export const discoveryRequest = z.strictObject({
  expectedVersion: opaque, approved: z.literal(true),
  action: z.discriminatedUnion("kind", [
    release.extend({ kind: z.literal("release") }),
    z.strictObject({ kind: z.literal("health"), preference: healthPreference }),
    z.strictObject({ kind: z.literal("refresh"), repositories: z.array(discoveryRepository).max(4), desk: z.boolean(), more: z.boolean().optional() })
      .refine(value => (value.desk || value.repositories.length > 0) && !(value.desk && value.more)
        && new Set(value.repositories).size === value.repositories.length),
    z.strictObject({ kind: z.literal("rule"), rule, enabled: z.boolean() }),
    z.strictObject({ kind: z.literal("override"), work: opaque, project: wallProjectId, mode: z.enum(["include", "exclude", "clear"]) }),
    z.strictObject({ kind: z.literal("review"), id: opaque, ...choice }),
  ]),
});
const row = z.strictObject({
  key: z.string().min(1).max(512), title: name, completed: z.boolean().nullable(),
  labels: z.array(selector).max(100), paths: z.array(discoveryPath).max(100), parent: z.string().regex(/^[1-9]\d*$/).nullable(),
});
export const discoveryPage = z.strictObject({
  source, stamp: z.string().min(1), observedAt: timestamp, cursor: z.string().min(1).max(4096).nullable(),
  partial: z.boolean(), rows: z.array(row),
});
export const discoveryState = z.strictObject({
  health: healthLog.optional(),
  releases: z.array(publication).max(3072).optional(),
  sources: z.array(discoveryPage), rules: z.array(rule), overrides: z.array(override),
  decisions: z.array(z.strictObject({ suggestion, ...choice, requestId: z.uuid(), at: timestamp })),
});

export type DiscoveryState = z.infer<typeof discoveryState>;
export type DiscoveryPage = z.infer<typeof discoveryPage>;
export type DiscoveryProjects = readonly { id: string; title: string; lifecycle: string }[];
type Row = z.infer<typeof row>;
type Rule = z.infer<typeof rule>;
type Suggestion = PortfolioDiscovery["inbox"][number];

export const discoveryHash = (input: unknown) => createHash("sha256").update(JSON.stringify(input)).digest("hex");

function matches(entry: Rule, item: Row, rows: Map<string, Row>) {
  if (entry.label && !item.labels.includes(entry.label)) return false;
  const { pathPrefix } = entry;
  if (pathPrefix && !item.paths.some(path => path === pathPrefix || path.startsWith(pathPrefix + "/"))) return false;
  if (entry.map === undefined) return true;
  const visited = new Set([item.key]);
  let parent = item.parent;
  while (parent && !visited.has(parent)) {
    if (parent === String(entry.map)) return true;
    visited.add(parent);
    parent = rows.get(parent)?.parent ?? null;
  }
  return false;
}

function forSource(page: DiscoveryPage, rules: Rule[], manual: Map<string, DiscoveryState["overrides"]>, projectIds: Set<string>) {
  const work: PortfolioWork[] = [];
  const rows = new Map(page.rows.map(item => [item.key, item]));
  for (const item of rows.values()) {
    const id = discoveryHash([page.source, item.key]);
    const links = new Set(rules.filter(entry => matches(entry, item, rows)).map(entry => entry.project));
    for (const edge of manual.get(id) ?? []) {
      if (edge.mode === "exclude") links.delete(edge.project);
      else if (projectIds.has(edge.project)) links.add(edge.project);
    }
    work.push({ id, source: page.source, title: item.title, completed: item.completed, projects: [...links].sort() });
  }
  return work;
}

export function reconcileDiscovery(state: DiscoveryState, projects: DiscoveryProjects) {
  const active = new Map(projects.filter(project => project.lifecycle !== "archived").map(project => [project.id, project]));
  const projectIds = new Set(active.keys());
  const manual = Map.groupBy(state.overrides, entry => entry.work);
  const decided = new Set(state.decisions.map(entry => entry.suggestion.id));
  const inbox: Suggestion[] = [];
  const work: PortfolioWork[] = [];
  const sources: PortfolioDiscovery["sources"] = [];
  for (const page of state.sources) {
    const rules = state.rules.filter(entry => entry.source === page.source && projectIds.has(entry.project));
    const entries = forSource(page, rules, manual, projectIds);
    const partial = page.partial || page.cursor !== null;
    sources.push({ source: page.source, status: partial ? "partial" : "ready", canContinue: page.cursor !== null, observedAt: page.observedAt });
    work.push(...entries);
    function suggest(candidate: Omit<Suggestion, "source" | "id">) {
      const id = discoveryHash([page.source, page.stamp, candidate]);
      if (!decided.has(id)) inbox.push({ id, source: page.source, ...candidate });
    }
    if (!rules.length && !entries.some(entry => entry.projects.length)) {
      suggest({ kind: "project", title: page.source });
    }
    for (const entry of entries) {
      if (!entry.projects.length && active.size && !manual.has(entry.id)) {
        suggest({ kind: "assignment", title: entry.title, work: entry.id });
      }
    }
    if (!partial) {
      const linked = new Set(entries.flatMap(entry => entry.projects));
      for (const id of new Set(rules.map(entry => entry.project))) {
        const target = active.get(id);
        if (target && !linked.has(id)) suggest({ kind: "stale", title: target.title, project: id });
      }
    }
  }
  const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id);
  return { inbox: inbox.sort(byId), sources, work: sources.length ? work.sort(byId) : null };
}
