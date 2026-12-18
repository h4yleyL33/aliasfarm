/**
 * M4 — handler email: disposisi per penerima, ekstraksi OTP, simpan ke `otps`.
 *
 * Disposisi:
 * - alias dikenal         -> simpan OTP, JANGAN forward.
 *   parser ada & cocok    -> skor 100.
 *   parser tak ada/gagal  -> fallback `\b(\d{4,8})\b` + event mail.unmatched_parser.
 * - recovery alias        -> forward FORWARD_TO + event mail.recovery.
 * - alias tak dikenal     -> forward FORWARD_TO + event mail.unknown_alias.
 * - penerima = FORWARD_TO -> loop guard, tidak pernah forward.
 *
 * Skor fallback: subject 90, body 60. Prioritas field mengikuti `priority_field`.
 */
import type { Env } from '../env.js';
import { AppError } from '../lib/errors.js';
import { recordEvent } from '../lib/events.js';
import { parseEmailRaw } from '../lib/mime.js';
import { FALLBACK_REGEX, type FallbackField } from '../lib/otp.js';
import { getParser, type ParserRow } from './parsers.js';
import { noteOtpReceived } from './accounts.js';
import { enqueueWebhookEvent } from './webhooks.js';

const MAX_RAW = 20 * 1024;
const MAX_SUBJECT = 500;
const STALE_SECONDS = 900;

export interface OtpHit {
  code: string;
  field: FallbackField;
  score: number;
  source: 'parser' | 'fallback';
}

function orderedFields(priority: string, subject: string, body: string): Array<{ field: FallbackField; text: string }> {
  if (priority === 'subject') return [{ field: 'subject', text: subject }, { field: 'body', text: body }];
  if (priority === 'body') return [{ field: 'body', text: body }, { field: 'subject', text: subject }];
  return [{ field: 'subject', text: subject }, { field: 'body', text: body }];
}

export function extractOtp(
  subject: string,
  body: string,
  parser: Pick<ParserRow, 'regex' | 'priority_field' | 'enabled'> | null,
): { hit: OtpHit | null; unmatched: boolean } {
  const priority = parser?.priority_field ?? 'any';
  const fields = orderedFields(priority, subject, body);

  if (parser && parser.enabled === 1) {
    let re: RegExp | null = null;
    try {
      re = new RegExp(parser.regex, 'i');
    } catch {
      re = null;
    }
    if (re) {
      for (const { field, text } of fields) {
        const m = re.exec(text);
        if (m && typeof m[1] === 'string' && m[1].length > 0) {
          return { hit: { code: m[1], field, score: 100, source: 'parser' }, unmatched: false };
        }
      }
    }
  }

  for (const { field, text } of fields) {
    const m = FALLBACK_REGEX.exec(text);
    if (m && m[1]) {
      return {
        hit: { code: m[1], field, score: field === 'subject' ? 90 : 60, source: 'fallback' },
        unmatched: true,
      };
    }
  }
  return { hit: null, unmatched: true };
}

function normalizeAddress(raw: string): string {
  const trimmed = raw.trim();
  const angle = /<([^>]+)>/.exec(trimmed);
  const addr = angle ? angle[1] : trimmed;
  return addr.trim().replace(/^mailto:/i, '').toLowerCase();
}

function truncate(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

interface AliasRow {
  alias: string;
  domain: string;
  provider_slug: string | null;
  recovery_alias: string | null;
  status: string;
}

export async function handleInboundEmail(env: Env, message: ForwardableEmailMessage): Promise<void> {
  const recipient = normalizeAddress(message.to);
  const forwardTo = normalizeAddress(env.FORWARD_TO);

  // Loop guard: email yang sudah diteruskan ke FORWARD_TO tidak pernah diteruskan lagi.
  if (!recipient || recipient === forwardTo) return;

  const rawBytes = new Uint8Array(await new Response(message.raw).arrayBuffer());
  const parsed = parseEmailRaw(rawBytes);
  const subject = truncate(parsed.subject || message.headers.get('subject') || '', MAX_SUBJECT);
  const body = parsed.text;
  const raw = truncate(parsed.raw, MAX_RAW);

  const db = env.DB;

  const known = await db
    .prepare('SELECT alias, domain, provider_slug, recovery_alias, status FROM aliases WHERE alias = ?')
    .bind(recipient)
    .first<AliasRow>();

  if (known) {
    const parser = known.provider_slug ? await getParser(db, known.provider_slug) : null;
    const { hit, unmatched } = extractOtp(subject, body, parser ?? null);

    await db
      .prepare(
        `INSERT INTO otps (alias, provider_slug, code, subject, raw, score)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        known.alias,
        known.provider_slug,
        hit?.code ?? null,
        subject,
        raw,
        hit?.score ?? null,
      )
      .run();

    // Fase 5: OTP pertama untuk alias akun `created` → `verified`
    // (dan `verified` → `onboarded` bila kredensial sudah lengkap).
    await noteOtpReceived(db, known.alias);

    // Fase 21 (M20): event webhook otp.received.
    await enqueueWebhookEvent(db, 'otp.received', known.alias, {
      alias: known.alias,
      provider_slug: known.provider_slug,
      code: hit?.code ?? null,
      subject,
    });

    if (unmatched) {
      await recordEvent(db, 'mail.unmatched_parser', known.alias, {
        provider_slug: known.provider_slug,
        reason: parser ? 'regex_tidak_cocok' : 'parser_tidak_ada',
        matched: hit ? { code: hit.code, field: hit.field, score: hit.score } : null,
      });
    }
    return;
  }

  const recovery = await db
    .prepare('SELECT alias, domain, provider_slug, recovery_alias, status FROM aliases WHERE recovery_alias = ?')
    .bind(recipient)
    .first<AliasRow>();

  if (recovery) {
    await message.forward(env.FORWARD_TO);
    await recordEvent(db, 'mail.recovery', recipient, {
      alias: recovery.alias,
      forwarded_to: env.FORWARD_TO,
    });
    return;
  }

  await message.forward(env.FORWARD_TO);
  await recordEvent(db, 'mail.unknown_alias', recipient, { forwarded_to: env.FORWARD_TO });
}

export interface LatestOtp {
  code: string | null;
  subject: string | null;
  age_seconds: number;
  stale: boolean;
}

export async function getLatestOtp(db: D1Database, aliasInput: string): Promise<LatestOtp> {
  const key = aliasInput.trim().toLowerCase();
  if (!key) throw new AppError('NOT_FOUND');
  const row = await db
    .prepare(
      `SELECT o.code AS code,
              o.subject AS subject,
              CAST(strftime('%s','now') - strftime('%s', o.received_at) AS INTEGER) AS age_seconds
         FROM otps o
         JOIN aliases a ON a.alias = o.alias
        WHERE o.alias = ?1 OR a.alias = ?1 || '@' || a.domain
        ORDER BY o.rowid DESC
        LIMIT 1`,
    )
    .bind(key)
    .first<{ code: string | null; subject: string | null; age_seconds: number }>();
  if (!row) throw new AppError('NOT_FOUND');
  const age = Number.isFinite(row.age_seconds) ? row.age_seconds : 0;
  return {
    code: row.code,
    subject: row.subject,
    age_seconds: age,
    stale: age > STALE_SECONDS,
  };
}
