import fs from 'node:fs';
import { cfg, sleep } from './config.js';
import {
  appendRunLog,
  endRun,
  getAccount,
  listAccounts,
  startRun,
  updateAccount,
} from './db.js';
import { getProvider } from './providers.js';
import { probeAccount, reloginAccount } from './signup.js';
import { purgeAlias } from './mailfarm.js';

const ACTIVE_STATUSES = new Set(['active', 'trial', 'needs_reauth']);

async function mapLimit(items, limit, fn) {
  const queue = [...items];
  const workers = Array.from({ length: Math.min(limit, queue.length || 1) }, async () => {
    while (queue.length) {
      const item = queue.shift();
      await fn(item);
    }
  });
  await Promise.all(workers);
}

/** Hapus akun: sesi, token, alias, lalu tandai purged. */
export async function purgeAccount(accountId, { reason = 'manual' } = {}) {
  const account = getAccount(accountId);
  if (!account) return null;
  const runId = startRun({ provider: account.provider, accountId, kind: 'purge' });

  if (account.session_path && fs.existsSync(account.session_path)) {
    fs.rmSync(account.session_path, { force: true });
  }
  const aliasResult = await purgeAlias(account.alias);

  const updated = updateAccount(accountId, {
    status: 'purged',
    password: null,
    accessToken: null,
    refreshToken: null,
    session_path: null,
    note: `${account.note ?? ''} | purged:${reason}`.trim(),
    last_error: null,
  });
  appendRunLog(runId, `purge (${reason}) alias=${account.alias} -> ${JSON.stringify(aliasResult)}`);
  endRun(runId, 'success');
  return updated;
}

/** Cek satu akun: kebijakan trial -> probe -> relogin kalau perlu. */
export async function keepOne(accountId, { onLog = null, autoRelogin = true } = {}) {
  let account = getAccount(accountId);
  if (!account) return { skipped: 'not_found' };
  const provider = getProvider(account.provider);
  const log = (msg) => onLog?.(`[${provider.id}/${account.email}] ${msg}`);
  const now = Date.now();

  // 1) kebijakan trial: habis -> buang
  if (provider.mode === 'trial' && provider.purge?.onExpiry && account.trial_ends_at && account.trial_ends_at <= now) {
    log('trial sudah lewat -> purge');
    await purgeAccount(account.id, { reason: 'trial_expired' });
    return { purged: true, reason: 'trial_expired' };
  }

  // 2) probe sesi
  const probe = await probeAccount(account, { provider });
  let patch = { last_probe_at: now };

  if (probe.quota !== null && probe.quota !== undefined) {
    patch.credits = probe.quota;
    patch.credits_at = now;
    patch.quota_json = JSON.stringify({ source: provider.probe?.url, credits: probe.quota });
  }

  if (probe.ok === true) {
    patch.status = provider.mode === 'trial' ? 'trial' : 'active';
    patch.last_error = null;
    patch.fail_count = 0;
    updateAccount(account.id, patch);
    log(`probe ok (${probe.status})${probe.quota !== null ? ` credit=${probe.quota}` : ''}`);

    if (provider.purge?.onQuotaZero && probe.quota === 0) {
      log('kuota habis -> purge');
      await purgeAccount(account.id, { reason: 'quota_zero' });
      return { purged: true, reason: 'quota_zero' };
    }
    return { ok: true, probe };
  }

  // 3) sesi mati -> relogin
  log(`probe gagal (${probe.status ?? probe.reason}) -> coba relogin`);
  if (autoRelogin && provider.reloginFlow?.length) {
    try {
      await reloginAccount(account.id, { onLog });
      account = getAccount(account.id);
      const again = await probeAccount(account, { provider });
      if (again.ok) {
        log('relogin pulih');
        return { ok: true, relogin: true, probe: again };
      }
      updateAccount(account.id, {
        status: 'needs_reauth',
        last_error: `relogin tapi probe masih gagal (${again.status ?? again.reason})`,
        fail_count: (account.fail_count ?? 0) + 1,
      });
      return { ok: false, relogin: true, probe: again };
    } catch (error) {
      log(`relogin error: ${error?.message ?? error}`);
      return { ok: false, error: String(error?.message ?? error) };
    }
  }

  updateAccount(account.id, {
    status: 'needs_reauth',
    last_error: `probe gagal: ${probe.status ?? probe.reason}`,
    fail_count: (account.fail_count ?? 0) + 1,
  });
  return { ok: false, probe };
}

/** Jalankan keeper untuk semua akun aktif/trial. */
export async function keepAll({ onLog = null, concurrency = cfg.keepConcurrency, autoRelogin = true } = {}) {
  const accounts = listAccounts({ limit: 10_000 }).filter((a) => ACTIVE_STATUSES.has(a.status));
  const results = [];
  await mapLimit(accounts, concurrency, async (account) => {
    try {
      const result = await keepOne(account.id, { onLog, autoRelogin });
      results.push({ id: account.id, email: account.email, provider: account.provider, ...result });
    } catch (error) {
      results.push({ id: account.id, email: account.email, provider: account.provider, error: String(error?.message ?? error) });
    }
  });
  return results;
}

/** Daemon keeper: interval tetap, tidak pernah berhenti sendiri. */
export async function keepLoop({ onLog = null, intervalMs = cfg.keepInterval } = {}) {
  let cycle = 0;
  for (;;) {
    cycle += 1;
    onLog?.(`=== keeper cycle #${cycle} ${new Date().toISOString()} ===`);
    try {
      const results = await keepAll({ onLog });
      const ok = results.filter((r) => r.ok).length;
      const purged = results.filter((r) => r.purged).length;
      const bad = results.filter((r) => r.ok === false || r.error).length;
      onLog?.(`cycle #${cycle}: ok=${ok} purged=${purged} bermasalah=${bad}`);
    } catch (error) {
      onLog?.(`cycle #${cycle} error: ${error?.message ?? error}`);
    }
    await sleep(intervalMs);
  }
}

/** Buang semua akun yang trial-nya habis / kuotanya nol (tanpa probe). */
export async function purgeExpired() {
  const purged = [];
  for (const account of listAccounts({ limit: 10_000 })) {
    const provider = getProvider(account.provider);
    if (provider.mode !== 'trial') continue;
    if (provider.purge?.onExpiry && account.trial_ends_at && account.trial_ends_at <= Date.now()) {
      await purgeAccount(account.id, { reason: 'trial_expired' });
      purged.push(account.email);
    } else if (provider.purge?.onQuotaZero && account.credits === 0) {
      await purgeAccount(account.id, { reason: 'quota_zero' });
      purged.push(account.email);
    }
  }
  return purged;
}
