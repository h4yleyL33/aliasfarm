/**
 * M5 — vault crypto.
 *
 * Isi:
 *  - AES-GCM 256 untuk semua rahasia akun (password, TOTP, backup codes)
 *  - password acak 24 karakter dengan jaminan 4 kelas karakter
 *  - backup codes 10 buah, format XXXX-XXXX
 *  - TOTP RFC 6238 (HMAC-SHA1, 30 detik, 6 digit) + verifikasi berjendela
 *
 * Kunci turunan: SHA-256("aliasfarm:vault:v<key_version>:" + VAULT_KEY).
 * `key_version` dibaca dari tabel `settings` supaya rotasi (M19/Fase 21) bisa
 * menaikkan versi tanpa mengubah kode: ciphertext lama tetap terbuka dengan
 * versi yang tercatat saat ia dibuat.
 *
 * Tidak ada rahasia yang pernah dikembalikan oleh fungsi di file ini kecuali
 * lewat `unseal`, dan `unseal` hanya dipanggil oleh modul akun pada rute admin.
 */

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const IV_BYTES = 12;
export const PASSWORD_LENGTH = 24;
export const BACKUP_CODE_COUNT = 10;
export const TOTP_PERIOD = 30;
export const TOTP_DIGITS = 6;
export const TOTP_SECRET_BYTES = 20;

/** Charset tanpa karakter ambigu (I, O, l, o, 0, 1). */
const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const LOWER = 'abcdefghijkmnopqrstuvwxyz';
const DIGIT = '23456789';
const SYMBOL = '!@#$%^&*-_=+';
const PASSWORD_ALPHABET = UPPER + LOWER + DIGIT + SYMBOL;
const BACKUP_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

// ---------- acak seragam ----------

/**
 * Bilangan bulat seragam di [0, max). Penolakan sampling: tidak ada bias modulo.
 */
function randomInt(max: number): number {
  if (max <= 0 || max > 0xffff_ffff) throw new Error('randomInt: max di luar rentang');
  const limit = Math.floor(0x1_0000_0000 / max) * max;
  const buffer = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(buffer);
    if (buffer[0] < limit) return buffer[0] % max;
  }
}

function pick(alphabet: string): string {
  return alphabet[randomInt(alphabet.length)];
}

function shuffle<T>(items: T[]): T[] {
  for (let i = items.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    const tmp = items[i];
    items[i] = items[j];
    items[j] = tmp;
  }
  return items;
}

// ---------- base64 (untuk kolom *_ct / *_iv) ----------

export function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

// ---------- base32 (untuk secret TOTP) ----------

export function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(text: string): Uint8Array {
  const clean = text.replace(/[\s=-]/g, '').toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of clean) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index < 0) throw new Error('base32: karakter tidak valid');
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

// ---------- AES-GCM ----------

export interface Sealed {
  ct: string;
  iv: string;
}

export async function deriveVaultKey(vaultKey: string, keyVersion: number): Promise<CryptoKey> {
  if (!vaultKey) throw new Error('VAULT_KEY kosong');
  if (!Number.isInteger(keyVersion) || keyVersion < 1) throw new Error('key_version tidak valid');
  const digest = await crypto.subtle.digest(
    'SHA-256',
    encoder.encode(`aliasfarm:vault:v${keyVersion}:${vaultKey}`),
  );
  return crypto.subtle.importKey('raw', digest, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

/**
 * Fase 15 follow-up: kunci backup diturunkan via HKDF-SHA256, terpisah dari
 * vault key. Salt acak 16 byte disimpan di `settings.backup_salt` (dibuat
 * sekali saat pertama dipakai); info tetap `aliasfarm-backup-v2`.
 */
export const BACKUP_KEY_INFO = 'aliasfarm-backup-v2';
export const BACKUP_SALT_BYTES = 16;

export async function deriveBackupKey(vaultKey: string, salt: Uint8Array): Promise<CryptoKey> {
  if (!vaultKey) throw new Error('VAULT_KEY kosong');
  if (salt.byteLength === 0) throw new Error('salt backup kosong');
  const base = await crypto.subtle.importKey('raw', encoder.encode(vaultKey), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt,
      info: encoder.encode(BACKUP_KEY_INFO),
    },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function seal(key: CryptoKey, plaintext: string): Promise<Sealed> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoder.encode(plaintext));
  return { ct: toBase64(new Uint8Array(ciphertext)), iv: toBase64(iv) };
}

export async function unseal(key: CryptoKey, sealed: Sealed): Promise<string> {
  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromBase64(sealed.iv) },
    key,
    fromBase64(sealed.ct),
  );
  return decoder.decode(plaintext);
}

// ---------- rahasia akun ----------

/** 24 karakter, dijamin mengandung huruf besar, kecil, angka, dan simbol. */
export function generatePassword(length = PASSWORD_LENGTH): string {
  if (length < 4) throw new Error('password minimal 4 karakter');
  const chars = [pick(UPPER), pick(LOWER), pick(DIGIT), pick(SYMBOL)];
  while (chars.length < length) chars.push(pick(PASSWORD_ALPHABET));
  return shuffle(chars).join('');
}

/** Secret TOTP 20 byte -> 32 karakter base32 (tanpa padding). */
export function generateTotpSecret(): string {
  return base32Encode(crypto.getRandomValues(new Uint8Array(TOTP_SECRET_BYTES)));
}

/** 10 kode, masing-masing 8 karakter berformat XXXX-XXXX. */
export function generateBackupCodes(count = BACKUP_CODE_COUNT): string[] {
  const codes: string[] = [];
  const seen = new Set<string>();
  while (codes.length < count) {
    let raw = '';
    for (let i = 0; i < 8; i++) raw += pick(BACKUP_ALPHABET);
    const formatted = `${raw.slice(0, 4)}-${raw.slice(4)}`;
    if (seen.has(formatted)) continue;
    seen.add(formatted);
    codes.push(formatted);
  }
  return codes;
}

// ---------- TOTP RFC 6238 ----------

export function totpStep(unixSeconds: number, period = TOTP_PERIOD): number {
  if (!Number.isFinite(unixSeconds) || unixSeconds < 0) throw new Error('timestamp tidak valid');
  return Math.floor(unixSeconds / period);
}

async function hotp(secret: Uint8Array, counter: number, digits: number): Promise<string> {
  const message = new Uint8Array(8);
  let remaining = BigInt(counter);
  for (let i = 7; i >= 0; i--) {
    message[i] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  const key = await crypto.subtle.importKey(
    'raw',
    secret,
    { name: 'HMAC', hash: 'SHA-1' },
    false,
    ['sign'],
  );
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, message));
  const offset = mac[mac.length - 1] & 0x0f;
  const binary =
    ((mac[offset] & 0x7f) << 24) |
    (mac[offset + 1] << 16) |
    (mac[offset + 2] << 8) |
    mac[offset + 3];
  return String(binary % 10 ** digits).padStart(digits, '0');
}

export async function totpCode(
  secretBase32: string,
  unixSeconds: number,
  options: { period?: number; digits?: number } = {},
): Promise<string> {
  const period = options.period ?? TOTP_PERIOD;
  const digits = options.digits ?? TOTP_DIGITS;
  return hotp(base32Decode(secretBase32), totpStep(unixSeconds, period), digits);
}

/** Cek kode dengan jendela ±1 langkah (toleransi clock drift). */
export async function totpVerify(
  secretBase32: string,
  code: string,
  unixSeconds: number,
  window = 1,
): Promise<boolean> {
  const candidate = code.replace(/\s/g, '');
  const secret = base32Decode(secretBase32);
  const step = totpStep(unixSeconds);
  let match = false;
  for (let offset = -window; offset <= window; offset++) {
    if (step + offset < 0) continue;
    const expected = await hotp(secret, step + offset, TOTP_DIGITS);
    let diff = 0;
    for (let i = 0; i < expected.length; i++) {
      diff |= (expected.charCodeAt(i) ^ (candidate.charCodeAt(i) || 0)) & 0xff;
    }
    if (diff === 0 && expected.length === candidate.length) match = true;
  }
  return match;
}
