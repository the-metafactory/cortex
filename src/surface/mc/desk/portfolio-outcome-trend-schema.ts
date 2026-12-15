export const OUTCOME_TREND_TABLES = [
  "desk_strategy_openings", "desk_strategy_counterevidence", "desk_strategy_maturity", "desk_strategy_receipts",
];

export const OUTCOME_TREND_SQL = [
  `CREATE TABLE IF NOT EXISTS desk_strategy_openings (
    scope TEXT NOT NULL, id TEXT NOT NULL, day TEXT NOT NULL, at INTEGER NOT NULL, opened INTEGER NOT NULL,
    score TEXT NOT NULL DEFAULT 'unknown', upkeep_minutes INTEGER, unsupported INTEGER NOT NULL DEFAULT 0,
    scored INTEGER, PRIMARY KEY(scope, id)
  )`,
  "CREATE INDEX IF NOT EXISTS desk_strategy_opening_day ON desk_strategy_openings(scope, day, opened)",
  `CREATE TABLE IF NOT EXISTS desk_strategy_counterevidence (
    scope TEXT NOT NULL, repository TEXT NOT NULL, number INTEGER NOT NULL, day TEXT NOT NULL, at INTEGER NOT NULL,
    PRIMARY KEY(scope, repository, number)
  )`,
  "CREATE INDEX IF NOT EXISTS desk_strategy_counterevidence_day ON desk_strategy_counterevidence(scope, day, at)",
  `CREATE TABLE IF NOT EXISTS desk_strategy_maturity (
    scope TEXT PRIMARY KEY, maturity TEXT NOT NULL, confirmed INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS desk_strategy_receipts (
    scope TEXT NOT NULL, request_id TEXT NOT NULL, operation TEXT NOT NULL, revision INTEGER NOT NULL,
    PRIMARY KEY(scope, request_id)
  )`,
  "CREATE INDEX IF NOT EXISTS desk_strategy_latest ON desk_strategy_receipts(scope, revision)",
];
