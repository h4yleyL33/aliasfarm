import fs from 'node:fs';
import path from 'node:path';
import { cfg, sleep } from './config.js';

let playwrightModule = null;

export async function loadPlaywright() {
  if (playwrightModule) return playwrightModule;
  try {
    playwrightModule = await import('playwright');
    return playwrightModule;
  } catch {
    const err = new Error(
      'playwright belum terpasang. Jalankan: npm i -D playwright && npx playwright install chromium',
    );
    err.code = 'NO_PLAYWRIGHT';
    throw err;
  }
}

export async function hasPlaywright() {
  try {
    await loadPlaywright();
    return true;
  } catch {
    return false;
  }
}

/** Pecah PROXY_URL jadi objek proxy Playwright. */
export function parseProxy(url) {
  if (!url) return null;
  try {
    const u = new URL(url);
    const proxy = { server: `${u.protocol}//${u.host}` };
    if (u.username) proxy.username = decodeURIComponent(u.username);
    if (u.password) proxy.password = decodeURIComponent(u.password);
    return proxy;
  } catch {
    return null;
  }
}

export async function launch({ headless = cfg.headless, proxyUrl = cfg.proxyUrl } = {}) {
  const { chromium } = await loadPlaywright();
  const args = [
    '--disable-blink-features=AutomationControlled',
    '--disable-dev-shm-usage',
    '--no-first-run',
    '--no-default-browser-check',
  ];
  const options = { headless, args };
  if (cfg.chromeChannel) options.channel = cfg.chromeChannel;
  const proxy = parseProxy(proxyUrl);
  if (proxy) options.proxy = proxy;

  const browser = await chromium.launch(options);
  return browser;
}

export async function newContext(browser, { storageState = null } = {}) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 860 },
    locale: 'en-US',
    timezoneId: 'Asia/Jakarta',
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    storageState: storageState && fs.existsSync(storageState) ? storageState : undefined,
    acceptDownloads: false,
  });
  context.setDefaultTimeout(30_000);
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en', 'id'] });
    Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5] });
    window.chrome = window.chrome || { runtime: {} };
  });
  return context;
}

export function sessionPathFor(accountId) {
  return path.join(cfg.sessionsDir, `${accountId}.json`);
}

export function saveStatePath(accountId) {
  const file = sessionPathFor(accountId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return file;
}

export async function screenshot(page, accountId, label) {
  try {
    const file = path.join(cfg.shotsDir, `${accountId}-${label}-${Date.now()}.png`);
    await page.screenshot({ path: file, fullPage: false });
    return file;
  } catch {
    return null;
  }
}

/** Ambil token dari storage state: cookie dan localStorage. */
export function tokensFromState(stateFile, { cookieNames = [], localStorageKeys = [] } = {}) {
  const out = { cookies: {}, localStorage: {}, accessToken: null, sessionCookie: null };
  if (!stateFile || !fs.existsSync(stateFile)) return out;
  let state = null;
  try {
    state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  } catch {
    return out;
  }
  for (const cookie of state.cookies ?? []) {
    out.cookies[cookie.name] = cookie.value;
  }
  for (const origin of state.origins ?? []) {
    for (const item of origin.localStorage ?? []) {
      out.localStorage[item.name] = item.value;
    }
  }
  const lowered = Object.keys(out.cookies).map((k) => [k.toLowerCase(), k]);
  for (const name of cookieNames) {
    const hit = lowered.find(([lower]) => lower === name.toLowerCase());
    if (hit) {
      out.sessionCookie = out.cookies[hit[1]];
      break;
    }
  }
  for (const key of localStorageKeys) {
    const value = out.localStorage[key];
    if (value) {
      out.accessToken = normalizeToken(value);
      break;
    }
  }
  return out;
}

function normalizeToken(raw) {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed === 'string') return parsed;
    for (const key of ['access_token', 'accessToken', 'token', 'id_token']) {
      if (typeof parsed?.[key] === 'string') return parsed[key];
    }
  } catch {
    /* bukan JSON */
  }
  return raw.length > 2_000 ? null : raw;
}

export function cookieHeader(cookies, names = []) {
  const picked = names.length
    ? Object.entries(cookies).filter(([k]) => names.includes(k))
    : Object.entries(cookies);
  return picked.map(([k, v]) => `${k}=${v}`).join('; ');
}

export async function withRetry(fn, { attempts = 2, delayMs = 4_000, onRetry } = {}) {
  let lastError = null;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn(i);
    } catch (error) {
      lastError = error;
      onRetry?.(error, i);
      if (i < attempts - 1) await sleep(delayMs * (i + 1));
    }
  }
  throw lastError;
}
