import { cfg, rand, sleep } from './config.js';
import {
  appendRunLog,
  createAccount,
  endRun,
  getAccount,
  startRun,
  updateAccount,
} from './db.js';
import { getProvider, providerHeadless, providerPolicy } from './providers.js';
import { makePassword } from './secret.js';
import { newAlias, purgeAlias, waitForEmail } from './mailfarm.js';
import { launch, newContext, tokensFromState } from './browser.js';
import { runFlow } from './flow.js';
import { cookieHeader } from './browser.js';

function makeLogger(runId, sink) {
  return (message) => {
    const line = String(message ?? '');
    appendRunLog(runId, line);
    sink?.(line);
    if (process.env.FARM_VERBOSE === '1') console.log(`  ${line}`);
  };
}

async function withBrowser({ provider, account, headless, proxyUrl, runId }, fn) {
  const browser = await launch({ headless: providerHeadless(provider, headless), proxyUrl: proxyUrl ?? account.proxy ?? cfg.proxyUrl });
  try {
    const context = await newContext(browser, { storageState: account.session_path });
    const page = await context.newPage();
    const waitEmail = (opts = {}) =>
      waitForEmail(account.alias, {
        since: opts.since ?? Date.now() - 10_000,
        timeoutMs: opts.timeoutMs ?? 180_000,
        preferLink: opts.preferLink ?? false,
      });
    return await fn({ browser, context, page, waitEmail });
  } finally {
    await browser.close().catch(() => {});
  }
}

/** Buat satu akun baru untuk provider tertentu. */
export async function signupOne({
  providerId,
  prefix = null,
  headless,
  watch = false,
  note = null,
  proxyUrl = null,
  ttlDays = null,
  onLog = null,
}) {
  const provider = getProvider(providerId);
  const alias = await newAlias({ prefix: prefix ?? provider.id, tag: provider.id });
  const password = makePassword(20);
  const account = createAccount({
    provider: provider.id,
    email: alias,
    alias,
    password,
    policy: providerPolicy(provider),
    plan: provider.mode === 'trial' ? 'trial' : 'free',
    note: note ?? provider.name,
    proxy: proxyUrl,
  });
  const runId = startRun({ provider: provider.id, accountId: account.id, kind: 'signup' });
  const log = makeLogger(runId, onLog);
  log(`mulai signup ${provider.name} -> ${alias}`);

  const vars = {
    alias,
    email: alias,
    password,
    domain: cfg.mailDomain,
    signupUrl: provider.signupUrl,
    loginUrl: provider.loginUrl,
    accountId: account.id,
    ...provider.staticVars,
  };

  const startedAt = Date.now();
  try {
    await withBrowser({ provider, account, headless, proxyUrl, runId }, async ({ context, page, waitEmail }) => {
      await runFlow(page, context, provider.flow, {
        account,
        provider,
        vars,
        runId,
        log,
        watch,
        waitEmail: (opts) => waitEmail({ ...opts, since: startedAt }),
      });
    });

    const patch = { status: provider.mode === 'trial' ? 'trial' : 'active', last_error: null, fail_count: 0 };
    if (vars.apiKey) patch.accessToken = vars.apiKey;
    if (account.sessionPath) patch.session_path = account.sessionPath;
    if (provider.trial?.days) patch.trial_ends_at = startedAt + provider.trial.days * 86_400_000;
    const updated = updateAccount(account.id, patch);
    log(`akun tersimpan (${updated.status})`);

    // Jangan purge kalau proses gagal; purge hanya kalau memang kebijakan trial.
    endRun(runId, 'success');
    return updated;
  } catch (error) {
    const failed = updateAccount(account.id, {
      status: 'failed',
      last_error: String(error?.message ?? error).slice(0, 500),
      fail_count: (getAccount(account.id)?.fail_count ?? 0) + 1,
    });
    log(`gagal: ${error?.message ?? error}`);
    endRun(runId, 'failed');
    if (!failed.session_path) {
      await purgeAlias(alias).catch(() => {});
    }
    throw error;
  }
}

/** Signup beberapa akun dengan pacing. */
export async function signupMany({ providerId, count, prefix, headless, watch, onLog }) {
  const provider = getProvider(providerId);
  const created = [];
  const failed = [];
  for (let i = 0; i < count; i++) {
    try {
      const account = await signupOne({ providerId, prefix, headless, watch, onLog });
      created.push(account);
    } catch (error) {
      failed.push({ index: i + 1, error: String(error?.message ?? error) });
    }
    if (i < count - 1) {
      const min = provider.rateLimit.minDelayMs ?? cfg.signupMinDelay;
      const max = provider.rateLimit.maxDelayMs ?? cfg.signupMaxDelay;
      const wait = rand(min, max);
      onLog?.(`jeda ${Math.round(wait / 1000)}s sebelum akun berikutnya`);
      await sleep(wait);
    }
  }
  return { created, failed };
}

/** Login ulang pakai alias + password/OTP yang tersimpan, lalu simpan sesi baru. */
export async function reloginAccount(accountId, { headless, watch = false, onLog = null } = {}) {
  const account = getAccount(accountId);
  if (!account) throw new Error(`akun ${accountId} tidak ada`);
  const provider = getProvider(account.provider);
  const runId = startRun({ provider: provider.id, accountId: account.id, kind: 'relogin' });
  const log = makeLogger(runId, onLog);
  log(`relogin ${provider.name} untuk ${account.email}`);

  const vars = {
    alias: account.alias,
    email: account.email,
    password: account.password,
    domain: cfg.mailDomain,
    signupUrl: provider.signupUrl,
    loginUrl: provider.loginUrl,
    accountId: account.id,
    ...provider.staticVars,
  };
  const startedAt = Date.now();

  try {
    await withBrowser({ provider, account, headless, proxyUrl: account.proxy, runId }, async ({ context, page, waitEmail }) => {
      await runFlow(page, context, provider.reloginFlow, {
        account,
        provider,
        vars,
        runId,
        log,
        watch,
        waitEmail: (opts) => waitEmail({ ...opts, since: startedAt }),
      });
    });
    const patch = {
      status: provider.mode === 'trial' ? 'trial' : 'active',
      last_error: null,
      fail_count: 0,
      last_refresh_at: Date.now(),
    };
    if (vars.apiKey) patch.accessToken = vars.apiKey;
    if (account.sessionPath) patch.session_path = account.sessionPath;
    const updated = updateAccount(account.id, patch);
    endRun(runId, 'success');
    log('relogin sukses');
    return updated;
  } catch (error) {
    updateAccount(account.id, {
      status: 'needs_reauth',
      last_error: String(error?.message ?? error).slice(0, 500),
      fail_count: (account.fail_count ?? 0) + 1,
    });
    endRun(runId, 'failed');
    log(`relogin gagal: ${error?.message ?? error}`);
    throw error;
  }
}

/** Probe kesehatan sesi + baca kuota dari provider. */
export async function probeAccount(account, { provider } = {}) {
  const prov = provider ?? getProvider(account.provider);
  const probe = prov.probe;
  if (!probe?.url) return { ok: null, reason: 'no_probe' };

  const headers = {
    'user-agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    accept: 'text/html,application/json,*/*',
  };
  if (probe.bearerFrom === 'accessToken' && account.accessToken) {
    headers.authorization = `Bearer ${account.accessToken}`;
  } else if (account.session_path) {
    const tokens = tokensFromState(account.session_path, {
      cookieNames: probe.cookieNames ?? [],
    });
    const cookie = cookieHeader(tokens.cookies, probe.cookieNames ?? []);
    if (cookie) headers.cookie = cookie;
  }

  let res;
  try {
    res = await fetch(probe.url, { headers, redirect: 'follow' });
  } catch (error) {
    return { ok: false, reason: `network: ${error.message}` };
  }
  const body = await res.text().catch(() => '');
  const finalUrl = res.url ?? probe.url;
  const loggedOut =
    (probe.loginHint && finalUrl.includes(probe.loginHint)) ||
    res.status === 401 ||
    res.status === 403;

  let quota = null;
  if (probe.quotaRegex) {
    const match = body.match(new RegExp(probe.quotaRegex, 'i'));
    if (match?.[1]) quota = Number(match[1]);
  }

  const ok = !loggedOut && (probe.okStatus?.includes(res.status) ?? res.ok);
  return {
    ok,
    status: res.status,
    finalUrl,
    quota,
    bodySnippet: body.slice(0, 300),
  };
}

export { purgeAlias };
