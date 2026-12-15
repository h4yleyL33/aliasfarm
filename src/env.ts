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
  API_KEY: string;
  ROUTER_KEY: string;
  WEBHOOK_SECRET: string;
  TELEGRAM_TOKEN: string;
  TELEGRAM_CHAT: string;
  FORWARD_TO: string;

  // Flag sementara untuk Fase 0. Fase 1 memindahkannya ke tabel `settings`.
  MAINTENANCE?: string;
  ROUTER_ENABLED?: string;
}