import { AppError } from './errors.js';

/** Perbandingan waktu-konstan untuk string (panjang ikut dibandingkan). */
export function timingSafeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const left = encoder.encode(a);
  const right = encoder.encode(b);
  let diff = left.length ^ right.length;
  const len = Math.max(left.length, right.length);
  for (let i = 0; i < len; i++) {
    diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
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

/** Tolak dengan UNAUTHORIZED bila token tidak cocok dengan secret. */
export function assertBearer(header: string | undefined, expected: string | undefined): void {
  const token = bearerToken(header);
  if (!expected || !token || !timingSafeEqual(token, expected)) {
    throw new AppError('UNAUTHORIZED');
  }
}