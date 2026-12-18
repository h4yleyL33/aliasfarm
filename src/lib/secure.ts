/**
 * Perbandingan rahasia waktu-konstan.
 *
 * Aturan Fase 10: tidak ada `!==`/`===` untuk nilai kunci. Semua perbandingan
 * melewati `timingSafeEqual`, yang lebih dulu menyamakan panjang dengan
 * SHA-256, sehingga waktu eksekusi tidak bergantung pada panjang, posisi
 * karakter yang berbeda, maupun jumlah karakter yang cocok.
 *
 * Fungsi ini murni modul (tidak menyentuh `Env`), jadi bisa diuji langsung di
 * Node lewat `scripts/unit-secure.mjs` selain di dalam Worker.
 */
import { AppError } from './errors.js';

const encoder = new TextEncoder();

function toHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(text));
  return toHex(digest);
}

/**
 * Perbandingan waktu-konstan:
 * 1. kedua nilai di-hash SHA-256 lebih dulu (panjang hasil selalu 32 byte),
 * 2. seluruh byte di-XOR satu per satu tanpa berhenti lebih awal.
 * XOR panjang gabungan ikut dihitung supaya panjang berbeda pun menghasilkan
 * false tanpa jalur cepat.
 */
export async function timingSafeEqual(a: string, b: string): Promise<boolean> {
  const [left, right] = await Promise.all([sha256Hex(a), sha256Hex(b)]);
  let diff = a.length ^ b.length;
  for (let i = 0; i < left.length; i += 1) {
    diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  }
  return diff === 0;
}

/** Ambil token dari header `Authorization: Bearer <token>`. */
export function bearerToken(header: string | undefined): string {
  if (!header) return '';
  const scheme = 'bearer ';
  if (header.slice(0, scheme.length).toLowerCase() !== scheme) return '';
  return header.slice(scheme.length).trim();
}

/** Cocokkan token bearer dengan secret secara waktu-konstan. */
export async function bearerMatches(header: string | undefined, expected: string | undefined): Promise<boolean> {
  const token = bearerToken(header);
  if (!token || !expected) return false;
  return timingSafeEqual(token, expected);
}

/** Tolak dengan UNAUTHORIZED bila token tidak cocok dengan secret. */
export async function assertBearer(header: string | undefined, expected: string | undefined): Promise<void> {
  if (!(await bearerMatches(header, expected))) {
    throw new AppError('UNAUTHORIZED');
  }
}

const SIGNATURE_PREFIX = 'sha256=';

/** Tanda tangan HMAC-SHA256 body, format webhook umum: `sha256=<hex>`. */
export async function signWebhook(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = await crypto.subtle.sign('HMAC', key, encoder.encode(body));
  return SIGNATURE_PREFIX + toHex(mac);
}

/**
 * Fase 21 (M20): tanda tangan webhook format `x-ts + "." + body`,
 * hex murni HMAC-SHA256 (tanpa prefiks `sha256=`).
 */
export async function signWebhookPayload(secret: string, ts: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = await crypto.subtle.sign('HMAC', key, encoder.encode(`${ts}.${body}`));
  return toHex(mac);
}

/** Verifikasi tanda tangan webhook waktu-konstan (header kosong = tidak cocok). */
export async function verifyWebhookSignature(
  secret: string | undefined,
  body: string,
  signature: string | undefined,
): Promise<boolean> {
  if (!secret || !signature) return false;
  return timingSafeEqual(await signWebhook(secret, body), signature.trim().toLowerCase());
}
