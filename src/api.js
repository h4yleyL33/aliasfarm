import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { cfg } from './config.js';
import { accountSummary, getAccount, listAccounts, listRuns, kvGet } from './db.js';
import { getProvider, listProviders } from './providers.js';
import { signupMany, signupOne, reloginAccount, probeAccount } from './signup.js';
import { keepAll, purgeAccount, purgeExpired } from './keep.js';

const MASK = (value, tail = 6) => (value ? `••••${String(value).slice(-tail)}` : null);

function publicAccount(account, reveal = false) {
  if (reveal) return account;
  return {
    ...account,
    password: account.password ? '••••••••' : null,
    accessToken: MASK(account.accessToken),
    refreshToken: account.refreshToken ? '••••' : null,
  };
}

function json(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1_000_000) req.destroy();
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve({});
      }
    });
  });
}

function authorized(req, url) {
  if (!cfg.apiToken) return true;
  const header = req.headers.authorization ?? '';
  if (header.toLowerCase() === `bearer ${cfg.apiToken}`.toLowerCase()) return true;
  return url.searchParams.get('token') === cfg.apiToken;
}

export function startApi() {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${cfg.apiPort}`);
    const pathname = url.pathname;

    if (pathname === '/' || pathname === '/index.html') {
      const file = path.join(cfg.root, 'web', 'index.html');
      if (!fs.existsSync(file)) return json(res, 500, { error: 'web/index.html hilang' });
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(fs.readFileSync(file));
    }

    if (!pathname.startsWith('/api/')) return json(res, 404, { error: 'not_found' });
    if (!authorized(req, url)) return json(res, 401, { error: 'unauthorized' });

    try {
      if (req.method === 'GET' && pathname === '/api/state') {
        const accounts = listAccounts({ limit: 2000 }).map((a) => publicAccount(a));
        return json(res, 200, {
          accounts,
          summary: accountSummary(),
          providers: listProviders().map((p) => ({
            id: p.id,
            name: p.name,
            mode: p.mode,
            calibrated: p.calibrated,
            signupUrl: p.signupUrl,
          })),
          runs: listRuns(25),
          keeper: { cycle: kvGet('keep_cycle', 0), intervalMs: cfg.keepInterval },
        });
      }

      if (req.method === 'POST' && pathname === '/api/signup') {
        const body = await readBody(req);
        const providerId = body.provider;
        const count = Math.max(1, Math.min(20, Number(body.count ?? 1)));
        getProvider(providerId);
        res.writeHead(202, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ started: true, provider: providerId, count }));
        const result =
          count > 1
            ? await signupMany({ providerId, count, watch: true, onLog: (line) => console.log(line) })
            : { created: [await signupOne({ providerId, watch: true, onLog: (line) => console.log(line) })] };
        console.log(`signup selesai: ${result.created.length} ok`);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/keep') {
        res.writeHead(202, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ started: true }));
        const results = await keepAll({ onLog: (line) => console.log(line) });
        console.log(`keep selesai: ${results.length} akun`);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/purge-expired') {
        const purged = await purgeExpired();
        return json(res, 200, { purged });
      }

      const match = pathname.match(/^\/api\/accounts\/([^/]+)(?:\/(\w+))?$/);
      if (match) {
        const account = getAccount(match[1]);
        if (!account) return json(res, 404, { error: 'not_found' });
        const action = match[2];

        if (req.method === 'GET' && !action) return json(res, 200, { account: publicAccount(account) });
        if (req.method === 'GET' && action === 'secret') {
          return json(res, 200, { account: publicAccount(account, true) });
        }
        if (req.method === 'POST' && action === 'probe') {
          const probe = await probeAccount(account);
          return json(res, 200, { probe });
        }
        if (req.method === 'POST' && action === 'relogin') {
          res.writeHead(202, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ started: true }));
          await reloginAccount(account.id, { watch: true, onLog: (line) => console.log(line) });
          return;
        }
        if (req.method === 'POST' && action === 'purge') {
          const purged = await purgeAccount(account.id, { reason: 'manual' });
          return json(res, 200, { account: publicAccount(purged) });
        }
      }

      return json(res, 404, { error: 'not_found' });
    } catch (error) {
      console.error('api_error', error);
      return json(res, 500, { error: String(error?.message ?? error) });
    }
  });

  server.listen(cfg.apiPort, '127.0.0.1', () => {
    console.log(`dashboard: http://127.0.0.1:${cfg.apiPort}/?token=${cfg.apiToken || ''}`);
  });
  return server;
}
