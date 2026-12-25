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
 *
 * Fase 24 (akar masalah [148]): bila body chunked melewati batas, sisa stream
 * tetap dibaca sampai `done` (dibatasi DRAIN_LIMIT) sebelum 413 dikirim. Tanpa
 * menghabiskan stream, workerd memutus koneksi chunked sebelum respons 413
 * terkirim sehingga klien melihat "terminated" dan harus retry.
 */
export const bodyGuard: MiddlewareHandler<{ Bindings: Env; Variables: { bodyBytes: Uint8Array } }> =
  async (c, next) => {
    const method = c.req.method.toUpperCase();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
      return next();
    }

    const declaredHeader = c.req.header('content-length');
    const declared = Number(declaredHeader ?? '');
    const declaredPresent = declaredHeader !== undefined && declaredHeader !== '';
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      throw new AppError('PAYLOAD_TOO_LARGE');
    }

    const stream = c.req.raw.body;
    if (!stream) {
      c.set('bodyBytes', new Uint8Array());
      return next();
    }

    // Fase 40: mayoritas klien mengirim content-length. Baca sekaligus lewat
    // arrayBuffer() (native, tanpa loop chunk JS) lalu cek ulang batas aktual.
    if (declaredPresent && Number.isFinite(declared) && declared >= 0) {
      const buffer = await c.req.raw.arrayBuffer();
      if (buffer.byteLength > MAX_BODY_BYTES) throw new AppError('PAYLOAD_TOO_LARGE');
      c.set('bodyBytes', new Uint8Array(buffer));
      return next();
    }

    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    let exceeded = false;
    const drainLimit = MAX_BODY_BYTES * 8;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (exceeded || total > MAX_BODY_BYTES) {
          exceeded = true;
          // Buang sisa chunk sampai stream selesai supaya klien chunked tidak
          // melihat koneksi diputus ("terminated") sebelum respon 413 tiba.
          if (total > drainLimit) {
            try {
              await reader.cancel();
            } catch {
              // Stream sudah tertutup / dibatalkan runtime.
            }
            break;
          }
          continue;
        }
        chunks.push(value);
      }
    } catch (error) {
      try {
        await reader.cancel(error);
      } catch {
        // Stream sudah tertutup / dibatalkan runtime.
      }
      throw error;
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Lock sudah lepas.
      }
    }
    if (exceeded) throw new AppError('PAYLOAD_TOO_LARGE');

    // Fase 39: satu chunk (umum untuk body kecil) tidak perlu disalin ulang.
    let bytes: Uint8Array;
    if (chunks.length === 1 && chunks[0].byteLength === total) {
      bytes = chunks[0];
    } else {
      bytes = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
    }
    c.set('bodyBytes', bytes);
    await next();
  };
