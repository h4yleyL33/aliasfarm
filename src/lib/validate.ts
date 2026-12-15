/**
 * Parsing body yang sudah dibaca `bodyGuard` dan validasi field sederhana.
 * Semua kegagalan menjadi VALIDATION dengan `detail.field` — tidak pernah
 * membocorkan nilai yang dikirim.
 *
 * `bodyGuard` menyimpan byte mentah di context, jadi handler cukup memanggil
 * `readJsonObject(c.get('bodyBytes'))`; tidak ada pembacaan stream kedua.
 */
import { AppError } from './errors.js';

export type Json = Record<string, unknown>;

const decoder = new TextDecoder();

export function readJsonObject(bytes: Uint8Array | undefined): Json {
  if (!bytes || bytes.byteLength === 0) throw new AppError('VALIDATION', { field: 'body' });
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoder.decode(bytes));
  } catch {
    throw new AppError('VALIDATION', { field: 'body' });
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AppError('VALIDATION', { field: 'body' });
  }
  return parsed as Json;
}

function invalid(field: string): never {
  throw new AppError('VALIDATION', { field });
}

/** String wajib, dipangkas, panjang di antara min..max. */
export function requireString(
  body: Json,
  field: string,
  options: { min?: number; max?: number } = {},
): string {
  const value = body[field];
  if (typeof value !== 'string') invalid(field);
  const trimmed = value.trim();
  const min = options.min ?? 1;
  const max = options.max ?? 200;
  if (trimmed.length < min || trimmed.length > max) invalid(field);
  return trimmed;
}

/** String opsional; `undefined` bila tidak dikirim, `null` bila eksplisit null. */
export function optionalString(
  body: Json,
  field: string,
  options: { min?: number; max?: number } = {},
): string | null | undefined {
  if (!(field in body)) return undefined;
  const value = body[field];
  if (value === null) return null;
  if (typeof value !== 'string') invalid(field);
  const trimmed = value.trim();
  const min = options.min ?? 0;
  const max = options.max ?? 500;
  if (trimmed.length < min || trimmed.length > max) invalid(field);
  return trimmed;
}

/** Bilangan bulat wajib dalam rentang. */
export function requireInt(
  body: Json,
  field: string,
  options: { min?: number; max?: number } = {},
): number {
  const value = body[field];
  if (typeof value !== 'number' || !Number.isInteger(value)) invalid(field);
  const min = options.min ?? Number.MIN_SAFE_INTEGER;
  const max = options.max ?? Number.MAX_SAFE_INTEGER;
  if (value < min || value > max) invalid(field);
  return value;
}

export function optionalInt(
  body: Json,
  field: string,
  options: { min?: number; max?: number } = {},
): number | undefined {
  if (!(field in body) || body[field] === null) return undefined;
  return requireInt(body, field, options);
}
