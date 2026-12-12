import type { Database } from "bun:sqlite";
import { z } from "zod";
import { wallId } from "./wall-audience";
import { wallHistory, type History } from "./wall-observations";

export const sharing = z.array(z.enum(["public", "office"])).max(2);
export const somaId = z.string().regex(/^[MG]\d{1,127}$/);
export const membership = { id: wallId, goal: somaId, share: sharing };
const grants = z.array(z.strictObject({ ...membership, fingerprint: z.string() }));
const projects = "projects";

export function observationStore(db: Database, principal: string, home: string) {
  db.run(`CREATE TABLE IF NOT EXISTS wall_observations (
    principal TEXT NOT NULL, scope TEXT NOT NULL, revision INTEGER NOT NULL,
    record_id TEXT NOT NULL, input TEXT NOT NULL, PRIMARY KEY (principal, scope, revision)
  ) WITHOUT ROWID`);
  db.run(`CREATE TABLE IF NOT EXISTS wall_metric_grants (
    principal TEXT NOT NULL, scope TEXT NOT NULL, measurement TEXT NOT NULL,
    grant_json TEXT NOT NULL, PRIMARY KEY (principal, scope, measurement)
  ) WITHOUT ROWID`);
  function history(scope: string) {
    const rows = db.query<{ id: string; input: string }, [string, string]>(
      "SELECT record_id AS id, input FROM wall_observations WHERE principal = ? AND scope = ? ORDER BY revision",
    ).all(principal, scope);
    return wallHistory.parse(rows.map(row => ({ id: row.id, input: JSON.parse(row.input) as unknown })));
  }
  function memberships() {
    const rows = db.query<{ grant_json: string }, [string, string]>(
      "SELECT grant_json FROM wall_metric_grants WHERE principal = ? AND scope = ? ORDER BY measurement",
    ).all(principal, home);
    return grants.parse(rows.map(row => JSON.parse(row.grant_json) as unknown));
  }
  return {
    load: () => ({ history: history(home), projectHistory: history(projects), memberships: memberships() }),
    append({ id, input }: History[number], revision: number) {
      db.run("INSERT INTO wall_observations(principal, scope, revision, record_id, input) VALUES (?, ?, ?, ?, ?)",
        [principal, id.startsWith("P") ? projects : home, revision, id, JSON.stringify(input)]);
    },
    publish(id: string, current: z.infer<typeof grants>) {
      const grant = current.find(row => row.id === id);
      if (grant) {
        db.run(`INSERT INTO wall_metric_grants(principal, scope, measurement, grant_json) VALUES (?, ?, ?, ?)
          ON CONFLICT(principal, scope, measurement) DO UPDATE SET grant_json = excluded.grant_json`,
          [principal, home, id, JSON.stringify(grant)]);
      } else {
        db.run("DELETE FROM wall_metric_grants WHERE principal = ? AND scope = ? AND measurement = ?", [principal, home, id]);
      }
      return memberships();
    },
  };
}
