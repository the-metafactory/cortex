import type { Database } from "bun:sqlite";
import { z } from "zod";
import { discoveryPage, discoveryState, type DiscoveryPage, type DiscoveryState } from "./portfolio-discovery";

const header = discoveryPage.omit({ rows: true }).extend({ count: z.int().nonnegative() });
const metadata = discoveryState.omit({ health: true, releases: true }).extend({ sources: z.array(header) });

export function encodeDiscovery(state: DiscoveryState, captureReleases: boolean) {
  const sources = state.sources.map(({ rows, ...page }) => ({ ...page, count: rows.length }));
  const { health, releases, ...base } = state;
  const body = JSON.stringify(metadata.parse({ ...base, sources }));
  return {
    body,
    health: health && JSON.stringify(discoveryState.shape.health.parse(health)),
    grants: captureReleases && releases ? JSON.stringify(discoveryState.shape.releases.parse(releases)) : undefined,
  };
}

export function readDiscovery(db: Database, scope: string, access: Map<string, string | null>) {
  const stored = db.query<{ body: string }, [string]>("SELECT body FROM desk_portfolio_discovery WHERE scope = ?").get(scope);
  const { sources, ...data } = metadata.parse(stored ? JSON.parse(stored.body) : { sources: [], rules: [], overrides: [], decisions: [] });
  const state: DiscoveryState = { ...data, sources: [] };
  const history = db.query<{ body: string }, [string]>("SELECT body FROM desk_portfolio_health WHERE scope = ?").get(scope);
  if (history) state.health = discoveryState.shape.health.parse(JSON.parse(history.body));
  const grants = db.query<{ body: string }, [string]>("SELECT body FROM desk_portfolio_releases WHERE scope = ?").get(scope);
  if (grants) state.releases = discoveryState.shape.releases.parse(JSON.parse(grants.body));
  const revoked: string[] = [];
  const query = db.query<{ key: string; body: string }, [string, string]>(
    "SELECT key, body FROM desk_portfolio_observations WHERE scope = ? AND source = ?",
  );
  for (const { count, ...page } of sources) {
    if (access.get(page.source) !== page.stamp) {
      revoked.push(page.source);
      continue;
    }
    const rows = query.all(scope, page.source).map(({ body, key }) => {
      const row = discoveryPage.shape.rows.element.parse(JSON.parse(body));
      if (row.key !== key) throw new Error("Mismatched discovery observation key");
      return row;
    });
    if (rows.length !== count) throw new Error("Incomplete discovery observations");
    state.sources.push({ ...page, rows });
  }
  const enabled = new Set(state.sources.map(page => page.source));
  state.rules = state.rules.filter(rule => enabled.has(rule.source));
  state.overrides = state.overrides.filter(edge => enabled.has(edge.source));
  state.decisions = state.decisions.filter(choice => enabled.has(choice.suggestion.source));
  return { state, revoked };
}

export function mergePages(state: DiscoveryState, pages: DiscoveryPage[], more: boolean) {
  const bySource = new Map(state.sources.map(page => [page.source, page]));
  for (const page of pages) {
    const prior = more ? bySource.get(page.source) : undefined;
    const rows = new Map(prior?.rows.map(row => [row.key, row]));
    for (const row of page.rows) rows.set(row.key, row);
    bySource.set(page.source, { ...page, rows: [...rows.values()] });
  }
  state.sources = [...bySource.values()].sort((a, b) => a.source.localeCompare(b.source));
}

export function persistPages(db: Database, scope: string, pages: DiscoveryPage[], more: boolean, revoked: string[]) {
  const remove = db.query("DELETE FROM desk_portfolio_observations WHERE scope = ? AND source = ?");
  const save = db.query(`INSERT INTO desk_portfolio_observations(scope, source, key, body) VALUES (?, ?, ?, ?)
    ON CONFLICT(scope, source, key) DO UPDATE SET body = excluded.body`);
  for (const source of revoked) remove.run(scope, source);
  for (const page of pages) {
    if (!more) remove.run(scope, page.source);
    for (const row of page.rows) save.run(scope, page.source, row.key, JSON.stringify(row));
  }
}
