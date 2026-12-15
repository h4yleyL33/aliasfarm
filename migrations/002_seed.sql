-- aliasfarm v2.0 — migrasi 002: seed idempoten
-- Semua INSERT OR IGNORE: apply kedua tidak mengubah jumlah baris.
-- URL provider (signup_url, refresh_url, health_url) = NULL sesuai PRD §33/§34
-- dan dicatat di TODO.md. Tidak ada URL, header, atau model id yang dikarang.

INSERT OR IGNORE INTO providers
  (slug, name, signup_url, trial_kind, card_required, phone_required, totp_required,
   credits, window_days, score, status, confidence, reviewed_at, refresh_url, health_url,
   daily_cap, notes)
VALUES
  ('kiro', 'Kiro', NULL, 'durable', 1, 0, 1,
   NULL, NULL, 82, 'probe', 0, NULL, NULL, NULL, NULL,
   'seed PRD §7: durable, butuh kartu, butuh TOTP, skor 82. URL API belum diketahui (TODO.md).'),
  ('codebuddy', 'CodeBuddy', NULL, 'throwaway', 1, 0, 0,
   NULL, NULL, 54, 'probe', 0, NULL, NULL, NULL, NULL,
   'seed PRD §7: throwaway, butuh kartu, skor 54. URL API belum diketahui (TODO.md).'),
  ('muse', 'Muse', NULL, 'unknown', 0, 0, 0,
   NULL, NULL, 45, 'probe', 0, NULL, NULL, NULL, NULL,
   'seed PRD §7: unknown, status probe, skor 45. Belum dikonfirmasi punya HTTP API (TODO.md).'),
  ('harbor', 'Harbor', NULL, 'unknown', 0, 0, 0,
   NULL, NULL, 45, 'probe', 0, NULL, NULL, NULL, NULL,
   'seed PRD §7: unknown, status probe, skor 45. Domain nyata: gethrbr.com (TODO.md).'),
  ('yeta', 'Yeta', NULL, 'unknown', 0, 0, 0,
   NULL, NULL, 45, 'probe', 0, NULL, NULL, NULL, NULL,
   'seed PRD §7: unknown, status probe, skor 45. Domain nyata: platform.yeta.ai (TODO.md).');

INSERT OR IGNORE INTO settings (key, value) VALUES
  ('router_enabled', '0'),
  ('purge_enabled', '0'),
  ('maintenance', '0'),
  ('min_score', '60'),
  ('alert_min_severity', 'warn'),
  ('key_version', '1');

INSERT OR IGNORE INTO migrations (version) VALUES (2);
