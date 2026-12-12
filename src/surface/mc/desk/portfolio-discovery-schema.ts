export const DISCOVERY_SQL = [
  "CREATE TABLE IF NOT EXISTS desk_portfolio_discovery(scope TEXT PRIMARY KEY, revision INTEGER NOT NULL, body TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS desk_portfolio_actions(scope TEXT NOT NULL, request_id TEXT NOT NULL, operation TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(scope, request_id))",
];
