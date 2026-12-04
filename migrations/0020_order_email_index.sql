CREATE TABLE IF NOT EXISTS pbe_order_email_index (
  order_id TEXT PRIMARY KEY,
  buyer_email TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pbe_order_email_index_email_created
  ON pbe_order_email_index(buyer_email, created_at DESC);
