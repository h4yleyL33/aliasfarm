/**
 * Implementasi TOTP referensi untuk harness, ditulis ulang dari RFC 6238 /
 * RFC 4226 memakai `node:crypto`. Tujuannya bukan dipakai produksi, tapi
 * menjadi pembanding independen terhadap implementasi Worker (`src/lib/crypto.ts`).
 *
 * Sudah diuji terhadap vektor resmi RFC 6238 (SHA-1, secret ASCII
 * "12345678901234567890") di `selfTest()`.
 */
import { createHmac } from 'node:crypto';

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Decode(text) {
  const clean = text.replace(/[\s=-]/g, '').toUpperCase();
  let bits = 0;
  let value = 0;
  const out = [];
  for (const char of clean) {
    const index = BASE32.indexOf(char);
    if (index < 0) throw new Error(`base32: karakter tidak valid (${char})`);
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function hotp(secretBytes, counter, digits = 6) {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac('sha1', secretBytes).update(message).digest();
  const offset = mac[mac.length - 1] & 0x0f;
  const binary =
    ((mac[offset] & 0x7f) << 24) |
    (mac[offset + 1] << 16) |
    (mac[offset + 2] << 8) |
    mac[offset + 3];
  return String(binary % 10 ** digits).padStart(digits, '0');
}

export function totp(secretBytes, unixSeconds, { period = 30, digits = 6 } = {}) {
  return hotp(secretBytes, Math.floor(unixSeconds / period), digits);
}

const RFC_VECTORS = [
  { at: 59, expected: '94287082' },
  { at: 1111111109, expected: '07081804' },
  { at: 1234567890, expected: '89005924' },
  { at: 2000000000, expected: '69279037' },
];

/** Kembalikan daftar hasil uji vektor; kosong berarti implementasi cocok. */
export function selfTest() {
  const secret = Buffer.from('12345678901234567890', 'ascii');
  const mismatches = [];
  for (const vector of RFC_VECTORS) {
    const got = totp(secret, vector.at, { digits: 8 });
    if (got !== vector.expected) mismatches.push(`T=${vector.at}: ${got} != ${vector.expected}`);
  }
  return mismatches;
}
