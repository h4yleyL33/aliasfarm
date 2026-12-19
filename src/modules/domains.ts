/**
 * M3 (bagian data) — domains.
 *
 * Domain adalah kunci rantai pemulihan alias (PRD M3): satu domain `primary`
 * plus satu `standby` supaya alias bisa dibuat ulang di domain lain ketika
 * domain utama bermasalah. Fase 3 mengisi tabel ini; rantai pemulihan penuh
 * baru diuji di Fase 4.
 *
 * `mx_ok` hanya boleh menjadi 1 lewat `POST /api/domains/:domain/check`, yang
 * memanggil DNS sungguhan (`lib/dns.ts`). Modul ini tidak pernah mengarang
 * hasil pemeriksaan.
 */
import type { Env } from '../env.js';
import { AppError } from '../lib/errors.js';
import { recordEvent } from '../lib/events.js';
import { logError } from '../lib/log.js';
import { parseMailDomains } from '../lib/mail.js';
import { lookupMx, mxUsable, type MxLookup } from '../lib/dns.js';

export const DOMAIN_ROLES = ['primary', 'standby'] as const;

export interface DomainRow {
  domain: string;
  role: string;
  mx_ok: number;
  health: string;
  last_ok: string | null;
  added_at: string;
  retired_at: string | null;
}

export interface PublicDomain {
  domain: string;
  role: string;
  mx_ok: boolean;
  health: string;
  last_ok: string | null;
  added_at: string;
  retired_at: string | null;
  /** Dari `MAIL_DOMAINS`; `false` berarti Worker tidak akan menerima emailnya. */
  served: boolean;
}

const COLUMNS = 'domain, role, mx_ok, health, last_ok, added_at, retired_at';

export function toPublicDomain(row: DomainRow, served: boolean): PublicDomain {
  return {
    domain: row.domain,
    role: row.role,
    mx_ok: row.mx_ok === 1,
    health: row.health,
    last_ok: row.last_ok,
    added_at: row.added_at,
    retired_at: row.retired_at,
    served,
  };
}

export async function listDomains(db: D1Database): Promise<DomainRow[]> {
  const { results } = await db
    .prepare(`SELECT ${COLUMNS} FROM domains ORDER BY role ASC, domain ASC`)
    .all<DomainRow>();
  return results ?? [];
}

export async function getDomain(db: D1Database, domain: string): Promise<DomainRow | null> {
  const row = await db
    .prepare(`SELECT ${COLUMNS} FROM domains WHERE domain = ?`)
    .bind(domain)
    .first<DomainRow>();
  return row ?? null;
}

/**
 * Satu domain hanya boleh satu `primary` dan satu `standby` sekaligus
 * (PRD M3). Domain lama harus di-`PATCH retired_at` dulu.
 */
async function assertRoleFree(db: D1Database, role: string, exceptDomain: string): Promise<void> {
  const row = await db
    .prepare('SELECT domain FROM domains WHERE role = ? AND retired_at IS NULL AND domain <> ?')
    .bind(role, exceptDomain)
    .first<{ domain: string }>();
  if (row) {
    throw new AppError('CONFLICT', { field: 'role', reason: 'role_sudah_dipakai', domain: row.domain });
  }
}

export async function createDomain(
  db: D1Database,
  input: { domain: string; role: string },
): Promise<DomainRow> {
  // Fase 15: domain duplikat -> 409 field=domain (dicek sebelum konflik role).
  const existing = await getDomain(db, input.domain);
  if (existing) throw new AppError('CONFLICT', { field: 'domain' });
  await assertRoleFree(db, input.role, '');
  try {
    await db
      .prepare('INSERT INTO domains (domain, role) VALUES (?, ?)')
      .bind(input.domain, input.role)
      .run();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('UNIQUE constraint failed: domains.domain')) {
      throw new AppError('CONFLICT', { field: 'domain' });
    }
    throw error;
  }
  const row = await getDomain(db, input.domain);
  if (!row) throw new AppError('INTERNAL', 'domain');
  return row;
}

export async function updateDomain(
  db: D1Database,
  domain: string,
  patch: { role?: string; retired_at?: string | null },
): Promise<DomainRow | null> {
  if (patch.role !== undefined) await assertRoleFree(db, patch.role, domain);
  const assignments: string[] = [];
  const values: (string | null)[] = [];
  if (patch.role !== undefined) {
    assignments.push('role = ?');
    values.push(patch.role);
  }
  if (patch.retired_at !== undefined) {
    assignments.push('retired_at = ?');
    values.push(patch.retired_at);
  }
  if (assignments.length > 0) {
    await db
      .prepare(`UPDATE domains SET ${assignments.join(', ')} WHERE domain = ?`)
      .bind(...values, domain)
      .run();
  }
  return getDomain(db, domain);
}

/** Hasil pemeriksaan tersimpan. */
export interface DomainCheckResult {
  domain: string;
  mx_ok: boolean;
  health: string;
  last_ok: string | null;
  dns_status: number;
  records: string[];
  source: string;
  served: boolean;
}

/** Hasil pemeriksaan tanpa menyimpan apa pun. */
export interface DomainPreview {
  domain: string;
  mx_ok: boolean;
  health: string;
  dns_status: number;
  records: string[];
  source: string;
  served: boolean;
}

/** Lookup MX tanpa menyentuh D1 — dipakai sebelum domain didaftarkan. */
export async function previewDomain(domain: string, served: boolean): Promise<DomainPreview> {
  const lookup = await lookupMx(domain);
  const ok = mxUsable(lookup);
  return {
    domain,
    mx_ok: ok,
    health: ok ? 'ok' : 'down',
    dns_status: lookup.dns_status,
    records: lookup.records,
    source: lookup.source,
    served,
  };
}

/**
 * Jalankan lookup MX lalu simpan hasilnya (Fase 15).
 * - NOERROR + minimal satu record -> mx_ok=1, health=ok, last_ok=sekarang
 * - tidak ada MX / lookup gagal    -> mx_ok=0, health=down, last_ok dibiarkan
 * Transisi status menulis event `domain.mx_ok` / `domain.mx_fail`.
 */
export async function checkDomain(
  db: D1Database,
  domain: string,
  served: boolean,
): Promise<DomainCheckResult> {
  const existing = await getDomain(db, domain);
  if (!existing) throw new AppError('NOT_FOUND', { field: 'domain' });

  let lookup: MxLookup | null = null;
  try {
    lookup = await lookupMx(domain);
  } catch (error) {
    // "failure" (jaringan/DoH mati) juga berarti domain tidak terverifikasi.
    if (!(error instanceof AppError && error.code === 'ALL_FAILED')) throw error;
  }
  const ok = lookup ? mxUsable(lookup) : false;
  const dnsStatus = lookup?.dns_status ?? 2;
  const records = lookup?.records ?? [];
  const source = lookup?.source ?? 'none';
  const wasOk = existing.mx_ok === 1 && existing.health === 'ok';
  const wasDown = existing.mx_ok === 0 && existing.health === 'down';

  await db
    .prepare(
      `UPDATE domains
          SET mx_ok = ?,
              health = ?,
              last_ok = CASE WHEN ? = 1 THEN datetime('now') ELSE last_ok END
        WHERE domain = ?`,
    )
    .bind(ok ? 1 : 0, ok ? 'ok' : 'down', ok ? 1 : 0, domain)
    .run();

  const row = (await getDomain(db, domain)) ?? existing;
  if (ok && !wasOk) {
    await recordEvent(db, 'domain.mx_ok', domain, {
      domain,
      records,
      source,
      dns_status: dnsStatus,
      last_ok: row.last_ok,
    });
  } else if (!ok && !wasDown) {
    await recordEvent(db, 'domain.mx_fail', domain, {
      domain,
      dns_status: dnsStatus,
      records,
      source,
    });
  }
  return {
    domain: row.domain,
    mx_ok: row.mx_ok === 1,
    health: row.health,
    last_ok: row.last_ok,
    dns_status: dnsStatus,
    records,
    source,
    served,
  };
}

export interface DomainHealthCronResult {
  checked: number;
  ok: number;
  down: number;
  failed: number;
}

/**
 * Fase 15: cron tiap 6 jam memeriksa seluruh domain aktif lewat DoH.
 * Domain retired tidak ikut diperiksa karena tidak dipakai alias baru.
 */
export async function runDomainHealthCron(env: Env): Promise<DomainHealthCronResult> {
  const served = parseMailDomains(env.MAIL_DOMAINS);
  const rows = await listDomains(env.DB);
  const result: DomainHealthCronResult = { checked: 0, ok: 0, down: 0, failed: 0 };
  for (const row of rows) {
    if (row.retired_at !== null) continue;
    result.checked += 1;
    try {
      const check = await checkDomain(env.DB, row.domain, served.includes(row.domain));
      if (check.mx_ok) result.ok += 1;
      else result.down += 1;
    } catch (error) {
      result.failed += 1;
      logError('domain_health_check_error', env, {
        domain: row.domain,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return result;
}

/** Dipakai modul alias: domain harus terdaftar, hidup, dan punya MX. */
export async function assertDomainUsable(db: D1Database, domain: string): Promise<void> {
  const row = await getDomain(db, domain);
  if (!row || row.retired_at !== null) throw new AppError('VALIDATION', { field: 'domain' });
  if (row.mx_ok !== 1) throw new AppError('VALIDATION', { field: 'domain', reason: 'mx_belum_ok' });
}

/** Berapa alias yang masih aktif di domain ini (penghalang hapus). */
export async function domainUsage(db: D1Database, domain: string): Promise<number> {
  const row = await db
    .prepare('SELECT COUNT(*) AS n FROM aliases WHERE domain = ?')
    .bind(domain)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

export async function deleteDomain(db: D1Database, domain: string): Promise<void> {
  const used = await domainUsage(db, domain);
  if (used > 0) {
    throw new AppError('CONFLICT', { field: 'domain', reason: 'domain_masih_punya_alias', aliases: used });
  }
  await db.prepare('DELETE FROM domains WHERE domain = ?').bind(domain).run();
}

/** Ringkasan untuk dashboard Fase 4: primary/standby aktif, mx, degradasi. */
export async function domainSummary(db: D1Database): Promise<{
  primary: string | null;
  standby: string | null;
  primary_mx_ok: boolean;
  standby_mx_ok: boolean;
  degraded: boolean;
}> {
  const rows = await listDomains(db);
  const active = rows.filter((row) => row.retired_at === null);
  const primary = active.find((row) => row.role === 'primary') ?? null;
  const standby = active.find((row) => row.role === 'standby') ?? null;
  const primaryOk = primary?.mx_ok === 1;
  const standbyOk = standby?.mx_ok === 1;
  return {
    primary: primary?.domain ?? null,
    standby: standby?.domain ?? null,
    primary_mx_ok: primaryOk,
    standby_mx_ok: standbyOk,
    // Mode domain tunggal = rantai pemulihan tidak bisa pindah domain.
    degraded: !(primaryOk && standbyOk),
  };
}
