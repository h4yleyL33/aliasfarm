/**
 * Ekstraksi OTP dari teks. Regex fallback generik `\b(\d{4,8})\b`.
 * Dipisah dari `modules/mail.ts` supaya bisa dipakai route test parser tanpa
 * mengimpor handler email.
 */
export type FallbackField = 'subject' | 'body';

export const FALLBACK_REGEX = /\b(\d{4,8})\b/;
