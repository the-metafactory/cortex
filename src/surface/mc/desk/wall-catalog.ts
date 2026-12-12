import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { z } from "zod";
import { membership, observationStore, sharing, somaId } from "./wall-history";
import { appendObservation, observe } from "./wall-observations";
import { comparisonPeriod, strategicReadings } from "./wall-readings";
import { projectWall, wallProjectId as projectId } from "./wall-audience";
import { readWallSoma, type WallSomaOptions } from "./wall-soma";

export const projectFields = z.strictObject({
  id: projectId, title: z.string().trim().min(1).max(512),
  lifecycle: z.enum(["draft", "active", "paused", "completed", "archived"]),
});
const project = projectFields.extend({ share: sharing });
const endpoints = { from: z.union([projectId, somaId]), to: somaId };
const assignment = {
  ...endpoints, primary: z.boolean(), weight: z.number().nonnegative().optional(), share: sharing,
};
const relationships = z.strictObject({
  assignments: z.array(z.strictObject(assignment)),
  publications: z.array(z.strictObject({ id: somaId, fingerprint: z.string(), share: sharing })),
});
const registry = z.strictObject({
  revision: z.int().nonnegative(),
  projects: z.array(project),
  sources: z.record(z.string().regex(/^[a-f0-9]{64}$/), relationships),
});
export const catalogEdit = z.strictObject({
  expectedVersion: z.string().length(64),
  change: z.discriminatedUnion("op", [
    observe,
    z.strictObject({ op: z.literal("publish-metric"), ...membership }),
    z.strictObject({ op: z.literal("project"), project }),
    z.strictObject({ op: z.literal("delete"), id: projectId }),
    z.strictObject({ op: z.literal("publish"), id: somaId, share: sharing }),
    z.strictObject({ op: z.literal("assign"), ...assignment, confirmed: z.literal(true) }),
    z.strictObject({ op: z.literal("remove"), ...endpoints }),
  ]),
});
type State = z.infer<typeof relationships> & ReturnType<ReturnType<typeof observationStore>["load"]> & { projects: z.infer<typeof project>[] };
type Source = Awaited<ReturnType<typeof readWallSoma>>;
type Edge = Source["links"][number];
type Change = z.infer<typeof catalogEdit>["change"];
const key = (edge: Edge) => edge.from + "/" + edge.to;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

type Fingerprints = ReadonlyMap<string, string>;

function apply(state: State, source: Source, change: Change, fingerprints: Fingerprints) {
  switch (change.op) {
    case "observe": {
      const { id, input } = change;
      const project = state.projects.some(row => row.id === id);
      if (!project && !fingerprints.has(id)) return false;
      return appendObservation(project ? state.projectHistory : state.history, { id, input }, Date.now());
    }
    case "publish-metric": {
      const { id, goal, share } = change;
      const fingerprint = fingerprints.get(goal);
      if (!state.history.some(row => row.id === goal && row.input.type === "metric" && row.input.measurement === id)) return false;
      if (!fingerprint && share.length) return false;
      state.memberships = state.memberships.filter(row => row.id !== id);
      if (fingerprint && share.length) state.memberships.push({ id, goal, share, fingerprint });
      return true;
    }
    case "project":
      state.projects = state.projects.filter(row => row.id !== change.project.id);
      state.projects.push(change.project);
      return true;
    case "delete":
      if (state.projectHistory.some(row => row.id === change.id) || !state.projects.some(row => row.id === change.id)) return false;
      state.projects = state.projects.filter(row => row.id !== change.id);
      return true;
    case "publish": {
      const fingerprint = fingerprints.get(change.id);
      if (!fingerprint && change.share.length) return false;
      state.publications = state.publications.filter(row => row.id !== change.id);
      if (fingerprint && change.share.length) state.publications.push({ id: change.id, fingerprint, share: change.share });
      return true;
    }
    case "remove": {
      const remaining = state.assignments.filter(row => key(row) !== key(change));
      if (remaining.length === state.assignments.length) return false;
      state.assignments = remaining;
      return true;
    }
    case "assign": {
      const { from, to, primary, weight, share } = change;
      if (!fingerprints.has(to)) return false;
      const native = source.links.some(row => key(row) === key(change));
      if (!native && !state.projects.some(row => row.id === from)) return false;
      const others = state.assignments.filter(row => key(row) !== key(change));
      if (primary) {
        for (const row of others) {
          if (row.from !== from || row.to.startsWith("G") !== to.startsWith("G") || !row.primary) continue;
          if (!native || source.links.some(link => key(link) === key(row))) return false;
          row.primary = false;
        }
      }
      state.assignments = [...others, { from, to, primary, weight, share }];
      return true;
    }
  }
}

function catalog(state: State, source: Source, fingerprints: Fingerprints) {
  const publications = new Map(state.publications.map(row => [row.id, row]));
  const records = [
    ...source.records.map(row => {
      const permit = publications.get(row.id);
      return { ...row, share: permit && permit.fingerprint === fingerprints.get(row.id) ? permit.share : [] };
    }),
    ...state.projects.map(row => ({ ...row, kind: "project" as const, source: "threva" as const })),
  ];
  const ids = new Set(records.map(row => row.id));
  const assignments = new Map(state.assignments.map(edge => [key(edge), edge]));
  const links = [
    ...source.links.map(edge => ({
      ...edge, primary: false, share: [] as z.infer<typeof sharing>, ...assignments.get(key(edge)), origin: "native" as const,
    })),
    ...state.assignments.filter(edge => edge.from.startsWith("P")).map(edge => ({ ...edge, origin: "confirmed" as const })),
  ].filter(edge => ids.has(edge.from) && ids.has(edge.to));
  const memberships = state.memberships.map(({ id, goal, share, fingerprint }) => ({
    id, goal, share, active: fingerprint === fingerprints.get(goal),
  }));
  return { memberships, history: [...state.history, ...state.projectHistory], coverage: { ...source.coverage, projects: "ready" as const }, records, links };
}

type Catalog = ReturnType<typeof catalog>;

export function projectWallCatalog(authority: unknown, input: Catalog, now: number, comparison: unknown = "baseline") {
  const period = comparisonPeriod.safeParse(comparison);
  if (!period.success) return null;
  const release = <T extends { share: string[] }>({ share, ...row }: T) => ({ ...row, publishedTo: ["personal", ...share] });
  const records = input.records.map(release);
  const links = input.links.map(release);
  const grants = input.memberships.filter(row => row.active)
    .map(({ id, goal, share }) => ({ id, goal, publishedTo: share }));
  const visible = projectWall(authority, { records, links, measurements: grants }, now);
  if (!visible) return null;
  const ids = new Set(visible.records.map(row => row.id));
  const edges = new Set(visible.links.map(key));
  const allowed = records.filter(row => ids.has(row.id))
    .map(({ id, title, kind, source, lifecycle }) => ({ id, title, kind, source, lifecycle }));
  const history = visible.audience === "personal" ? input.history.filter(row => ids.has(row.id)) : [];
  const strategy = strategicReadings(allowed, history, now, period.data);
  const measurements = input.coverage.goals === "unavailable" ? "unavailable" as const
    : strategy.measurements.some(row => row.available === false) ? "partial" as const : "ready" as const;
  return {
    audience: visible.audience, coverage: { ...input.coverage, measurements },
    ...strategy,
    measurements: visible.audience === "personal" ? strategy.measurements
      : visible.measurements.map(({ id, goal }) => ({ id, goal, masked: true as const })),
    links: links.filter(edge => edges.has(key(edge))).map(({ from, to, primary, origin, weight }) => ({
      from, to, primary, origin, ...(visible.audience === "personal" && weight !== undefined ? { weight } : {}),
    })),
  };
}

export async function wallCatalog(db: Database, principal: string, options: WallSomaOptions, edit?: z.infer<typeof catalogEdit>) {
  const source = await readWallSoma(options);
  return catalogFromSource(db, principal, options, source, edit);
}

export function catalogFromSource(db: Database, principal: string, options: WallSomaOptions, source: Source, edit?: z.infer<typeof catalogEdit>) {
  const fingerprints = new Map(source.records.map(row => [row.id, digest(row)]));
  const home = options.catalogHome;
  const principalHash = digest(principal.trim().toLowerCase());
  const scope = digest(home ? resolve(home) : null);
  const observations = observationStore(db, principalHash, scope);
  const transaction = db.transaction(() => {
    const result = db.query<{ body: string }, [string]>("SELECT body FROM wall_catalog WHERE principal_hash = ?").get(principalHash);
    const stored = registry.parse(result ? JSON.parse(result.body) : { revision: 0, projects: [], sources: {} });
    const version = () => digest([principalHash, scope, stored.revision, source]);
    if (edit && edit.expectedVersion !== version()) return { error: "stale" as const };
    const state: State = {
      projects: stored.projects, ...observations.load(), ...(stored.sources[scope] ?? { assignments: [], publications: [] }),
    };
    if (edit) {
      const change = edit.change;
      if (options.projectEdits === true && change.op === "project" && !state.projects.some(row => row.id === change.project.id)) {
        return { error: "use-strategic-editor" as const };
      }
      if (change.op === "delete" && Object.values(stored.sources).some(rows => rows.assignments.some(edge => edge.from === change.id))) {
        return { error: "linked-project" as const };
      }
      if (!apply(state, source, change, fingerprints)) return { error: "invalid-relationship" as const };
      stored.revision++;
      stored.projects = state.projects;
      if (change.op === "observe") observations.append(change, stored.revision);
      else if (change.op === "publish-metric") {
        state.memberships = observations.publish(change.id, state.memberships);
      } else stored.sources[scope] = { assignments: state.assignments, publications: state.publications };
      db.run("INSERT INTO wall_catalog(principal_hash, body) VALUES (?, ?) ON CONFLICT(principal_hash) DO UPDATE SET body=excluded.body", [principalHash, JSON.stringify(stored)]);
    }
    return { ...catalog(state, source, fingerprints), version: version(), revision: stored.revision, assignments: state.assignments,
      publications: state.publications.map(({ id, share, fingerprint }) => ({
        id, share, active: fingerprints.get(id) === fingerprint,
      })) };
  });
  return edit ? transaction.immediate() : transaction.deferred();
}
