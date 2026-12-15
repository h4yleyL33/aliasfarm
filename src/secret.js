import crypto from 'node:crypto';
import { cfg } from './config.js';

const MAGIC = 'enc:v1:';

function key() {
  if (!cfg.farmKey) return null;
  return crypto.scryptSync(cfg.farmKey, 'farm-salt-v1', 32);
}

/** Enkripsi objek/string jadi satu blob base64. Tanpa FARM_KEY -> plain: prefix. */
export function seal(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? null);
  const k = key();
  if (!k) return `plain:${text}`;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', k, iv);
  const enc = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${MAGIC}${Buffer.concat([iv, tag, enc]).toString('base64')}`;
}

/** Balikkan hasil seal(). Objek dikembalikan sebagai objek. */
export function open(blob, fallback = null) {
  if (blob === null || blob === undefined || blob === '') return fallback;
  try {
    if (blob.startsWith('plain:')) return parseMaybe(blob.slice(6));
    if (!blob.startsWith(MAGIC)) return parseMaybe(blob);
    const k = key();
    if (!k) return fallback;
    const raw = Buffer.from(blob.slice(MAGIC.length), 'base64');
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const data = raw.subarray(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', k, iv);
    decipher.setAuthTag(tag);
    const text = Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
    return parseMaybe(text);
  } catch {
    return fallback;
  }
}

function parseMaybe(text) {
  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[') || trimmed === 'null') {
    try {
      return JSON.parse(trimmed);
    } catch {
      return text;
    }
  }
  return text;
}

/** Password acak yang lolos aturan umum (huruf besar/kecil/angka/simbol). */
export function makePassword(length = 20) {
  const lower = 'abcdefghijkmnopqrstuvwxyz';
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const digit = '23456789';
  const symbol = '!@#$%^&*-_=+';
  const all = lower + upper + digit + symbol;
  const pick = (set) => set[crypto.randomInt(set.length)];
  const chars = [pick(lower), pick(upper), pick(digit), pick(symbol)];
  while (chars.length < length) chars.push(pick(all));
  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}
