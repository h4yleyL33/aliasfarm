import { AppError } from './errors.js';
import type { MiddlewareHandler } from 'hono';
import type { Env } from '../env.js';

export const MAX_BODY_BYTES = 1024 * 1024;

/**
 * Batas body 1 MB, dijalankan sebelum auth & routing.
 * - content-length > batas -> langsung 413
 * - body tanpa content-length dibaca bertahap dan dibatalkan begitu lewat batas
 * - byte body yang sudah dibaca disimpan di context (`bodyBytes`) supaya handler
 *   tidak perlu membaca stream dua kali
 */
export const bodyGuard: MiddlewareHandler<{ Bindings: Env; Variables: { bodyBytes: Uint8Array } }> =
  async (c, next) => {
    const method = c.req.method.toUpperCase();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
      return next();
    }

    const declared = Number(c.req.header('content-length') ?? '');
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      throw new AppError('PAYLOAD_TOO_LARGE');
    }

    const stream = c.req.raw.body;
    if (!stream) {
      c.set('bodyBytes', new Uint8Array());
      return next();
    }

    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > MAX_BODY_BYTES) throw new AppError('PAYLOAD_TOO_LARGE');
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }

    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    c.set('bodyBytes', bytes);
    await next();
  };