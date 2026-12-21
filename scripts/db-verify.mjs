#!/usr/bin/env node
/**
 * Verifikasi Fase 1 terhadap D1 lokal (sqlite file milik wrangler/miniflare).
 *
 * Yang dilakukan, berurutan:
 *   A. daftar tabel + jumlah (harus 29 tabel aplikasi)
 *   B. PRAGMA table_info untuk setiap tabel
 *   C. PRAGMA index_list untuk setiap tabel
 *   D. seed 002 dijalankan ulang -> jumlah baris harus sama
 *   E. setiap CHECK A6 diuji dengan INSERT yang harus GAGAL
 *   F. ux_accounts_persona + recovery_alias = alias
 *   G. EXPLAIN QUERY PLAN query kandidat PRD §20
 *
 * Exit 0 hanya bila semua assertion lulus. Baris milik wrangler (d1_migrations)
 * dilaporkan terpisah, tidak dihitung sebagai tabel aplikasi.
 */
import { DatabaseSync } from 'node:sqlite';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const D1_DIR = join(ROOT, '.wrangler', 'state', 'v3', 'd1', 'miniflare-D1DatabaseObject');
const EXPECTED_TABLES = 31;

const failures = [];
const line = (text = '') => console.log(text);
const fail = (label, detail) => {
  failures.push(`${label}: ${detail}`);
  return `LULUS? TIDAK -> ${detail}`;
};

function findDatabase() {
  if (!existsSync(D1_DIR)) throw new Error(`tidak ada state D1 lokal di ${D1_DIR}. Jalankan: npm run db:reset:local`);
  const files = readdirSync(D1_DIR).filter((name) => name.endsWith('.sqlite') && name !== 'metadata.sqlite');
  for (const name of files) {
    const db = new DatabaseSync(join(D1_DIR, name));
    const hit = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='providers'").all();
    if (hit.length > 0) return { db, name };
    db.close();
  }
  throw new Error('file sqlite D1 tidak memuat tabel providers. Jalankan: npm run db:reset:local');
}

const { db, name: dbFile } = findDatabase();
line(`database: ${dbFile}`);

// ---------- A. daftar tabel ----------

line('');
line('===== A. DAFTAR TABEL =====');
const allTables = db
  .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
  .all()
  .map((row) => row.name);
const appTables = allTables.filter((name) => name !== 'd1_migrations');
appTables.forEach((table, index) => line(`${String(index + 1).padStart(2, '0')} ${table}`));
line(`tabel_aplikasi=${appTables.length}  (wrangler: ${allTables.length - appTables.length} -> d1_migrations)  total_di_file=${allTables.length}`);
line(`target=${EXPECTED_TABLES} -> ${appTables.length === EXPECTED_TABLES ? 'COCOK' : fail('jumlah tabel', `${appTables.length} != ${EXPECTED_TABLES}`)}`);

// ---------- B/C. PRAGMA per tabel ----------

line('');
line('===== B. PRAGMA TABLE_INFO =====');
for (const table of appTables) {
  line(`-- ${table}`);
  for (const col of db.prepare(`PRAGMA table_info(${table})`).all()) {
    const dflt = col.dflt_value === null ? 'NULL' : String(col.dflt_value);
    line(
      `   ${String(col.cid).padStart(2, ' ')} ${col.name} | ${col.type || '-'} | notnull=${col.notnull} | default=${dflt} | pk=${col.pk}`,
    );
  }
}

line('');
line('===== C. PRAGMA INDEX_LIST =====');
for (const table of appTables) {
  const indexes = db.prepare(`PRAGMA index_list(${table})`).all();
  if (indexes.length === 0) {
    line(`-- ${table}: (tanpa index)`);
    continue;
  }
  line(`-- ${table}`);
  for (const idx of indexes) {
    const cols = db
      .prepare(`PRAGMA index_info(${idx.name})`)
      .all()
      .map((c) => c.name ?? '(rowid)')
      .join(',');
    line(
      `   ${idx.name} | unique=${idx.unique} | origin=${idx.origin} | partial=${idx.partial} | kolom=${cols} | sql=${idx.origin === 'c' ? 'CREATE' : '-'}`,
    );
  }
}

// Pra-Fase 6: index accounts wajib selamat dari rebuild 003.
const accountIndexes = db.prepare('PRAGMA index_list(accounts)').all().map((row) => row.name);
for (const required of ['ux_accounts_persona', 'idx_accounts_pick', 'idx_accounts_due', 'idx_accounts_token', 'idx_accounts_probe', 'idx_accounts_provider', 'idx_accounts_cooldown']) {
  line(`cek index accounts.${required} -> ${accountIndexes.includes(required) ? 'ADA' : fail(`index ${required}`, `hilang; ada: ${accountIndexes.join(',')}`)}`);
}

// Fase 7: kolom probing wajib ada di accounts.
{
  const cols = db.prepare('PRAGMA table_info(accounts)').all();
  const byName = Object.fromEntries(cols.map((c) => [c.name, c]));
  const coolingAt = byName.cooling_at;
  const probeStreak = byName.probe_streak;
  line(
    `cek kolom accounts.cooling_at -> ${coolingAt && coolingAt.type === 'TEXT' && coolingAt.notnull === 0 ? 'ADA (TEXT nullable)' : fail('accounts.cooling_at', JSON.stringify(coolingAt ?? null))}`,
  );
  line(
    `cek kolom accounts.probe_streak -> ${probeStreak && probeStreak.type === 'INTEGER' && probeStreak.notnull === 1 && String(probeStreak.dflt_value) === '0' ? 'ADA (INTEGER NOT NULL DEFAULT 0)' : fail('accounts.probe_streak', JSON.stringify(probeStreak ?? null))}`,
  );
}

// Fase 10: kolom key_version wajib ada di accounts.
{
  const cols = db.prepare('PRAGMA table_info(accounts)').all();
  const byName = Object.fromEntries(cols.map((c) => [c.name, c]));
  const keyVersion = byName.key_version;
  line(
    `cek kolom accounts.key_version -> ${keyVersion && keyVersion.type === 'INTEGER' && keyVersion.notnull === 1 && String(keyVersion.dflt_value) === '1' ? 'ADA (INTEGER NOT NULL DEFAULT 1)' : fail('accounts.key_version', JSON.stringify(keyVersion ?? null))}`,
  );
}

// Fase 11: kolom token bucket wajib ada di client_keys.
{
  const cols = db.prepare('PRAGMA table_info(client_keys)').all();
  const byName = Object.fromEntries(cols.map((c) => [c.name, c]));
  const tokens = byName.tokens;
  const refilledAt = byName.refilled_at;
  line(
    `cek kolom client_keys.tokens -> ${tokens && tokens.type === 'INTEGER' && tokens.notnull === 1 && String(tokens.dflt_value) === '0' ? 'ADA (INTEGER NOT NULL DEFAULT 0)' : fail('client_keys.tokens', JSON.stringify(tokens ?? null))}`,
  );
  line(
    `cek kolom client_keys.refilled_at -> ${refilledAt && refilledAt.type === 'TEXT' ? 'ADA (TEXT)' : fail('client_keys.refilled_at', JSON.stringify(refilledAt ?? null))}`,
  );
}

// Fase 12 closure: tabel login_failures (throttle login dashboard).
{
  const cols = db.prepare('PRAGMA table_info(login_failures)').all();
  const byName = Object.fromEntries(cols.map((c) => [c.name, c]));
  const ip = byName.ip;
  const ts = byName.ts;
  const idx = db
    .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_login_failures_ip_ts'")
    .all();
  line(
    `cek tabel login_failures -> ${ip && ip.type === 'TEXT' && ip.notnull === 1 && ts && ts.type === 'INTEGER' && ts.notnull === 1 ? 'ADA (ip TEXT NOT NULL, ts INTEGER NOT NULL)' : fail('login_failures', JSON.stringify(cols))}`,
  );
  line(`cek index idx_login_failures_ip_ts -> ${idx.length === 1 ? 'ADA' : fail('idx_login_failures_ip_ts', 'tidak ada')}`);
}

// Fase 13: tabel tombstones (purge & arsip).
{
  const cols = db.prepare('PRAGMA table_info(tombstones)').all();
  const byName = Object.fromEntries(cols.map((c) => [c.name, c]));
  const expected = ['id', 'alias', 'provider_slug', 'reason', 'archive_key', 'deleted_at'];
  const names = cols.map((c) => c.name);
  const shapeOk =
    expected.every((name) => names.includes(name)) &&
    byName.alias?.notnull === 1 &&
    byName.reason?.notnull === 1 &&
    byName.deleted_at?.notnull === 1;
  line(`cek tabel tombstones -> ${shapeOk ? 'ADA (id, alias, provider_slug, reason, archive_key, deleted_at)' : fail('tombstones', JSON.stringify(cols))}`);
  const idx = db
    .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='ix_tombstones_alias'")
    .all();
  line(`cek index ix_tombstones_alias -> ${idx.length === 1 ? 'ADA' : fail('ix_tombstones_alias', 'tidak ada')}`);
}

// Fase 14: backups kind + drill_at (migrasi 012).
{
  const cols = db.prepare('PRAGMA table_info(backups)').all();
  const byName = Object.fromEntries(cols.map((c) => [c.name, c]));
  const kind = byName.kind;
  const drill = byName.drill_at;
  const shapeOk =
    kind && kind.type === 'TEXT' && kind.notnull === 1 && String(kind.dflt_value ?? '').includes('full') &&
    drill && drill.type === 'TEXT';
  line(
    `cek tabel backups (F14) -> ${
      shapeOk
        ? `ADA (kind TEXT NOT NULL DEFAULT 'full', drill_at TEXT)`
        : fail('backups', JSON.stringify(cols))
    }`,
  );
}

// Fase 16: alerts error/suppressed_count/attempts/created_at (migrasi 013).
{
  const cols = db.prepare('PRAGMA table_info(alerts)').all();
  const names = cols.map((c) => c.name);
  const expected = ['error', 'suppressed_count', 'attempts', 'created_at'];
  const shapeOk = expected.every((name) => names.includes(name));
  const idx = db
    .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='ix_alerts_created'")
    .all();
  line(
    `cek tabel alerts (F16) -> ${
      shapeOk && idx.length === 1
        ? 'ADA (error, suppressed_count, attempts, created_at + ix_alerts_created)'
        : fail('alerts', JSON.stringify(cols))
    }`,
  );
}

// Fase 17: metrics_rollup punya bucket_start di PK + tokens NOT NULL (migrasi 014).
{
  const cols = db.prepare('PRAGMA table_info(metrics_rollup)').all();
  const names = cols.map((c) => c.name);
  const pk = cols.filter((c) => c.pk > 0).map((c) => c.name);
  const shapeOk =
    ['bucket', 'bucket_start', 'provider_slug', 'requests', 'errors', 'cached', 'p50', 'p95', 'tokens'].every((n) =>
      names.includes(n),
    ) && pk.length === 3 && ['bucket', 'bucket_start', 'provider_slug'].every((n) => pk.includes(n));
  const idx = db
    .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='ix_metrics_rollup_start'")
    .all();
  line(
    `cek tabel metrics_rollup (F17) -> ${
      shapeOk && idx.length === 1
        ? `ADA (PK=${pk.join(',')}, bucket_start, cached, tokens, ix_metrics_rollup_start)`
        : fail('metrics_rollup', JSON.stringify(cols))
    }`,
  );
}

// Fase 19: ledger kredit (id + kolom + indeks account_id) & accounts.credit_balance.
{
  const cols = db.prepare('PRAGMA table_info(credits_ledger)').all();
  const names = cols.map((c) => c.name);
  const pk = cols.filter((c) => c.pk > 0).map((c) => c.name);
  const required = ['id', 'account_id', 'delta', 'reason', 'balance_after', 'created_at'];
  const idx = db
    .prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='credits_ledger'")
    .all()
    .map((r) => r.name);
  const shapeOk = required.every((n) => names.includes(n)) && pk.length === 1 && pk[0] === 'id';
  const idxOk = idx.includes('ix_credits_ledger_account_id');
  line(
    `cek tabel credits_ledger (F19) -> ${
      shapeOk && idxOk
        ? `ADA (PK=${pk.join(',')}, id/account_id/delta/reason/balance_after/created_at + indeks account_id)`
        : fail('credits_ledger', JSON.stringify(cols) + ' idx=' + JSON.stringify(idx))
    }`,
  );
  const accCols = db.prepare('PRAGMA table_info(accounts)').all().map((c) => c.name);
  line(
    `cek accounts.credit_balance (F19) -> ${
      accCols.includes('credit_balance') ? 'ADA' : fail('accounts.credit_balance', JSON.stringify(accCols))
    }`,
  );
  const cardCols = db.prepare('PRAGMA table_info(cards)').all().map((c) => c.name);
  const phoneCols = db.prepare('PRAGMA table_info(phones)').all().map((c) => c.name);
  line(
    `cek assign_count cards/phones (F18) -> ${
      cardCols.includes('assign_count') && phoneCols.includes('assign_count') && !cardCols.includes('uses') && !phoneCols.includes('uses')
        ? 'ADA (uses sudah diganti assign_count)'
        : fail('assign_count', JSON.stringify({ cardCols, phoneCols }))
    }`,
  );
  // Fase 20: rescue_queue (PK id, closed_at, satu item terbuka per akun).
  const rescueCols = db.prepare('PRAGMA table_info(rescue_queue)').all();
  const rescueNames = rescueCols.map((c) => c.name);
  const rescuePk = rescueCols.filter((c) => c.pk > 0).map((c) => c.name);
  const rescueIdx = db
    .prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='rescue_queue'")
    .all()
    .map((r) => r.name);
  const rescueRequired = ['id', 'account_id', 'reason', 'state', 'checklist', 'created_at', 'closed_at', 'closed_by'];
  const rescueShapeOk =
    rescueRequired.every((n) => rescueNames.includes(n)) &&
    rescuePk.length === 1 &&
    rescuePk[0] === 'id';
  const rescueIdxOk =
    rescueIdx.includes('ix_rescue_state') &&
    rescueIdx.includes('ix_rescue_account') &&
    rescueIdx.includes('ux_rescue_open_account');
  line(
    `cek tabel rescue_queue (F20) -> ${
      rescueShapeOk && rescueIdxOk
        ? `ADA (PK=${rescuePk.join(',')}, id/account_id/reason/state/checklist/created_at/closed_at/closed_by + indeks open per akun)`
        : fail('rescue_queue', JSON.stringify(rescueCols) + ' idx=' + JSON.stringify(rescueIdx))
    }`,
  );
  // Fase 21: webhook_queue + kolom DLQ status/replayed_at.
  const wqCols = db.prepare('PRAGMA table_info(webhook_queue)').all();
  const wqNames = wqCols.map((c) => c.name);
  const wqPk = wqCols.filter((c) => c.pk > 0).map((c) => c.name);
  const wqRequired = ['id', 'webhook_id', 'event', 'body_json', 'attempts', 'next_attempt_at', 'last_error', 'created_at', 'signature_ts'];
  const wqIdx = db
    .prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='webhook_queue'")
    .all()
    .map((r) => r.name);
  const wqShapeOk = wqRequired.every((n) => wqNames.includes(n)) && wqPk.length === 1 && wqPk[0] === 'id';
  const wqIdxOk = wqIdx.includes('ix_webhook_queue_next') && wqIdx.includes('ix_webhook_queue_webhook');
  line(
    `cek tabel webhook_queue (F21) -> ${
      wqShapeOk && wqIdxOk
        ? `ADA (PK=${wqPk.join(',')}, id/webhook_id/event/body_json/attempts/next_attempt_at/last_error/created_at/signature_ts + indeks next/webhook)`
        : fail('webhook_queue', JSON.stringify(wqCols) + ' idx=' + JSON.stringify(wqIdx))
    }`,
  );
  const dlqCols = db.prepare('PRAGMA table_info(dlq)').all();
  const dlqByName = Object.fromEntries(dlqCols.map((c) => [c.name, c]));
  const dlqShapeOk =
    dlqByName.status?.type === 'TEXT' &&
    dlqByName.status?.notnull === 1 &&
    String(dlqByName.status?.dflt_value ?? '').includes('dead') &&
    dlqByName.replayed_at?.type === 'TEXT';
  line(
    `cek tabel dlq (F21) -> ${
      dlqShapeOk
        ? "ADA (status TEXT NOT NULL DEFAULT 'dead', replayed_at TEXT)"
        : fail('dlq', JSON.stringify(dlqCols))
    }`,
  );
}

// ---------- D. seed idempoten ----------

line('');
line('===== D. SEED 002 DIJALANKAN ULANG =====');
const seedSql = readFileSync(join(ROOT, 'migrations', '002_seed.sql'), 'utf8');
const seedTables = ['providers', 'settings', 'migrations'];
const countOf = (table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
const before = Object.fromEntries(seedTables.map((t) => [t, countOf(t)]));
db.exec(seedSql);
const after = Object.fromEntries(seedTables.map((t) => [t, countOf(t)]));
for (const table of seedTables) {
  const same = before[table] === after[table];
  line(`${table.padEnd(10)} sebelum=${before[table]} sesudah=${after[table]} -> ${same ? 'SAMA' : fail(`seed ${table}`, `berubah ${before[table]} -> ${after[table]}`)}`);
}

// ---------- E. CHECK constraints (harus GAGAL) ----------

line('');
line('===== E. CHECK CONSTRAINT (setiap INSERT harus GAGAL) =====');

function mustFail(label, sql, params = []) {
  try {
    db.prepare(sql).run(...params);
    line(`[GAGAL-TES] ${label} -> INSERT BERHASIL (seharusnya ditolak)`);
    fail(label, 'INSERT berhasil, constraint tidak menolak');
  } catch (error) {
    line(`[OK] ${label} -> ditolak: ${error.message}`);
  }
}

function mustSucceed(label, sql, params = []) {
  try {
    const result = db.prepare(sql).run(...params);
    line(`[OK] ${label} -> diterima (changes=${result.changes})`);
    return result.lastInsertRowid;
  } catch (error) {
    line(`[GAGAL-TES] ${label} -> ditolak: ${error.message}`);
    fail(label, error.message);
    return null;
  }
}

// prasyarat untuk tes akun (tanpa FK, tapi tetap realistis)
db.exec("INSERT OR IGNORE INTO domains (domain) VALUES ('probe.f01')");
db.exec("INSERT OR IGNORE INTO personas (label, full_name) VALUES ('f01-probe', 'Probe Persona')");
const personaId = db.prepare("SELECT id FROM personas WHERE label='f01-probe'").get().id;
db.exec("INSERT OR IGNORE INTO aliases (alias, domain, provider_slug) VALUES ('zz1@probe.f01','probe.f01','kiro')");
db.exec("INSERT OR IGNORE INTO aliases (alias, domain, provider_slug) VALUES ('zz2@probe.f01','probe.f01','kiro')");

mustFail(
  "accounts.state = 'bogus'",
  "INSERT INTO accounts (alias, provider_slug, email, state) VALUES ('zz-bad-state','kiro','a@b','bogus')",
);
mustFail(
  "accounts.health = 'bogus'",
  "INSERT INTO accounts (alias, provider_slug, email, health) VALUES ('zz-bad-health','kiro','a@b','bogus')",
);
mustFail(
  'accounts.warmup_day = 32 (M8: 1..31; migrasi 003 membuka >7 untuk transisi warm->active)',
  "INSERT INTO accounts (alias, provider_slug, email, warmup_day) VALUES ('zz-bad-warmup','kiro','a@b',32)",
);
mustFail(
  "providers.trial_kind = 'forever'",
  "INSERT INTO providers (slug, name, trial_kind) VALUES ('zz-bad-trial','ZZ','forever')",
);
mustFail(
  "providers.status = 'maybe'",
  "INSERT INTO providers (slug, name, status) VALUES ('zz-bad-status','ZZ','maybe')",
);
mustFail(
  'providers.score = 101',
  "INSERT INTO providers (slug, name, score) VALUES ('zz-bad-score','ZZ',101)",
);
mustFail(
  'providers.score = -1',
  "INSERT INTO providers (slug, name, score) VALUES ('zz-bad-score2','ZZ',-1)",
);
mustFail(
  "domains.role = 'backup'",
  "INSERT INTO domains (domain, role) VALUES ('zz-bad-role','backup')",
);
mustFail(
  'aliases.recovery_alias = alias',
  "INSERT INTO aliases (alias, domain, recovery_alias) VALUES ('zz-loop@probe.f01','probe.f01','zz-loop@probe.f01')",
);
mustSucceed(
  'requests.attempt = 4 (pool 10 akun)',
  "INSERT INTO requests (attempt) VALUES (4)",
);
mustSucceed(
  'requests.attempt = 10 (pool 10 akun)',
  "INSERT INTO requests (attempt) VALUES (10)",
);
mustFail(
  'requests.attempt = 11',
  "INSERT INTO requests (attempt) VALUES (11)",
);
mustFail(
  'requests.attempt = 0',
  "INSERT INTO requests (attempt) VALUES (0)",
);

// ---------- F. unique parsial + recovery ----------

line('');
line('===== F. UNIQUE PARSIAL / RECOVERY =====');

const acc1 = mustSucceed(
  'akun #1 kiro + persona f01',
  "INSERT INTO accounts (alias, provider_slug, persona_id, email) VALUES ('zz1@probe.f01','kiro',?,'zz1@probe.f01')",
  [personaId],
);
mustFail(
  'akun #2 kiro + persona f01 (ux_accounts_persona)',
  "INSERT INTO accounts (alias, provider_slug, persona_id, email) VALUES ('zz2@probe.f01','kiro',?,'zz2@probe.f01')",
  [personaId],
);
mustSucceed(
  'akun #3 kiro + persona NULL (partial index tidak menghalangi)',
  "INSERT INTO accounts (alias, provider_slug, persona_id, email) VALUES ('zz3@probe.f01','kiro',NULL,'zz3@probe.f01')",
);
mustSucceed(
  'akun #4 kiro + persona NULL lagi (tetap boleh)',
  "INSERT INTO accounts (alias, provider_slug, persona_id, email) VALUES ('zz4@probe.f01','kiro',NULL,'zz4@probe.f01')",
);
mustSucceed(
  'akun #5 codebuddy + persona f01 (provider beda, persona sama = boleh)',
  "INSERT INTO accounts (alias, provider_slug, persona_id, email) VALUES ('zz5@probe.f01','codebuddy',?,'zz5@probe.f01')",
  [personaId],
);
line(`akun_pertama_id=${acc1 ?? '-'}`);

// bersihkan baris uji supaya DB kembali ke kondisi seed
db.exec("DELETE FROM accounts WHERE alias LIKE 'zz%@probe.f01'");
db.exec("DELETE FROM aliases WHERE alias LIKE 'zz%@probe.f01'");
db.exec("DELETE FROM personas WHERE label='f01-probe'");
db.exec("DELETE FROM domains WHERE domain='probe.f01'");
line('baris uji dibersihkan');

// ---------- G. EXPLAIN QUERY PLAN §20 ----------

line('');
line('===== G. EXPLAIN QUERY PLAN — query kandidat PRD §20 =====');
const candidateSql = `SELECT a.*, p.score FROM accounts a JOIN providers p ON p.slug=a.provider_slug
WHERE a.provider_slug='kiro' AND a.state IN ('warm','active') AND a.health='ok'
  AND a.used_today < a.daily_quota
  AND (a.cooldown_until IS NULL OR a.cooldown_until < datetime('now'))
  AND a.inflight < a.max_concurrency
  AND COALESCE(a.access_token,a.refresh_token) IS NOT NULL
ORDER BY p.score DESC, a.used_today ASC, COALESCE(a.last_used,'') ASC LIMIT 5`;
const plan = db.prepare(`EXPLAIN QUERY PLAN ${candidateSql}`).all();
for (const row of plan) line(`${row.id} | ${row.parent} | ${row.notused} | ${row.detail}`);

const scanAccounts = plan.filter((row) => /SCAN (a|accounts)\b/.test(row.detail) || /^SCAN a$/.test(row.detail));
line(`plan_baris=${plan.length} scan_accounts=${scanAccounts.length} -> ${scanAccounts.length === 0 ? 'TIDAK ADA SCAN accounts' : fail('EXPLAIN', scanAccounts.map((r) => r.detail).join('; '))}`);
const searched = plan.filter((row) => /SEARCH (a|accounts)\b/.test(row.detail));
line(`search_accounts=${searched.length} -> ${searched.length > 0 ? searched.map((r) => r.detail).join(' | ') : fail('EXPLAIN', 'accounts tidak dicari via index')}`);

// ---------- ringkasan ----------

line('');
line('===== RINGKASAN =====');
if (failures.length === 0) {
  line('SEMUA ASSERTION LULUS');
  db.close();
  process.exit(0);
}
line(`${failures.length} GAGAL:`);
for (const message of failures) line(`- ${message}`);
db.close();
process.exit(1);