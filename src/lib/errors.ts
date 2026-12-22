/**
 * Satu-satunya jalur error untuk seluruh Worker.
 * Envelope: { error, code, message, detail? }
 * - code: enum tertutup (tidak boleh bertambah tanpa mengubah dokumen)
 * - message: teks generik milik kita, bukan pesan internal Cloudflare
 * - detail: opsional, data tidak sensitif (mis. nama field yang gagal validasi)
 * - stack trace tidak pernah masuk ke respons
 */

export const ERROR_STATUS = {
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  MODEL_NOT_FOUND: 404,
  METHOD_NOT_ALLOWED: 405,
  VALIDATION: 422,
  CHECKSUM_MISMATCH: 422,
  DECRYPT_FAILED: 422,
  CONFLICT: 409,
  ILLEGAL_TRANSITION: 409,
  SAME_STATE: 409,
  NEED_TEST: 409,
  PROVIDER_SKIP: 409,
  PROVIDER_LOW_SCORE: 409,
  PERSONA_REUSED: 409,
  ALIAS_TOMBSTONED: 409,
  NEED_SECOND_DOMAIN: 409,
  ASSET_EXHAUSTED: 409,
  ASSET_EXPIRED: 409,
  INSUFFICIENT_CREDIT: 409,
  ALREADY_REPLAYED: 409,
  PAYLOAD_TOO_LARGE: 413,
  KEY_MISSING: 503,
  ROUTER_OFF: 503,
  MAINTENANCE: 503,
  NO_ACCOUNT: 503,
  NO_DOMAIN: 503,
  ALL_FAILED: 502,
  BUDGET: 429,
  INTERNAL: 500,
} as const;

export type ErrorCode = keyof typeof ERROR_STATUS;

const MESSAGES: Record<ErrorCode, string> = {
  UNAUTHORIZED: 'missing or invalid credentials',
  FORBIDDEN: 'not allowed for this credential',
  NOT_FOUND: 'resource not found',
  MODEL_NOT_FOUND: 'model alias not found',
  METHOD_NOT_ALLOWED: 'method not allowed for this route',
  VALIDATION: 'request is invalid',
  CHECKSUM_MISMATCH: 'x-checksum does not match the request body',
  DECRYPT_FAILED: 'payload could not be decrypted',
  CONFLICT: 'request conflicts with current state',
  ILLEGAL_TRANSITION: 'account state transition is not allowed',
  SAME_STATE: 'account is already in the requested state',
  PROVIDER_SKIP: 'provider is marked skip',
  PROVIDER_LOW_SCORE: 'provider score is below settings.min_score',
  PERSONA_REUSED: 'persona already used on this provider',
  ALIAS_TOMBSTONED: 'alias was purged recently and cannot be reused yet',
  NEED_SECOND_DOMAIN: 'at least two healthy domains are required',
  ASSET_EXHAUSTED: 'card or phone is exhausted or cooling down',
  ASSET_EXPIRED: 'card is expired',
  INSUFFICIENT_CREDIT: 'credit balance would become negative',
  ALREADY_REPLAYED: 'dlq item has already been replayed',
  NEED_TEST: 'adapter must pass test before enabling',
  PAYLOAD_TOO_LARGE: 'request body exceeds the allowed size',
  KEY_MISSING: 'vault key version is not present in the ring',
  ROUTER_OFF: 'router is disabled',
  MAINTENANCE: 'service is in maintenance mode',
  NO_ACCOUNT: 'no eligible account for this request',
  NO_DOMAIN: 'no healthy domain available',
  ALL_FAILED: 'all upstream attempts failed',
  BUDGET: 'quota exhausted for this credential',
  INTERNAL: 'internal error',
};

export interface ErrorEnvelope {
  error: true;
  code: ErrorCode;
  message: string;
  detail?: unknown;
}

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly detail?: unknown;
  private readonly statusOverride?: number;

  constructor(code: ErrorCode, detail?: unknown, statusOverride?: number, messageOverride?: string) {
    super(messageOverride ?? MESSAGES[code]);
    this.name = 'AppError';
    this.code = code;
    if (detail !== undefined) this.detail = detail;
    this.statusOverride = statusOverride;
  }

  get status(): number {
    return this.statusOverride ?? ERROR_STATUS[this.code];
  }
}

export function errorEnvelope(error: AppError): ErrorEnvelope {
  const body: ErrorEnvelope = {
    error: true,
    code: error.code,
    message: error.message || MESSAGES[error.code],
  };
  if (error.detail !== undefined) body.detail = error.detail;
  return body;
}