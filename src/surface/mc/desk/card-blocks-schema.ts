export const CARD_BLOCKS_SQL = [
  `CREATE TABLE IF NOT EXISTS desk_card_blocks (
    card_key TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
];
