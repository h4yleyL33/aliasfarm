-- mailfarm: skema D1
CREATE TABLE IF NOT EXISTS aliases (
  alias      TEXT PRIMARY KEY,
  tag        TEXT,
  note       TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER
);

CREATE TABLE IF NOT EXISTS messages (
  id          TEXT PRIMARY KEY,
  alias       TEXT NOT NULL,
  from_addr   TEXT NOT NULL,
  to_addr     TEXT NOT NULL,
  subject     TEXT,
  body        TEXT,
  received_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_messages_alias_received
  ON messages (alias, received_at DESC);

CREATE INDEX IF NOT EXISTS idx_aliases_tag
  ON aliases (tag);