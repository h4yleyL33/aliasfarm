#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { cfg } from './config.js';
import { accountSummary, getAccount, kvGet, listAccounts, listRuns, sendSignal } from './db.js';
import { getProvider, listProviders } from './providers.js';
import { bulkAliases, health, inbox, newAlias } from './mailfarm.js';
import { signupMany, signupOne, reloginAccount, probeAccount } from './signup.js';
import { keepAll, keepLoop, purgeAccount, purgeExpired } from './keep.js';
import { hasPlaywright } from './browser.js';

const argv = process.argv.slice(2);
const cmd = argv[0];
const flags = parseFlags(argv.slice(1));

function parseFlags(tokens) {
  const out = {};
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token.startsWith('--')) {
      out._ = out._ ?? [];
      out._.push(token);
      continue;
    }
    const body = token.slice(2);
    const eq = body.indexOf('=');
    if (eq > -1) {
      out[body.slice(0, eq)] = body.slice(eq + 1);
      continue;
    }
    const next = tokens[i + 1];
    if (next && !next.startsWith('--')) {
      out[body] = next;
      i += 1;
    } else {
      out[body] = true;
    }
  }
  return out;
}

const bool = (value) => value === true || value === '1' || value === 'true';

function table(rows, columns) {
  if (!rows.length) {
    console.log('(kosong)');
    return;
  }
  const widths = columns.map((col) =>
    Math.min(
      col.max ?? 40,
      Math.max(col.title.length, ...rows.map((row) => String(col.get(row) ?? '').length)),
    ),
  );
  const line = (cells) => cells.map((cell, i) => String(cell ?? '').slice(0, widths[i]).padEnd(widths[i])).join('  ');
  console.log(line(columns.map((c) => c.title)));
  console.log(widths.map((w) => '-'.repeat(w)).join('  '));
  for (const row of rows) console.log(line(columns.map((c) => c.get(row))));
}

const fmtDate = (ts) => (ts ? new Date(ts).toISOString().replace('T', ' ').slice(0, 16) : '-');

function logLine(message) {
  console.log(message);
}

async function main() {
  switch (cmd) {
    case undefined:
    case 'help':
    case '--help':
      return printHelp();
    case 'doctor':
      return doctor();
    case 'alias:new': {
      const alias = await newAlias({
        prefix: flags.prefix ?? '',
        tag: flags.tag ?? 'manual',
        ttl: flags.ttl ? Number(flags.ttl) : null,
      });
      console.log(alias);
      return;
    }
    case 'alias:bulk': {
      const count = Number(flags.count ?? 5);
      const aliases = await bulkAliases({ count, prefix: flags.prefix ?? '', tag: flags.tag ?? 'bulk' });
      console.log(aliases.join('\n'));
      return;
    }
    case 'signup': {
      const providerId = flags.provider ?? flags._?.[0];
      if (!providerId) return printHelp();
      const count = Number(flags.count ?? 1);
      const watch = bool(flags.watch) || cfg.headless === false;
      const result =
        count > 1
          ? await signupMany({ providerId, count, prefix: flags.prefix, watch, onLog: logLine })
          : { created: [await signupOne({ providerId, prefix: flags.prefix, watch, note: flags.note, onLog: logLine })], failed: [] };
      console.log('\nHasil:');
      for (const account of result.created) {
        console.log(`  OK   ${account.email}  [${account.status}]`);
      }
      for (const failure of result.failed) {
        console.log(`  FAIL #${failure.index}: ${failure.error}`);
      }
      return;
    }
    case 'list': {
      const rows = listAccounts({
        provider: flags.provider,
        status: flags.status,
        limit: Number(flags.limit ?? 300),
      });
      if (bool(flags.json)) return console.log(JSON.stringify(rows, null, 2));
      table(rows, [
        { title: 'email', get: (r) => r.email, max: 38 },
        { title: 'provider', get: (r) => r.provider, max: 12 },
        { title: 'status', get: (r) => r.status, max: 13 },
        { title: 'plan', get: (r) => r.plan ?? '-', max: 8 },
        { title: 'credit', get: (r) => (r.credits ?? '-'), max: 8 },
        { title: 'trial-end', get: (r) => fmtDate(r.trial_ends_at), max: 16 },
        { title: 'probe', get: (r) => fmtDate(r.last_probe_at), max: 16 },
      ]);
      console.log(`\ntotal=${rows.length}`);
      return;
    }
    case 'show': {
      const id = flags._?.[0];
      const account = id ? getAccount(id) : listAccounts({ limit: 1 })[0];
      if (!account) return console.log('tidak ada akun');
      const reveal = bool(flags.reveal);
      const view = { ...account };
      if (!reveal) {
        view.password = view.password ? '••••••' : null;
        view.accessToken = view.accessToken ? `••••${String(view.accessToken).slice(-6)}` : null;
        view.refreshToken = view.refreshToken ? '••••' : null;
      }
      console.log(JSON.stringify(view, null, 2));
      return;
    }
    case 'probe': {
      const accounts = flags._?.[0]
        ? [getAccount(flags._[0])].filter(Boolean)
        : listAccounts({ provider: flags.provider, limit: 1000 });
      for (const account of accounts) {
        const provider = getProvider(account.provider);
        const probe = await probeAccount(account, { provider });
        console.log(
          `${account.email.padEnd(38)} ${String(probe.ok).padEnd(6)} status=${probe.status ?? probe.reason ?? '-'} credit=${probe.quota ?? '-'}`,
        );
      }
      return;
    }
    case 'keep': {
      if (bool(flags.loop)) {
        await keepLoop({ onLog: logLine, intervalMs: Number(flags.interval ?? cfg.keepInterval) });
        return;
      }
      const results = await keepAll({ onLog: logLine });
      const ok = results.filter((r) => r.ok).length;
      const purged = results.filter((r) => r.purged).length;
      console.log(`\nselesai: ok=${ok} purged=${purged} total=${results.length}`);
      return;
    }
    case 'purge': {
      if (bool(flags.expired)) {
        const purged = await purgeExpired();
        console.log(`purged=${purged.length}`);
        for (const email of purged) console.log(`  ${email}`);
        return;
      }
      const id = flags._?.[0];
      if (!id) return console.log('pakai: purge <accountId> | purge --expired');
      const account = await purgeAccount(id, { reason: flags.reason ?? 'manual' });
      console.log(account ? `purged ${account.email}` : 'akun tidak ada');
      return;
    }
    case 'relogin': {
      const id = flags._?.[0];
      if (!id) return console.log('pakai: relogin <accountId>');
      const account = await reloginAccount(id, { watch: bool(flags.watch), onLog: logLine });
      console.log(`ok ${account.email}`);
      return;
    }
    case 'resume': {
      const runId = flags._?.[0] ?? flags.run;
      if (!runId) return console.log('pakai: resume <runId>');
      sendSignal(`resume:${runId}`, 'manual');
      console.log(`sinyal resume terkirim untuk run ${runId}`);
      return;
    }
    case 'calibrate': {
      const providerId = flags._?.[0];
      if (!providerId) return console.log('pakai: calibrate <provider>');
      return calibrate(providerId);
    }
    case 'export': {
      const rows = listAccounts({ limit: 10_000 });
      const header = ['email', 'provider', 'status', 'plan', 'credits', 'created_at', 'trial_ends_at', 'password', 'access_token'];
      const lines = [header.join(',')];
      for (const row of rows) {
        lines.push(
          [
            row.email,
            row.provider,
            row.status,
            row.plan ?? '',
            row.credits ?? '',
            new Date(row.created_at).toISOString(),
            row.trial_ends_at ? new Date(row.trial_ends_at).toISOString() : '',
            quote(row.password),
            quote(row.accessToken),
          ].join(','),
        );
      }
      const out = path.resolve(cfg.root, flags.out ?? `data/farm-export-${Date.now()}.csv`);
      fs.writeFileSync(out, `${lines.join('\r\n')}\r\n`, 'utf8');
      console.log(out);
      return;
    }
    case 'runs': {
      table(listRuns(Number(flags.limit ?? 20)), [
        { title: 'when', get: (r) => fmtDate(r.started_at), max: 16 },
        { title: 'provider', get: (r) => r.provider, max: 12 },
        { title: 'kind', get: (r) => r.kind, max: 10 },
        { title: 'status', get: (r) => r.status, max: 10 },
        { title: 'id', get: (r) => r.account_id?.slice(0, 8) ?? '-', max: 8 },
      ]);
      return;
    }
    case 'api': {
      const { startApi } = await import('./api.js');
      return startApi();
    }
    case 'summary': {
      console.log(JSON.stringify(accountSummary(), null, 2));
      return;
    }
    default:
      printHelp();
  }
}

function quote(value) {
  if (value === null || value === undefined) return '';
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

async function calibrate(providerId) {
  const provider = getProvider(providerId);
  const { launch, newContext } = await import('./browser.js');
  const url = provider.signupUrl ?? provider.homepage;
  console.log(`Buka ${provider.name} (${url}) dalam mode non-headless.`);
  console.log('Saran: kalau perlu rekam selector, jalankan di terminal lain:');
  console.log(`  npx playwright codegen "${url}"`);
  console.log('Setelah selector ketemu, edit providers/' + providerId + '.json lalu coba:');
  console.log(`  node src/cli.js signup --provider ${providerId} --watch\n`);
  const browser = await launch({ headless: false });
  const context = await newContext(browser);
  const page = await context.newPage();
  await page.goto(url, { waitUntil: 'domcontentloaded' }).catch(() => {});
  console.log('Tekan ENTER di sini kalau sudah selesai inspeksi...');
  await new Promise((resolve) => {
    process.stdin.once('data', resolve);
  });
  await browser.close();
}

async function doctor() {
  const checks = [];
  const push = (name, ok, detail = '') => checks.push({ name, ok, detail });

  push('node >= 22.5', Number(process.versions.node.split('.')[0]) >= 22, process.version);
  try {
    await import('node:sqlite');
    push('node:sqlite', true, 'tersedia');
  } catch (error) {
    push('node:sqlite', false, String(error.message));
  }
  push('FARM_KEY', cfg.farmKey.length >= 16, cfg.farmKey ? `${cfg.farmKey.length} char` : 'kosong');
  push('MAIL_DOMAIN', Boolean(cfg.mailDomain), cfg.mailDomain || 'kosong');
  push('MAILFARM_URL', Boolean(cfg.mailfarmUrl), cfg.mailfarmUrl || 'kosong');
  push('INBOX_TOKEN', Boolean(cfg.inboxToken), cfg.inboxToken ? 'ada' : 'kosong');
  push('playwright', await hasPlaywright(), 'npm i -D playwright');

  if (cfg.mailfarmUrl) {
    try {
      const h = await health();
      push('mailfarm /health', h.ok, `status=${h.status}`);
    } catch (error) {
      push('mailfarm /health', false, String(error.message));
    }
    try {
      const aliases = await (await import('./mailfarm.js')).listAliases({ limit: 1 });
      push('mailfarm auth', true, `aliases=${aliases.aliases?.length ?? 0}`);
    } catch (error) {
      push('mailfarm auth', false, String(error.message));
    }
  }

  const providers = listProviders();
  push('providers', providers.length > 0, providers.map((p) => `${p.id}${p.calibrated ? '' : '*'}`).join(', '));

  const rows = checks.map((c) => ({
    name: c.name,
    status: c.ok ? 'OK' : 'CEK',
    detail: c.detail,
  }));
  table(rows, [
    { title: 'cek', get: (r) => r.name, max: 20 },
    { title: '', get: (r) => r.status, max: 4 },
    { title: 'detail', get: (r) => r.detail, max: 60 },
  ]);
  console.log('\n* = flow belum dikalibrasi (selector bisa berubah). Jalankan: npm run calibrate -- <provider>');
  console.log(`DB: ${cfg.dbPath}`);
  console.log(`akun: ${listAccounts({ limit: 10_000 }).length}, siklus keeper: ${kvGet('keep_cycle', 0)}`);
}

function printHelp() {
  console.log(`farm — ternak akun di atas mailfarm

Perintah:
  doctor                                  cek env, worker, playwright, provider
  alias:new [--prefix x] [--tag y]        bikin 1 alias email
  alias:bulk --count 10                   bikin banyak alias
  signup --provider kiro [--count 3] [--watch] [--prefix kiro]
                                          daftar akun baru (--watch = browser terlihat)
  list [--provider kiro] [--status trial] lihat semua akun
  show <id|email> [--reveal]              detail akun
  probe [<id>] [--provider kiro]          cek sesi + kuota
  keep [--loop] [--interval 3600000]      refresh semua akun / daemon
  purge <id> | purge --expired            buang akun (trial habis / manual)
  relogin <id> [--watch]                  login ulang pakai alias + OTP
  resume <runId>                          lanjutkan run yang kena handoff
  calibrate <provider>                    buka browser buat cari selector
  export [--out file.csv]                 dump akun + kredensial
  runs                                    riwayat run
  summary                                 ringkasan per provider/status
  api                                     dashboard http://127.0.0.1:${cfg.apiPort}
`);
}

main().catch((error) => {
  console.error(`error: ${error?.message ?? error}`);
  if (process.env.FARM_DEBUG === '1') console.error(error);
  process.exitCode = 1;
});
