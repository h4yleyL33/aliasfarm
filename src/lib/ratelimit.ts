/**
 * Fase 24 — rate limit admin.
 *
 * Token bucket in-memory per isolate, dikunci per IP klien
 * (`cf-connecting-ip`, lalu `x-forwarded-for` pertama, fallback `unknown`).
 * Tidak menambah tabel/ migrasi: `db-verify` tetap 30 tabel aplikasi.
 *
 * Catatan: antar-isolate Worker state tidak dibagi (best-effort per isolate);
 * batas ini melindungi satu isolate dari burst/brute-force lokal.
 */
export interface RateLimitDecision {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
  limit: number;
}

export class TokenBucketLimiter {
  private readonly buckets = new Map<string, { tokens: number; updatedAt: number }>();

  constructor(
    private readonly capacity: number,
    private readonly refillPerSecond: number,
  ) {}

  consume(key: string, nowMs: number = Date.now()): RateLimitDecision {
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { tokens: this.capacity, updatedAt: nowMs };
      this.buckets.set(key, bucket);
      this.prune(nowMs);
    } else {
      const elapsedSeconds = Math.max(0, nowMs - bucket.updatedAt) / 1000;
      bucket.tokens = Math.min(this.capacity, bucket.tokens + elapsedSeconds * this.refillPerSecond);
      bucket.updatedAt = nowMs;
    }
    if (bucket.tokens >= 0.999999) {
      bucket.tokens = Math.max(0, bucket.tokens - 1);
      return {
        allowed: true,
        remaining: Math.floor(bucket.tokens),
        retryAfterSeconds: 0,
        limit: this.capacity,
      };
    }
    const deficit = 1 - bucket.tokens;
    const retryAfterSeconds = Math.max(1, Math.ceil(deficit / Math.max(0.001, this.refillPerSecond)));
    return {
      allowed: false,
      remaining: 0,
      retryAfterSeconds,
      limit: this.capacity,
    };
  }

  reset(): void {
    this.buckets.clear();
  }

  private prune(nowMs: number): void {
    if (this.buckets.size <= 1024) return;
    const staleMs = 10 * 60 * 1000;
    for (const [key, bucket] of this.buckets) {
      if (nowMs - bucket.updatedAt > staleMs) this.buckets.delete(key);
    }
  }
}

export function clientIpFromHeaders(headers: Headers): string {
  const cf = headers.get('cf-connecting-ip');
  if (cf !== null && cf.trim() !== '') return cf.trim();
  const fwd = headers.get('x-forwarded-for');
  if (fwd !== null && fwd.trim() !== '') return fwd.split(',')[0].trim();
  return 'unknown';
}
