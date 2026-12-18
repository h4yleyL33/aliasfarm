/**
 * Sesi dashboard (Fase 12 / M15).
 *
 * - Cookie sesi HttpOnly: `<ts>.<HMAC-SHA256(API_KEY, "sess" + ts)>`, umur 12 jam.
 * - Pembandingan tanda tangan & kunci selalu lewat `timingSafeEqual`.
 * - Token CSRF acak disimpan di cookie non-HttpOnly terpisah dan wajib dikirim
 *   ulang sebagai header `x-csrf` pada setiap mutasi.
 */
import { base32Encode } from './crypto.js';
import { timingSafeEqual } from './secure.js';

export const SESSION_COOKIE = 'af_session';
export const CSRF_COOKIE = 'af_csrf';
export const SESSION_TTL_SECONDS = 12 * 60 * 60;

const encoder = new TextEncoder();

function toHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = await crypto.subtle.sign('HMAC', key, encoder.encode(message));
  return toHex(mac);
}

/** Nilai cookie sesi: `<detik-epoch>.<HMAC(API_KEY, "sess" + detik)>`. */
export async function createSessionToken(apiKey: string, nowMs = Date.now()): Promise<string> {
  const ts = Math.floor(nowMs / 1000);
  const signature = await hmacHex(apiKey, `sess${ts}`);
  return `${ts}.${signature}`;
}

export async function verifySessionToken(
  apiKey: string,
  token: string | undefined | null,
  nowMs = Date.now(),
): Promise<boolean> {
  if (!token) return false;
  const dot = token.indexOf('.');
  if (dot <= 0) return false;
  const tsText = token.slice(0, dot);
  const signature = token.slice(dot + 1);
  if (!/^\d+$/.test(tsText)) return false;
  const ts = Number(tsText);
  const now = Math.floor(nowMs / 1000);
  if (!Number.isSafeInteger(ts) || ts > now + 60 || now - ts > SESSION_TTL_SECONDS) return false;
  const expected = await hmacHex(apiKey, `sess${ts}`);
  return timingSafeEqual(signature, expected);
}

/** Token CSRF acak (base32 dari 16 byte acak). */
export function generateCsrfToken(): string {
  return base32Encode(crypto.getRandomValues(new Uint8Array(16)));
}
