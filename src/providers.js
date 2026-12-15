import fs from 'node:fs';
import path from 'node:path';
import { cfg } from './config.js';

const DEFAULTS = {
  mode: 'durable',
  headless: null,
  proxyUrl: null,
  signupUrl: null,
  loginUrl: null,
  staticVars: {},
  flow: [],
  reloginFlow: [],
  refresh: { type: 'none' },
  probe: null,
  capture: { storageState: true, cookieNames: [], localStorageKeys: [] },
  trial: null,
  purge: { onQuotaZero: true, onExpiry: true },
  rateLimit: { minDelayMs: null, maxDelayMs: null },
};

let cache = null;

export function listProviders() {
  if (cache) return cache;
  const files = fs
    .readdirSync(cfg.providersDir)
    .filter((file) => file.endsWith('.json') && !file.startsWith('_'));
  const providers = files.map((file) => {
    const raw = JSON.parse(fs.readFileSync(path.join(cfg.providersDir, file), 'utf8'));
    if (!raw.id) throw new Error(`provider ${file} tidak punya "id"`);
    return { ...structuredClone(DEFAULTS), ...raw };
  });
  providers.sort((a, b) => a.id.localeCompare(b.id));
  cache = providers;
  return providers;
}

export function getProvider(id) {
  const provider = listProviders().find((item) => item.id === id);
  if (!provider) {
    throw new Error(
      `provider "${id}" tidak ada. Tersedia: ${listProviders().map((p) => p.id).join(', ')}`,
    );
  }
  return provider;
}

export function providerPolicy(provider) {
  return provider.mode === 'trial' ? 'trial' : 'durable';
}

export function providerHeadless(provider, override) {
  if (override !== undefined && override !== null) return override;
  if (provider.headless !== null && provider.headless !== undefined) return provider.headless;
  return cfg.headless;
}
