/**
 * Binding & secret untuk Worker aliasfarm.
 * Nama secret mengikuti keputusan operator (7 nama, tidak boleh berubah).
 */
export interface Env {
  DB: D1Database;
  BACKUP: R2Bucket;
  ARCHIVE: R2Bucket;

  /** JSON array string, contoh: ["example.com","example.net"] */
  MAIL_DOMAINS: string;

  VAULT_KEY: string;
  /** Ring rotasi opsional: JSON {"1":"<hex>","2":"<hex>"}. Bila kosong, `VAULT_KEY` = versi 1. */
  VAULT_KEYS?: string;
  API_KEY: string;
  ROUTER_KEY: string;
  /** Diisi `POST /api/keys/rotate-router` (juga ke `vars`); kunci lama berlaku 24 jam. */
  ROUTER_KEY_PREV?: string;
  ROUTER_KEY_PREV_EXPIRES?: string;
  WEBHOOK_SECRET: string;
  TELEGRAM_TOKEN: string;
  TELEGRAM_CHAT: string;
  /** Opsional: override URL kirim Telegram (dipakai smoke/mock); default Bot API. */
  TELEGRAM_SEND_URL?: string;
  FORWARD_TO: string;

  // Flag sementara untuk Fase 0. Fase 1 memindahkannya ke tabel `settings`.
  MAINTENANCE?: string;
  ROUTER_ENABLED?: string;
}