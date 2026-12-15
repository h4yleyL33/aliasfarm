/**
 * Pembacaan `MAIL_DOMAINS`.
 *
 * Nilainya JSON array di `wrangler.jsonc` `vars` (non-secret). Kalau bentuknya
 * rusak, jangan menebak: kembalikan daftar kosong dan catat di log, supaya
 * kegagalan konfigurasi terlihat sebagai "domain tidak terdaftar", bukan
 * sebagai alamat yang diam-diam dibuat di domain salah.
 */
export function parseMailDomains(raw: string | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      console.error('mail_domains_not_array');
      return [];
    }
    return parsed
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim().toLowerCase())
      .filter((item) => item.length > 0);
  } catch {
    console.error('mail_domains_invalid_json');
    return [];
  }
}

export function isMailDomain(raw: string | undefined, domain: string): boolean {
  return parseMailDomains(raw).includes(domain.trim().toLowerCase());
}

/** Normalisasi nama domain: huruf kecil, tanpa titik di ujung. */
export function normalizeDomain(input: string): string {
  return input.trim().toLowerCase().replace(/\.+$/, '');
}

const DOMAIN_RE = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export function isValidDomain(domain: string): boolean {
  return DOMAIN_RE.test(domain);
}
