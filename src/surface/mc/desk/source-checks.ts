import type { Database } from "bun:sqlite";
import type { AppState, OutlineNode } from "../../../balance";
import { runCommand } from "../common/spawn";
import { loadBalanceState } from "./balance-store";
import type { DeskOptions } from "./compose";
import type { DeskSourceConfig, SourceCheckRequest, SourceReading } from "./sources/command";

export const SOURCE_CHECKS_SQL = [
  "CREATE TABLE IF NOT EXISTS desk_source_checks (source_id TEXT NOT NULL, item_id TEXT NOT NULL, request_id TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('pending', 'checked', 'given-up')), failures INTEGER NOT NULL DEFAULT 0, error TEXT, attempted_at INTEGER, checked_at INTEGER, created_at INTEGER NOT NULL, PRIMARY KEY (source_id, item_id))",
];

const MAX_CHECK_FAILURES = 3;
export const CHECK_FAILED = "could not check off a todo";

type CheckStatus = "pending" | "checked" | "given-up";

interface SourceCheck {
  source: string;
  item: string;
  requestId: string;
  status: CheckStatus;
  failures: number;
  error: string | null;
  attemptedAt: number | null;
  checkedAt: number | null;
}

interface CheckRow { source_id: string; item_id: string; request_id: string; status: CheckStatus; failures: number; error: string | null; attempted_at: number | null; checked_at: number | null }

const keyOf = (source: string, item: string): string => JSON.stringify([source, item]);

function readSourceChecks(db: Database): SourceCheck[] {
  return db.query<CheckRow, []>("SELECT source_id, item_id, request_id, status, failures, error, attempted_at, checked_at FROM desk_source_checks ORDER BY created_at, source_id, item_id").all()
    .map(row => ({ source: row.source_id, item: row.item_id, requestId: row.request_id, status: row.status, failures: row.failures, error: row.error, attemptedAt: row.attempted_at, checkedAt: row.checked_at }));
}

interface SourceRow { source: string; item: string; done: boolean }

function sourceRows(node: OutlineNode, found = new Map<string, SourceRow>()): Map<string, SourceRow> {
  const source = node.external?.source;
  const prefix = source === undefined ? "" : `ext:${source}:`;
  if (source !== undefined && node.id.startsWith(prefix) && node.id.length > prefix.length && node.children.length === 0) {
    const item = node.id.slice(prefix.length);
    found.set(keyOf(source, item), { source, item, done: node.done === true });
  }
  for (const child of node.children) sourceRows(child, found);
  return found;
}

const completing = (desk: DeskOptions): Map<string, DeskSourceConfig> => new Map(desk.sources.filter(source => source.complete?.length).map(source => [source.id, source]));

const hasChecks = (db: Database): boolean => db.query("SELECT 1 FROM desk_source_checks LIMIT 1").get() !== null;

/** Brings the pending checks in line with Balance: a done row of a source with a `complete` command gets a check, and a row reopened by hand or gone drops its pending check. A given-up check stays until its row is completed again or leaves Balance. */
export function reconcileSourceChecks(db: Database, state: AppState, desk: DeskOptions, now: number): void {
  const sources = completing(desk);
  if (sources.size === 0 && !hasChecks(db)) return;
  const rows = sourceRows(state.outline);
  const drop = db.query("DELETE FROM desk_source_checks WHERE source_id = ? AND item_id = ?");
  for (const check of readSourceChecks(db)) {
    const key = keyOf(check.source, check.item);
    const row = rows.get(key);
    rows.delete(key);
    if (!row || !sources.has(check.source)) drop.run(check.source, check.item);
    else if (row.done && check.status === "given-up") db.query("UPDATE desk_source_checks SET request_id = ?, status = 'pending', failures = 0, error = NULL, attempted_at = NULL, checked_at = NULL, created_at = ? WHERE source_id = ? AND item_id = ?").run(crypto.randomUUID(), now, check.source, check.item);
    else if (!row.done && check.status !== "given-up") drop.run(check.source, check.item);
  }
  const add = db.query("INSERT INTO desk_source_checks (source_id, item_id, request_id, status, created_at) VALUES (?, ?, ?, 'pending', ?)");
  for (const row of rows.values()) if (row.done && sources.has(row.source)) add.run(row.source, row.item, crypto.randomUUID(), now);
}

/** Decides whether a check keeps a done row done against a reading that still lists its todo: a pending check holds until it has failed MAX_CHECK_FAILURES times, and a check that exited 0 holds against a reading that started before it finished. A pending check the reading gets past is marked given up, so its failure stays reported after the row reopens. */
export function holdForChecks(db: Database): (source: string, item: string, readAt: number) => boolean {
  const byKey = new Map(readSourceChecks(db).map(check => [keyOf(check.source, check.item), check]));
  const giveUp = db.query("UPDATE desk_source_checks SET status = 'given-up' WHERE source_id = ? AND item_id = ? AND request_id = ?");
  return (source, item, readAt) => {
    const check = byKey.get(keyOf(source, item));
    if (!check) return false;
    if (check.status === "pending" && check.failures < MAX_CHECK_FAILURES) return true;
    if (check.status === "pending") giveUp.run(check.source, check.item, check.requestId);
    return check.status === "checked" && check.checkedAt !== null && readAt <= check.checkedAt;
  };
}

/** The latest failure per source, for checks that are still pending or were given up. */
export function failingSourceChecks(db: Database): Map<string, string> {
  const failing = new Map<string, string>();
  for (const check of readSourceChecks(db)) if (check.error !== null && check.status !== "checked") failing.set(check.source, `${CHECK_FAILED}: ${check.error}`);
  return failing;
}

type CheckRunner = (argv: string[], timeoutMs: number, stdin: string) => Promise<{ code: number | null; stderr: string }>;

export const spawnCheck: CheckRunner = async (argv, timeoutMs, stdin) => {
  const result = await runCommand(argv, timeoutMs, stdin);
  return { code: result.signal ? null : result.code, stderr: result.stderr };
};

function firstLine(text: string): string | undefined {
  return text.split("\n").map(line => line.trim()).find(line => line.length > 0);
}

/** Runs each source's `complete` command for its done rows: once when the row is done, then again after each later successful reading of that source, until it exits 0 or has failed MAX_CHECK_FAILURES times. Keep one per Cortex runtime, so concurrent kicks share its record of checks in flight. */
export class SourceChecks {
  private readonly running = new Set<string>();

  constructor(
    private readonly run: CheckRunner = spawnCheck,
    private readonly clock: () => number = Date.now,
  ) {}

  kickInBackground(db: Database, desk: DeskOptions, readings: readonly SourceReading[] = []): void {
    void this.kick(db, desk, readings).catch((err: unknown) => { console.error("[desk] source complete commands failed to run:", err); });
  }

  async kick(db: Database, desk: DeskOptions, readings: readonly SourceReading[] = []): Promise<void> {
    if (completing(desk).size === 0 && !hasChecks(db)) return;
    db.transaction(() => {
      const state = loadBalanceState(db);
      if (state) reconcileSourceChecks(db, state, desk, this.clock());
    }).immediate();
    const sources = completing(desk);
    const readAt = new Map(readings.filter(reading => reading.error === null).map(reading => [reading.id, reading.readAt]));
    const due = readSourceChecks(db).filter(check =>
      check.status === "pending" && check.failures < MAX_CHECK_FAILURES && !this.running.has(keyOf(check.source, check.item)) &&
      (check.attemptedAt === null || (readAt.get(check.source) ?? -Infinity) > check.attemptedAt));
    for (const check of due) {
      const source = sources.get(check.source);
      if (source?.complete) await this.attempt(db, source, source.complete, check);
    }
  }

  private async attempt(db: Database, source: DeskSourceConfig, argv: string[], due: SourceCheck): Promise<void> {
    const key = keyOf(due.source, due.item);
    if (this.running.has(key)) return;
    const check = readSourceChecks(db).find(current => keyOf(current.source, current.item) === key);
    if (check?.status !== "pending" || check.requestId !== due.requestId || check.attemptedAt !== due.attemptedAt) return;
    this.running.add(key);
    const request: SourceCheckRequest = { action: "check", source: check.source, id: check.item, requestId: check.requestId };
    try {
      const outcome = await this.run(argv, source.timeoutSeconds * 1000, JSON.stringify(request)).then(
        ({ code, stderr }) => code === 0 ? null : firstLine(stderr) ?? (code === null ? "killed by a signal" : `exited ${code}`),
        (err: unknown) => err instanceof Error ? err.message : String(err),
      );
      const at = this.clock();
      if (outcome === null) db.query("UPDATE desk_source_checks SET status = 'checked', error = NULL, attempted_at = ?, checked_at = ? WHERE source_id = ? AND item_id = ? AND request_id = ?").run(at, at, check.source, check.item, check.requestId);
      else db.query("UPDATE desk_source_checks SET failures = failures + 1, error = ?, attempted_at = ? WHERE source_id = ? AND item_id = ? AND request_id = ?").run(outcome.slice(0, 500), at, check.source, check.item, check.requestId);
    } finally {
      this.running.delete(key);
    }
  }
}
