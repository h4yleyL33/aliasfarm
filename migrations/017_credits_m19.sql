-- Fase 19 (M7): ledger kredit.
-- accounts.credit_balance menyimpan saldo berjalan (selalu = balance_after
-- entri terakhir). credits_ledger dibangun ulang dengan id AUTOINCREMENT.
ALTER TABLE accounts ADD COLUMN credit_balance INTEGER NOT NULL DEFAULT 0;

CREATE TABLE credits_ledger_new (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id    INTEGER NOT NULL,
  delta         INTEGER NOT NULL,
  reason        TEXT NOT NULL,
  balance_after INTEGER NOT NULL,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT INTO credits_ledger_new (account_id, delta, reason, balance_after, created_at)
  SELECT account_id, delta, reason, balance_after, created_at
    FROM credits_ledger
   ORDER BY rowid;

DROP TABLE credits_ledger;
ALTER TABLE credits_ledger_new RENAME TO credits_ledger;
CREATE INDEX IF NOT EXISTS ix_credits_ledger_account ON credits_ledger (account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_credits_ledger_account_id ON credits_ledger (account_id);
