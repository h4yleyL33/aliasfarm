/**
 * M3 — pembuatan alias + rantai pemulihan (A4/A6).
 *
 * Alias: `{provider}-{8 char base32 a-z2-7 tanpa a/e/i/o/0/1}@domain`.
 * Pemilihan domain: primary sehat (mx_ok=1, health=ok, retired_at NULL) dengan
 * alias aktif paling sedikit, lalu standby dengan syarat sama.
 * Pemulihan: domain sehat lain -> recovery_depth=2, degraded=0;
 * bila tidak ada -> domain sama, local-part lain, recovery_depth=1, degraded=1.
 */
import { AppError } from '../lib/errors.js';
import { recordEvent } from '../lib/events.js';
import { getSettingInt } from '../lib/settings.js';
import { optionalInt, optionalString } from '../lib/validate.js';
import { getProvider } from './providers.js';
import { assertPersonaExists } from './personas.js';

const ALPHABET = 'bcdfghjklmnpqrstuvwxyz234567'; // 28 karakter

interface HealthyDomain {
  domain: string;
  role: string;
  active_aliases: number;
}

export interface CreatedAlias {
  alias: string;
  email: string;
  recovery_alias: string;
  recovery_depth: number;
  degraded: boolean;
  expires_at: string | null;
}

function randomChars(length: number): string {
  let out = '';
  const limit = 256 - (256 % ALPHABET.length); // 252
  const buf = new Uint8Array(length * 2);
  while (out.length < length) {
    crypto.getRandomValues(buf);
    for (let i = 0; i < buf.length && out.length < length; i += 1) {
      const b = buf[i];
      if (b < limit) out += ALPHABET[b % ALPHABET.length];
    }
  }
  return out;
}

async function addressTaken(db: D1Database, address: string): Promise<boolean> {
  const row = await db
    .prepare('SELECT 1 AS x FROM aliases WHERE alias = ? OR recovery_alias = ? LIMIT 1')
    .bind(address, address)
    .first<{ x: number }>();
  return Boolean(row);
}

async function freshLocalPart(
  db: D1Database,
  provider: string,
  domain: string,
  avoidLocal?: string,
): Promise<string> {
  const slug = provider.toLowerCase();
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const local = `${slug}-${randomChars(8)}`;
    if (avoidLocal && local === avoidLocal) continue;
    if (!(await addressTaken(db, `${local}@${domain}`))) return local;
  }
  throw new AppError('INTERNAL');
}

async function healthyDomains(db: D1Database): Promise<HealthyDomain[]> {
  const { results } = await db
    .prepare(
      `SELECT d.domain, d.role,
              (SELECT COUNT(*) FROM aliases a
                WHERE a.domain = d.domain AND a.status = 'active') AS active_aliases
         FROM domains d
        WHERE d.role IN ('primary', 'standby')
          AND d.health = 'ok'
          AND d.mx_ok = 1
          AND d.retired_at IS NULL`,
    )
    .all<HealthyDomain>();
  const rows = results ?? [];
  const rank = (role: string): number => (role === 'primary' ? 0 : 1);
  return rows.sort(
    (a, b) =>
      rank(a.role) - rank(b.role) ||
      a.active_aliases - b.active_aliases ||
      a.domain.localeCompare(b.domain),
  );
}

function pickRecoveryDomain(domains: HealthyDomain[], excludeDomain: string): HealthyDomain | null {
  const others = domains.filter((d) => d.domain !== excludeDomain);
  return others[0] ?? null;
}

function expiresAtFor(windowDays: number | null): string | null {
  if (windowDays === null) return null;
  const ms = Date.now() + windowDays * 86_400_000;
  return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

export async function createAlias(
  db: D1Database,
  body: Record<string, unknown>,
): Promise<CreatedAlias> {
  // (1) provider wajib ada -> 404 NOT_FOUND
  const rawProvider = body.provider;
  if (typeof rawProvider !== 'string' || rawProvider.trim() === '') throw new AppError('NOT_FOUND');
  const slug = rawProvider.trim().toLowerCase();
  const provider = await getProvider(db, slug);
  if (!provider) throw new AppError('NOT_FOUND');

  // (2) provider.status = skip -> 409 PROVIDER_SKIP
  if (provider.status === 'skip') {
    throw new AppError('PROVIDER_SKIP', { field: 'provider', provider: provider.slug });
  }

  // (3) provider.score < settings.min_score -> 409 PROVIDER_LOW_SCORE
  const minScore = await getSettingInt(db, 'min_score', 60);
  if (provider.score < minScore) {
    throw new AppError('PROVIDER_LOW_SCORE', {
      field: 'provider',
      provider: provider.slug,
      score: provider.score,
      min_score: minScore,
    });
  }

  const note = optionalString(body, 'note', { max: 500 }) ?? null;

  // (4) persona sudah dipakai di provider yang sama -> 409 PERSONA_REUSED
  const personaId = optionalInt(body, 'persona_id', { min: 1 }) ?? null;
  if (personaId !== null) {
    await assertPersonaExists(db, personaId);
    const usedAlias = await db
      .prepare(
        `SELECT alias FROM aliases
          WHERE provider_slug = ? AND persona_id = ? AND status = 'active' LIMIT 1`,
      )
      .bind(provider.slug, personaId)
      .first<{ alias: string }>();
    const usedAccount = usedAlias
      ? null
      : await db
          .prepare('SELECT id FROM accounts WHERE provider_slug = ? AND persona_id = ? LIMIT 1')
          .bind(provider.slug, personaId)
          .first<{ id: number }>();
    if (usedAlias || usedAccount) {
      throw new AppError('PERSONA_REUSED', {
        field: 'persona_id',
        provider: provider.slug,
        persona_id: personaId,
      });
    }
  }

  // (5) domain sehat -> 503 NO_DOMAIN
  const domains = await healthyDomains(db);
  const chosen = domains[0] ?? null;
  if (!chosen) throw new AppError('NO_DOMAIN');

  const local = await freshLocalPart(db, provider.slug, chosen.domain);
  const alias = `${local}@${chosen.domain}`;

  const recoveryDomain = pickRecoveryDomain(domains, chosen.domain);
  let recoveryAlias: string;
  let recoveryDepth: number;
  let degraded: boolean;
  if (recoveryDomain) {
    const recLocal = await freshLocalPart(db, provider.slug, recoveryDomain.domain);
    recoveryAlias = `${recLocal}@${recoveryDomain.domain}`;
    recoveryDepth = 2;
    degraded = false;
  } else {
    const recLocal = await freshLocalPart(db, provider.slug, chosen.domain, local);
    recoveryAlias = `${recLocal}@${chosen.domain}`;
    recoveryDepth = 1;
    degraded = true;
  }

  const expiresAt = expiresAtFor(provider.window_days);
  await db
    .prepare(
      `INSERT INTO aliases
         (alias, domain, provider_slug, persona_id, recovery_alias, recovery_depth,
          status, expires_at, note, degraded)
       VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
    )
    .bind(
      alias,
      chosen.domain,
      provider.slug,
      personaId,
      recoveryAlias,
      recoveryDepth,
      expiresAt,
      note,
      degraded ? 1 : 0,
    )
    .run();

  if (degraded) {
    await recordEvent(db, 'alias.degraded', alias, {
      domain: chosen.domain,
      provider: provider.slug,
      persona_id: personaId,
      recovery_alias: recoveryAlias,
      recovery_depth: 1,
    });
  }

  return {
    alias,
    email: alias,
    recovery_alias: recoveryAlias,
    recovery_depth: recoveryDepth,
    degraded,
    expires_at: expiresAt,
  };
}

export interface BackfillResult {
  candidates: number;
  fixed: number;
}

interface DegradedRow {
  alias: string;
  domain: string;
  provider_slug: string | null;
  recovery_alias: string | null;
}

/**
 * Idempoten: hanya menyentuh baris `degraded = 1`. Butuh >= 2 domain sehat.
 */
export async function backfillRecovery(db: D1Database): Promise<BackfillResult> {
  const domains = await healthyDomains(db);
  if (domains.length < 2) {
    throw new AppError('NEED_SECOND_DOMAIN', {
      healthy_domains: domains.map((d) => d.domain),
      required: 2,
    });
  }

  const { results } = await db
    .prepare(
      `SELECT alias, domain, provider_slug, recovery_alias
         FROM aliases WHERE degraded = 1 ORDER BY alias ASC`,
    )
    .all<DegradedRow>();
  const rows = results ?? [];
  let fixed = 0;

  for (const row of rows) {
    const target = pickRecoveryDomain(domains, row.domain);
    if (!target) continue;
    const provider = row.provider_slug ?? row.alias.split('-')[0] ?? 'alias';
    const local = await freshLocalPart(db, provider, target.domain);
    const newRecovery = `${local}@${target.domain}`;
    await db
      .prepare(
        `UPDATE aliases
            SET recovery_alias = ?, recovery_depth = 2, degraded = 0
          WHERE alias = ? AND degraded = 1`,
      )
      .bind(newRecovery, row.alias)
      .run();
    await recordEvent(db, 'alias.backfilled', row.alias, {
      from: row.recovery_alias,
      to: newRecovery,
      domain: target.domain,
      provider: row.provider_slug,
    });
    fixed += 1;
  }

  return { candidates: rows.length, fixed };
}
