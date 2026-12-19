/**
 * Fase 24 — redaksi log.
 *
 * Semua log yang memuat error/objek melewati modul ini supaya nilai rahasia
 * (password, TOTP, token, cookie, authorization, backup code, serta nilai
 * secret environment) tidak pernah tertulis ke log Worker/wrangler.
 *
 * Modul ini sengaja tidak mengimpor berkas lokal agar bisa diuji langsung
 * oleh `scripts/unit-log.mjs` (dikompilasi dengan tsc ke folder sementara).
 */

const SENSITIVE_KEY_RE =
  /^(password|passwd|pass|pwd|totp|totp_secret|secret|client_secret|token|tokens?|access_token|refresh_token|id_token|authorization|proxy-authorization|api_key|x-api-key|x-csrf|cookie|set-cookie|backup_codes?|session|session_blob|key|vault_key|vault_keys|router_key|router_key_prev|webhook_secret|telegram_token|passphrase)$/i;

const SECRET_ENV_KEYS = [
  'API_KEY',
  'ROUTER_KEY',
  'ROUTER_KEY_PREV',
  'VAULT_KEY',
  'VAULT_KEYS',
  'WEBHOOK_SECRET',
  'TELEGRAM_TOKEN',
] as const;

/** Nilai secret environment yang layak di-redact (panjang >= 6). */
export function envSecretValues(env: unknown): string[] {
  if (!env || typeof env !== 'object') return [];
  const source = env as Record<string, unknown>;
  const values: string[] = [];
  for (const key of SECRET_ENV_KEYS) {
    const value = source[key];
    if (typeof value !== 'string' || value.length < 6) continue;
    if (key === 'VAULT_KEYS') {
      try {
        const parsed = JSON.parse(value) as Record<string, unknown>;
        for (const item of Object.values(parsed)) {
          if (typeof item === 'string' && item.length >= 6) values.push(item);
        }
      } catch {
        values.push(value);
      }
      continue;
    }
    values.push(value);
  }
  return values;
}

export function redactString(input: string, secrets: readonly string[] = []): string {
  let out = input;
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 4 && out.includes(secret)) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  out = out.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]');
  out = out.replace(
    /((?:password|passwd|totp_secret|secret|access_token|refresh_token|authorization|api_key|x-api-key|cookie|backup_codes?)\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}]+)/gi,
    '$1"[REDACTED]"',
  );
  return out;
}

function redactEntry(
  key: string,
  value: unknown,
  secrets: readonly string[],
  depth: number,
  seen: WeakSet<object>,
): unknown {
  if (SENSITIVE_KEY_RE.test(key)) return '[REDACTED]';
  return redactValue(value, secrets, depth, seen);
}

export function redactValue(
  value: unknown,
  secrets: readonly string[] = [],
  depth = 0,
  seen: WeakSet<object> = new WeakSet<object>(),
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactString(value, secrets);
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return value;
  if (typeof value === 'function' || typeof value === 'symbol') return '[UNPRINTABLE]';
  if (depth > 6) return '[MAX_DEPTH]';
  if (value instanceof Error) {
    const out: Record<string, unknown> = {
      name: value.name,
      message: redactString(value.message, secrets),
    };
    if (value.stack) out.stack = redactString(value.stack, secrets);
    const cause = (value as { cause?: unknown }).cause;
    if (cause !== undefined) out.cause = redactValue(cause, secrets, depth + 1, seen);
    return out;
  }
  if (typeof value === 'object') {
    if (seen.has(value)) return '[CIRCULAR]';
    seen.add(value);
    if (Array.isArray(value)) {
      return value.slice(0, 100).map((item) => redactValue(item, secrets, depth + 1, seen));
    }
    if (value instanceof Map) {
      const out: Record<string, unknown> = {};
      for (const [key, item] of [...value.entries()].slice(0, 100)) {
        out[String(key)] = redactEntry(String(key), item, secrets, depth + 1, seen);
      }
      return out;
    }
    if (value instanceof Set) {
      return [...value].slice(0, 100).map((item) => redactValue(item, secrets, depth + 1, seen));
    }
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>).slice(0, 100)) {
      out[key] = redactEntry(key, item, secrets, depth + 1, seen);
    }
    return out;
  }
  return String(value);
}

export function logError(event: string, env: unknown, ...values: unknown[]): void {
  const secrets = envSecretValues(env);
  console.error(event, ...values.map((value) => redactValue(value, secrets)));
}

export function logWarn(event: string, env: unknown, ...values: unknown[]): void {
  const secrets = envSecretValues(env);
  console.warn(event, ...values.map((value) => redactValue(value, secrets)));
}

export function logInfo(event: string, env: unknown, ...values: unknown[]): void {
  const secrets = envSecretValues(env);
  console.log(event, ...values.map((value) => redactValue(value, secrets)));
}
