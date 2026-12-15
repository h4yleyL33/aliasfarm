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
  VALIDATION: 400,
  CONFLICT: 409,
  PAYLOAD_TOO_LARGE: 413,
  ROUTER_OFF: 503,
  MAINTENANCE: 503,
  NO_ACCOUNT: 503,
  ALL_FAILED: 502,
  BUDGET: 429,
  INTERNAL: 500,
} as const;

export type ErrorCode = keyof typeof ERROR_STATUS;

const MESSAGES: Record<ErrorCode, string> = {
  UNAUTHORIZED: 'missing or invalid credentials',
  FORBIDDEN: 'not allowed for this credential',
  NOT_FOUND: 'resource not found',
  VALIDATION: 'request is invalid',
  CONFLICT: 'request conflicts with current state',
  PAYLOAD_TOO_LARGE: 'request body exceeds the allowed size',
  ROUTER_OFF: 'router is disabled',
  MAINTENANCE: 'service is in maintenance mode',
  NO_ACCOUNT: 'no eligible account for this request',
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

  constructor(code: ErrorCode, detail?: unknown) {
    super(MESSAGES[code]);
    this.name = 'AppError';
    this.code = code;
    if (detail !== undefined) this.detail = detail;
  }

  get status(): number {
    return ERROR_STATUS[this.code];
  }
}

export function errorEnvelope(error: AppError): ErrorEnvelope {
  const body: ErrorEnvelope = {
    error: true,
    code: error.code,
    message: MESSAGES[error.code],
  };
  if (error.detail !== undefined) body.detail = error.detail;
  return body;
}