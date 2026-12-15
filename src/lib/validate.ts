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

/**
 * Seperti `optionalInt`, tapi `null` eksplisit dipertahankan supaya PATCH bisa
 * mengosongkan kolom nullable (`credits`, `window_days`, `daily_cap`).
 */
export function optionalIntOrNull(
  body: Json,
  field: string,
  options: { min?: number; max?: number } = {},
): number | null | undefined {
  if (!(field in body)) return undefined;
  if (body[field] === null) return null;
  return requireInt(body, field, options);
}

export function optionalBool(body: Json, field: string): boolean | undefined {
  if (!(field in body)) return undefined;
  const value = body[field];
  if (typeof value !== 'boolean') invalid(field);
  return value;
}

/** Nilai wajib yang harus salah satu dari daftar tertutup. */
export function requireEnum<T extends string>(
  body: Json,
  field: string,
  values: readonly T[],
): T {
  const value = requireString(body, field, { min: 1, max: 40 });
  if (!(values as readonly string[]).includes(value)) invalid(field);
  return value as T;
}

export function optionalEnum<T extends string>(
  body: Json,
  field: string,
  values: readonly T[],
): T | undefined {
  if (!(field in body) || body[field] === null) return undefined;
  return requireEnum(body, field, values);
}

/** Segmen path berupa bilangan bulat positif. */
export function requireIntParam(raw: string | undefined, field = 'id'): number {
  if (!raw || !/^\d+$/.test(raw)) invalid(field);
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id < 1) invalid(field);
  return id;
}
