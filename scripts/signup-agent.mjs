#!/usr/bin/env node
/**
 * Fase 34: agen lokal pendaftaran akun TokenRouter otomatis.
 *
 * Dashboard aliasfarm membuat antrean `signup_jobs` (alias + password acak).
 * Skrip ini polling API admin, mengklaim satu job, menjalankan signup di
 * tokenrouter.com memakai Chrome asli (Turnstile), mengambil OTP dari tabel
 * `otps` aliasfarm, membuat API key, lalu melaporkan hasilnya ke Worker.
 *
 * Konfigurasi (environment):
 *   ALIASFARM_URL               default https://aliasfarm.afanakhalitputra.workers.dev
 *   ALIASFARM_ADMIN_KEY         API_KEY aliasfarm (wajib; atau ALIASFARM_ADMIN_KEY_FILE / API_KEY)
 *   ALIASFARM_ADMIN_KEY_FILE    berkas berisi API_KEY (opsional)
 *   SIGNUP_AGENT_POLL_MS        interval polling (default 5000)
 *   SIGNUP_AGENT_PROFILE_DIR    profil Chrome persisten (default %TEMP%\trprofile)
 *   SIGNUP_AGENT_HEADLESS=1     jalankan Chrome headless (default headed; Turnstile lebih andal)
 *   SIGNUP_AGENT_PLAYWRIGHT     path modul playwright (default cari di %TEMP%\trplay / node_modules)
 *   SIGNUP_AGENT_ONCE=1         klaim satu job lalu keluar (atau argumen --once)
 *   TR_TS_WAIT                  jeda tunggu Turnstile sebelum Sign Up (default 9000 ms)
 *   TR_SHOT                     nama berkas screenshot signup (opsional, ke %TEMP%\trplay)
 *
 * Pemakaian (PowerShell, dari akar repo):
 *   $env:ALIASFARM_ADMIN_KEY = (Get-Content "$env:TEMP\opencode\aliasfarm-secrets.json" -Raw | ConvertFrom-Json).API_KEY
 *   $env:TR_PROXY = "http://ip:port"   # opsional, perlu bila IP lokal kena limit "Too many accounts attempted from this IP"
 *   npm run signup:agent
 *
 * Mode sekali jalan untuk uji: `node scripts/signup-agent.mjs --once`.
 */
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BASE_URL = (process.env.ALIASFARM_URL || 'https://aliasfarm.afanakhalitputra.workers.dev').replace(/\/+$/, '');
const POLL_MS = Number(process.env.SIGNUP_AGENT_POLL_MS || 5000);
const ONCE = process.argv.includes('--once') || process.env.SIGNUP_AGENT_ONCE === '1';
const HEADLESS = process.argv.includes('--headless') || process.env.SIGNUP_AGENT_HEADLESS === '1';
const PROFILE_DIR =
  process.env.SIGNUP_AGENT_PROFILE_DIR || join(process.env.TEMP || ROOT, 'trprofile');
const TS_WAIT = Number(process.env.TR_TS_WAIT || 9000);
const PROXY_URL = (process.env.TR_PROXY || '').trim();
const API_TIMEOUT_MS = 30000;

function readAdminKey() {
  const direct = (process.env.ALIASFARM_ADMIN_KEY || process.env.API_KEY || '').trim();
  if (direct) return direct.replace(/^\uFEFF/, '');
  const file = process.env.ALIASFARM_ADMIN_KEY_FILE;
  if (file && existsSync(file)) {
    return readFileSync(file, 'utf8').replace(/^\uFEFF/, '').trim();
  }
  throw new Error('ALIASFARM_ADMIN_KEY (atau ALIASFARM_ADMIN_KEY_FILE / API_KEY) belum diisi');
}

const ADMIN_KEY = readAdminKey();

function log(...args) {
  console.log(new Date().toISOString().slice(11, 19), ...args);
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function api(path, method = 'GET', body) {
  const res = await fetch(BASE_URL + path, {
    method,
    headers: {
      'x-api-key': ADMIN_KEY,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const err = new Error(
      `${method} ${path} -> ${res.status} ${(data && (data.code || data.message)) || text.slice(0, 200)}`,
    );
    err.status = res.status;
    throw err;
  }
  return data;
}

async function progress(jobId, stage) {
  try {
    await api(`/api/signup-jobs/${jobId}/progress`, 'POST', { stage });
  } catch (error) {
    log(`progress job #${jobId} (${stage}) gagal: ${error.message}`);
  }
}

async function fetchOtp(alias) {
  try {
    return await api(`/api/otp/${encodeURIComponent(alias)}`);
  } catch (error) {
    if (error.status === 404) return null;
    throw error;
  }
}

async function loadPlaywright() {
  const candidates = [];
  const explicit = process.env.SIGNUP_AGENT_PLAYWRIGHT;
  if (explicit) {
    const p = resolve(explicit);
    candidates.push(join(p, 'index.mjs'), p);
  }
  if (process.env.TEMP) {
    candidates.push(join(process.env.TEMP, 'trplay', 'node_modules', 'playwright', 'index.mjs'));
  }
  candidates.push(join(ROOT, 'node_modules', 'playwright', 'index.mjs'));
  for (const candidate of candidates) {
    if (!existsSync(candidate) || !statSync(candidate).isFile()) continue;
    const mod = await import(pathToFileURL(candidate).href);
    const chromium = mod.chromium || (mod.default && mod.default.chromium);
    if (chromium) return chromium;
  }
  try {
    const mod = await import('playwright');
    const chromium = mod.chromium || (mod.default && mod.default.chromium);
    if (chromium) return chromium;
  } catch {
    // jatuh ke error di bawah
  }
  throw new Error(
    'Playwright tidak ditemukan. Set SIGNUP_AGENT_PLAYWRIGHT ke modul playwright (mis. %TEMP%\\trplay\\node_modules\\playwright\\index.mjs)',
  );
}

let browserCtx = null;
let page = null;
let sendOk = false;
let regOk = false;
let lastRegError = '';
let lastSendError = '';

function attachResponseHandlers(target) {
  target.on('response', async (response) => {
    const url = response.url();
    if (!url.includes('graphql') || response.request().method() !== 'POST') return;
    let text = '';
    try {
      text = await response.text();
    } catch {
      return;
    }
    if (text.includes('mutationSendEmailVerificationCode')) {
      if (text.includes('"result":"Success"')) {
        sendOk = true;
      } else if (text.includes('"errors"')) {
        try {
          const parsed = JSON.parse(text);
          lastSendError = parsed.errors?.[0]?.message || text.slice(0, 200);
        } catch {
          lastSendError = text.slice(0, 200);
        }
        log('GQLERR send', lastSendError);
      }
    }
    if (text.includes('emailRegister') && text.includes('"result":"SUCCESS"')) {
      regOk = true;
    } else if (text.includes('emailRegister') && text.includes('"errors"')) {
      try {
        const parsed = JSON.parse(text);
        lastRegError = parsed.errors?.[0]?.message || text.slice(0, 200);
      } catch {
        lastRegError = text.slice(0, 200);
      }
      log('GQLERR', lastRegError);
    }
  });
}

async function ensureSession(chromium) {
  if (!browserCtx) {
    mkdirSync(PROFILE_DIR, { recursive: true });
    browserCtx = await chromium.launchPersistentContext(PROFILE_DIR, {
      channel: 'chrome',
      headless: HEADLESS,
      viewport: { width: 1280, height: 900 },
      locale: 'en-US',
      args: ['--disable-blink-features=AutomationControlled'],
      ...(PROXY_URL ? { proxy: { server: PROXY_URL } } : {}),
    });
    await browserCtx.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    });
    browserCtx.setDefaultTimeout(60000);
    page = browserCtx.pages()[0] || (await browserCtx.newPage());
    attachResponseHandlers(page);
  }
  if (!page || page.isClosed()) {
    page = browserCtx.pages()[0] || (await browserCtx.newPage());
    attachResponseHandlers(page);
  }
  return page;
}

async function jsClick(pattern, which = 'first') {
  for (let i = 0; i < 90; i += 1) {
    const clicked = await page
      .evaluate(
        ([pat, w]) => {
          const rx = new RegExp(pat, 'i');
          const els = [...document.querySelectorAll('button')].filter((b) =>
            rx.test((b.textContent || '').trim()),
          );
          if (!els.length) return false;
          const el = w === 'last' ? els[els.length - 1] : els[0];
          el.click();
          return true;
        },
        [pattern, which],
      )
      .catch(() => false);
    if (clicked) return;
    await page.waitForTimeout(700);
  }
  throw new Error('tombol tidak ditemukan: ' + pattern);
}

async function resetSession() {
  try {
    await page.goto('https://www.tokenrouter.com/', { waitUntil: 'domcontentloaded', timeout: 60000 });
  } catch {
    // lanjut bersihkan storage sebisanya
  }
  await page.waitForTimeout(1200);
  await page
    .evaluate(() => {
      try {
        localStorage.clear();
        sessionStorage.clear();
      } catch {
        // abaikan
      }
    })
    .catch(() => {});
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
  await page.waitForTimeout(1800);
  const close = page.locator('.open-source-festival-close');
  if (await close.isVisible().catch(() => false)) {
    await close.evaluate((el) => el.click()).catch(() => {});
  }
  await page.waitForTimeout(400);
}

async function runSignup(job) {
  const email = job.alias;
  const password = job.password;
  await progress(job.id, 'memulai');
  await resetSession();
  sendOk = false;
  regOk = false;
  lastRegError = '';
  lastSendError = '';

  await progress(job.id, 'kirim_kode');
  const prevOtp = await fetchOtp(email).catch(() => null);
  await jsClick('^Sign Up$', 'first');
  await page.waitForTimeout(1200);
  await page.locator('input[name=signup_email]').fill(email);
  await jsClick('Send Code', 'first');

  const t0 = Date.now();
  let sent = false;
  while (Date.now() - t0 < 90000) {
    await page.waitForTimeout(900);
    const captcha = await page
      .getByText('Please complete the security check')
      .isVisible()
      .catch(() => false);
    if (captcha) await page.mouse.click(497, 471).catch(() => {});
    if (sendOk) {
      sent = true;
      break;
    }
  }
  if (!sent) {
    throw new Error('verification code send timeout' + (lastSendError ? ' (' + lastSendError + ')' : ''));
  }
  log(`[${email}] kode dikirim`);

  await progress(job.id, 'tunggu_otp');
  let code = null;
  for (let i = 0; i < 45; i += 1) {
    const otp = await fetchOtp(email);
    if (otp && otp.code) {
      const fresh =
        !prevOtp || !prevOtp.code
          ? otp.age_seconds <= 300
          : otp.code !== prevOtp.code || otp.age_seconds < prevOtp.age_seconds;
      if (fresh) {
        code = String(otp.code);
        break;
      }
    }
    await page.waitForTimeout(1500);
  }
  if (!code) throw new Error('otp timeout');
  log(`[${email}] otp diterima`);

  await progress(job.id, 'verifikasi');
  await page.waitForTimeout(500);
  await page.locator('input[name=signup_verification_code]').fill(code);
  await page.locator('input[name=signup_password]').fill(password);
  if (PROXY_URL) {
    await page.waitForTimeout(2500);
    await page.mouse.click(466, 414).catch(() => {});
    log(`[${email}] proxy turnstile checkbox clicked`);
  }
  await page.waitForTimeout(TS_WAIT);
  if (process.env.TR_SHOT) {
    await page
      .screenshot({ path: join(process.env.TEMP || ROOT, 'trplay', process.env.TR_SHOT) })
      .catch(() => {});
  }

  for (let tries = 0; tries < 3; tries += 1) {
    const p1 = await page
      .getByText(/By clicking "Sign Up", you confirm/i)
      .first()
      .boundingBox()
      .catch(() => null);
    const p2 = await page
      .getByText(/By clicking "Sign Up", you agree to/i)
      .first()
      .boundingBox()
      .catch(() => null);
    if (p1) await page.mouse.click(p1.x - 18, p1.y + 8);
    if (p2) await page.mouse.click(p2.x - 18, p2.y + 8);
    await page.waitForTimeout(350);
    await jsClick('^Sign Up$', 'last');
    await page.waitForTimeout(1000);
    const tooltip = await page
      .getByText('Please check the agreement box before signing up')
      .isVisible()
      .catch(() => false);
    if (!tooltip) break;
    log(`[${email}] agreement retry ${tries + 1}`);
  }

  const t1 = Date.now();
  let info = null;
  while (Date.now() - t1 < 60000) {
    await page.waitForTimeout(1200);
    info = await page.evaluate(() => ({
      url: location.href,
      token: localStorage.getItem('token') || '',
      userRaw: localStorage.getItem('user') || '',
      pbdUser: localStorage.getItem('pbdUser') || '',
    }));
    if (regOk && info.token && info.userRaw) break;
    if (lastRegError && Date.now() - t1 > 3000) break;
  }
  if (!info || !info.token || !info.userRaw) {
    throw new Error(
      'signup/login timeout url=' +
        (info?.url || '?') +
        (lastRegError ? ' err=' + lastRegError : ''),
    );
  }
  let userId = '';
  try {
    const user = JSON.parse(info.userRaw);
    userId = String(user.id || user.userId || '');
  } catch {
    // coba pbdUser
  }
  if (!userId) {
    try {
      const parsed = JSON.parse(info.pbdUser);
      userId = String(parsed.id || parsed.userId || '');
    } catch {
      // biarkan kosong
    }
  }
  log(`[${email}] terdaftar userId=${userId}`);
  await page.waitForTimeout(1800);

  await progress(job.id, 'buat_api_key');
  let apiRes = null;
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    try {
      apiRes = await page.evaluate(async () => {
        const token = localStorage.getItem('token') || '';
        const user = JSON.parse(localStorage.getItem('user') || '{}');
        const base = 'https://tokenrouter-backend-api.tokenrouter.com/backend-api';
        const headers = {
          Authorization: 'Bearer ' + token,
          'TokenRouter-User': String(user.id || user.userId || ''),
          'Content-Type': 'application/json',
        };
        const out = {};
        let response = await fetch(base + '/api/token/?p=1&size=100', {
          headers,
          credentials: 'include',
        });
        out.listStatus = response.status;
        out.listBody = await response.text();
        let items = [];
        try {
          items = JSON.parse(out.listBody).data?.items || [];
        } catch {
          // biarkan kosong
        }
        if (items.length === 0) {
          const payload = {
            name: 'aliasfarm',
            remain_quota: 500000,
            expired_time: Math.floor(Date.now() / 1000) + 30 * 24 * 3600 - 600,
            unlimited_quota: true,
            model_limits_enabled: false,
            model_limits: '',
            allow_ips: '',
            group: 'default',
            cross_group_retry: false,
          };
          response = await fetch(base + '/api/token/', {
            method: 'POST',
            headers,
            credentials: 'include',
            body: JSON.stringify(payload),
          });
          out.createStatus = response.status;
          out.createBody = await response.text();
          try {
            const parsed = JSON.parse(out.createBody);
            out.id = parsed.data?.id;
            out.key = parsed.data?.key;
          } catch {
            // biarkan tanpa key
          }
        } else {
          out.id = items[0].id;
          out.key = items[0].key;
        }
        return out;
      });
      if (apiRes && apiRes.key) break;
      log(`[${email}] key attempt ${attempt} kosong: ${JSON.stringify(apiRes).slice(0, 200)}`);
      await page.waitForTimeout(2500);
    } catch (error) {
      log(`[${email}] key attempt ${attempt} error: ${String(error).slice(0, 120)}`);
      await page.waitForTimeout(2500);
    }
  }
  if (!apiRes || !apiRes.key) {
    throw new Error('gagal membuat API key: ' + JSON.stringify(apiRes).slice(0, 300));
  }
  const key = apiRes.key.startsWith('sk-') ? apiRes.key : 'sk-' + apiRes.key;
  log(`[${email}] key ${key.slice(0, 10)}... len=${key.length} tokenId=${apiRes.id}`);

  let verify = 0;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const vr = await fetch('https://api.tokenrouter.com/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'deepseek/deepseek-v4.1-flash-1214-free',
          messages: [{ role: 'user', content: 'Reply OK only.' }],
          max_tokens: 4,
        }),
        signal: AbortSignal.timeout(45000),
      });
      verify = vr.status;
      if (verify === 200) break;
    } catch (error) {
      log(`[${email}] verify attempt ${attempt} error: ${String(error).slice(0, 100)}`);
    }
    await page.waitForTimeout(2000);
  }
  if (verify !== 200) throw new Error('verifikasi API key HTTP ' + verify);
  log(`[${email}] verify HTTP ${verify}`);
  await progress(job.id, 'selesai');
  return { key, userId, tokenId: apiRes.id, verify };
}

async function main() {
  const chromium = await loadPlaywright();
  log(`agen signup mulai: ${BASE_URL} (poll ${POLL_MS}ms, once=${ONCE}, headless=${HEADLESS})`);
  let stopping = false;
  process.on('SIGINT', () => {
    stopping = true;
  });
  process.on('SIGTERM', () => {
    stopping = true;
  });

  while (!stopping) {
    let data;
    try {
      data = await api('/api/signup-jobs/claim', 'POST', {});
    } catch (error) {
      log('claim gagal: ' + error.message);
      if (ONCE) {
        process.exitCode = 1;
        break;
      }
      await sleep(POLL_MS);
      continue;
    }
    const job = data && data.job;
    if (!job) {
      if (ONCE) break;
      await sleep(POLL_MS);
      continue;
    }
    log(`job #${job.id} ${job.alias} attempt=${job.attempts}`);
    try {
      await ensureSession(chromium);
      const result = await runSignup(job);
      await api(`/api/signup-jobs/${job.id}/complete`, 'POST', {
        ok: true,
        key: result.key,
        user_id: result.userId || null,
        token_id: result.tokenId === undefined || result.tokenId === null ? null : String(result.tokenId),
        verify_status: result.verify,
      });
      log(`job #${job.id} selesai: ${job.alias}`);
    } catch (error) {
      const message = String((error && error.message) || error).slice(0, 500);
      log(`job #${job.id} gagal: ${message}`);
      try {
        await api(`/api/signup-jobs/${job.id}/complete`, 'POST', {
          ok: false,
          error: message,
        });
      } catch (reportError) {
        log('lapor gagal error: ' + reportError.message);
      }
      if (page && !page.isClosed()) {
        await resetSession().catch(() => {});
      }
    }
    if (ONCE) break;
  }

  if (browserCtx) await browserCtx.close().catch(() => {});
  log('agen signup berhenti');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
