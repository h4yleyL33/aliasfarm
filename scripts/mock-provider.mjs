#!/usr/bin/env node
/**
 * Mock provider untuk smoke test Fase 6 (adapter & model map), Fase 7 (probe),
 * dan Fase 8 (router). Plain Node (tanpa dependency), port 8788.
 *
 * Kontrak:
 *   GET  /health                  -> 200 {"ok":true}; ?code=NNN membalas NNN;
 *                                    ?delay=MS menunda balasan (uji konkurensi)
 *   POST /v1/chat/completions     -> 200 JSON; `Authorization: Bearer code:NNN`
 *                                    membalas NNN; ?fail=429 -> 429; 401 bila
 *                                    header x-mock-ua tidak cocok MOCK_UA;
 *                                    body.stream=true -> SSE 5 chunk @200ms lalu
 *                                    data: [DONE]; field `model` di respons =
 *                                    model yang diterima di body (bukti rewrite)
 *   POST /refresh                 -> 401, atau ?code=NNN (default 401);
 *                                    ?token=NAME -> {"access_token": NAME};
 *                                    dihitung (refresh_calls)
 *   GET  /__stats                 -> counter panggilan (termasuk upstream_calls
 *                                    = jumlah request ke /v1/chat/completions);
 *                                    ?reset=1 menolkan
 *   header x-mock-pad: N          -> isi content respons non-stream = pong + N 'p'
 *                                    (uji batas cache 256 KB)
 *   header x-mock-ua diharapkan = process.env.MOCK_UA ?? 'mock/1'
 */
import { createServer } from 'node:http';
import { createHmac, timingSafeEqual } from 'node:crypto';

const PORT = Number(process.env.MOCK_PORT ?? 8788);
const HOST = process.env.MOCK_HOST ?? '127.0.0.1';
const EXPECTED_UA = process.env.MOCK_UA ?? 'mock/1';
const HOOK_SECRET = 's3cret-webhook-01';

const stats = {
  health_calls: 0,
  refresh_calls: 0,
  chat_calls: 0,
  upstream_calls: 0,
  chat_inflight: 0,
  max_chat_inflight: 0,
  last_chat_model: null,
  last_chat_authorization: null,
  health_inflight: 0,
  max_health_inflight: 0,
  telegram_calls: 0,
  telegram_fail_calls: 0,
  telegram_fail: false,
  telegram_payloads: [],
  // Fase 21 (M20): webhook receiver.
  hook_calls: 0,
  hook_ok: 0,
  hook_bad_sig: 0,
  hook_bad_ts: 0,
  hook_fail_calls: 0,
  hook_fail_remaining: 0,
  hook_fail_initialized: false,
  last_hook_ts: null,
  last_hook_sig: null,
  hook_payloads: [],
  last_hook_event: null,
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', `http://${HOST}:${PORT}`);
  const send = (status, payload) => {
    res.setHeader('content-type', 'application/json');
    res.writeHead(status);
    res.end(JSON.stringify(payload));
  };

  if (req.method === 'GET' && url.pathname === '/health') {
    stats.health_calls += 1;
    stats.health_inflight += 1;
    stats.max_health_inflight = Math.max(stats.max_health_inflight, stats.health_inflight);
    const rawCode = url.searchParams.get('code');
    const code = rawCode && /^\d{3}$/.test(rawCode) ? Number(rawCode) : 200;
    const delay = Number(url.searchParams.get('delay') ?? 0);
    const release = () => {
      stats.health_inflight -= 1;
      send(code, code >= 200 && code < 300 ? { ok: true } : { error: { message: `mock health ${code}` } });
    };
    if (delay > 0) setTimeout(release, delay);
    else release();
    return;
  }

  if (req.method === 'GET' && url.pathname === '/__stats') {
    if (url.searchParams.get('reset') === '1') {
      stats.health_calls = 0;
      stats.refresh_calls = 0;
      stats.chat_calls = 0;
      stats.upstream_calls = 0;
      stats.chat_inflight = 0;
      stats.max_chat_inflight = 0;
      stats.last_chat_model = null;
      stats.last_chat_authorization = null;
      stats.health_inflight = 0;
      stats.max_health_inflight = 0;
      stats.telegram_calls = 0;
      stats.telegram_fail_calls = 0;
      stats.telegram_fail = false;
      stats.telegram_payloads = [];
      stats.hook_calls = 0;
      stats.hook_ok = 0;
      stats.hook_bad_sig = 0;
      stats.hook_bad_ts = 0;
      stats.hook_fail_calls = 0;
      stats.hook_fail_remaining = 0;
      stats.hook_fail_initialized = false;
      stats.hook_payloads = [];
      stats.last_hook_event = null;
      stats.last_hook_ts = null;
      stats.last_hook_sig = null;
    }
    send(200, { ...stats });
    return;
  }

  // Fase 16: kontrol kegagalan Telegram (POST /__telegram_fail {fail:boolean}).
  if (req.method === 'POST' && url.pathname === '/__telegram_fail') {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let payload = {};
      try {
        payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        payload = {};
      }
      stats.telegram_fail = payload.fail === true;
      send(200, { telegram_fail: stats.telegram_fail });
    });
    return;
  }

  // Fase 16: mock Telegram Bot API — POST /telegram (atau .../sendMessage).
  if (req.method === 'POST' && (url.pathname === '/telegram' || url.pathname.endsWith('/sendMessage'))) {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      stats.telegram_calls += 1;
      let payload = {};
      try {
        payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        payload = {};
      }
      stats.telegram_payloads.push(payload);
      if (stats.telegram_payloads.length > 100) stats.telegram_payloads.shift();
      if (stats.telegram_fail) {
        stats.telegram_fail_calls += 1;
        send(500, { ok: false, description: 'mock telegram failure' });
        return;
      }
      send(200, { ok: true, result: { message_id: stats.telegram_calls } });
    });
    return;
  }

  // Fase 21 (M20): receiver webhook.
  //   POST /__hook      -> verifikasi x-ts (±300s) + x-sig (HMAC hex secret "s3cret-webhook-01")
  //                        atas `${x-ts}.${rawBody}`; 200 valid / 401 tidak.
  //   POST /__hook_fail -> ?n=5 memaksa n kegagalan (500) lalu sukses.
  if (req.method === 'POST' && (url.pathname === '/__hook' || url.pathname === '/__hook_fail')) {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      stats.hook_calls += 1;
      if (url.pathname === '/__hook_fail') {
        if (!stats.hook_fail_initialized) {
          const nRaw = url.searchParams.get('n');
          const n = nRaw !== null && Number.isFinite(Number(nRaw)) ? Number(nRaw) : 5;
          stats.hook_fail_remaining = Math.max(0, Math.trunc(n));
          stats.hook_fail_initialized = true;
        }
        if (stats.hook_fail_remaining > 0) {
          stats.hook_fail_remaining -= 1;
          stats.hook_fail_calls += 1;
          send(500, { ok: false, error: 'mock hook failure' });
          return;
        }
      }
      const tsRaw = req.headers['x-ts'];
      const sigRaw = req.headers['x-sig'];
      const now = Math.floor(Date.now() / 1000);
      const ts = typeof tsRaw === 'string' ? Number(tsRaw) : NaN;
      if (!Number.isFinite(ts) || Math.abs(now - ts) > 300) {
        stats.hook_bad_ts += 1;
        send(401, { ok: false, error: 'bad_ts' });
        return;
      }
      const expected = createHmac('sha256', HOOK_SECRET).update(`${String(tsRaw)}.${rawBody}`).digest('hex');
      const gotBuf = Buffer.from(typeof sigRaw === 'string' ? sigRaw.trim().toLowerCase() : '', 'utf8');
      const expBuf = Buffer.from(expected, 'utf8');
      const valid = gotBuf.length === expBuf.length && timingSafeEqual(gotBuf, expBuf);
      if (!valid) {
        stats.hook_bad_sig += 1;
        send(401, { ok: false, error: 'bad_sig' });
        return;
      }
      let payload = {};
      try {
        payload = JSON.parse(rawBody || '{}');
      } catch {
        payload = {};
      }
      stats.hook_ok += 1;
      stats.hook_payloads.push(payload);
      if (stats.hook_payloads.length > 100) stats.hook_payloads.shift();
      stats.last_hook_event = typeof payload.event === 'string' ? payload.event : null;
      stats.last_hook_ts = ts;
      stats.last_hook_sig = typeof sigRaw === 'string' ? sigRaw.trim().toLowerCase() : null;
      send(200, { ok: true, event: stats.last_hook_event });
    });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      stats.chat_calls += 1;
      stats.upstream_calls += 1;
      let payload = {};
      try {
        payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        payload = {};
      }
      const modelReceived = typeof payload.model === 'string' ? payload.model : null;
      stats.last_chat_model = modelReceived;
      stats.last_chat_authorization = req.headers.authorization ?? null;

      // 1) ?fail=429 selalu menang (kompatibilitas F6)
      if (url.searchParams.get('fail') === '429') {
        send(429, { error: { message: 'mock rate limited' } });
        return;
      }
      // 2) Bearer code:NNN[;delay=MS][;ecode=KODE] -> balas NNN
      //    (delay opsional untuk uji timeout; ecode untuk menguji kode error upstream;
      //    ecode=ip_access_denied meniru pesan allowlist IP TokenRouter)
      const auth = req.headers.authorization ?? '';
      const match = /^Bearer code:(\d{3})(.*)$/i.exec(auth);
      const authParams = new URLSearchParams(
        match && match[2] ? match[2].replace(/^;/, '').replace(/;/g, '&') : '',
      );
      const authDelay = Number(authParams.get('delay') ?? 0) || 0;
      if (match) {
        const code = Number(match[1]);
        const ecode = authParams.get('ecode');
        if (code >= 400) {
          const message =
            ecode === 'ip_access_denied'
              ? `IP access denied. The allowlist check used 2a06:98c0:3600::103 (IPv6). Check the allowed IP addresses for this API key. (mock ${code})`
              : ecode
                ? `mock auth code ${code} (${ecode})`
                : `mock auth code ${code}`;
          send(code, {
            error: {
              message,
              code: ecode ?? code,
            },
          });
          return;
        }
      }
      // 3) UA check (F6)
      if (req.headers['x-mock-ua'] !== EXPECTED_UA) {
        send(401, { error: { message: 'mock ua mismatch' } });
        return;
      }

      const stream = payload.stream === true;
      if (stream) {
        stats.chat_inflight += 1;
        stats.max_chat_inflight = Math.max(stats.max_chat_inflight, stats.chat_inflight);
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        let i = 0;
        let counted = true;
        const done = () => {
          if (counted) {
            counted = false;
            stats.chat_inflight = Math.max(0, stats.chat_inflight - 1);
          }
        };
        res.on('close', done);
        const tick = () => {
          if (res.destroyed || res.writableEnded) {
            done();
            return;
          }
          if (i < 5) {
            const chunk = {
              id: 'chatcmpl-mock',
              object: 'chat.completion.chunk',
              model: modelReceived,
              choices: [{ index: 0, delta: { content: `chunk-${i + 1}` }, finish_reason: null }],
            };
            res.write(`data: ${JSON.stringify(chunk)}\n\n`);
            i += 1;
            setTimeout(tick, 200);
          } else {
            res.write('data: [DONE]\n\n');
            res.end();
            done();
          }
        };
        tick();
        return;
      }

      const delay = Number(url.searchParams.get('delay') ?? 0) || authDelay;
      const rawPad = Number(req.headers['x-mock-pad'] ?? 0);
      const pad = Number.isFinite(rawPad) && rawPad > 0 ? Math.min(Math.trunc(rawPad), 400_000) : 0;
      const finish = () => {
        send(200, {
          id: 'chatcmpl-mock',
          object: 'chat.completion',
          model: modelReceived,
          choices: [{ index: 0, message: { role: 'assistant', content: `pong${'p'.repeat(pad)}` }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        });
      };
      if (delay > 0) {
        stats.chat_inflight += 1;
        stats.max_chat_inflight = Math.max(stats.max_chat_inflight, stats.chat_inflight);
        let counted = true;
        const done = () => {
          if (counted) {
            counted = false;
            stats.chat_inflight = Math.max(0, stats.chat_inflight - 1);
          }
        };
        res.on('close', done);
        setTimeout(() => {
          done();
          finish();
        }, delay);
      } else {
        finish();
      }
    });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/refresh') {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      stats.refresh_calls += 1;
      const rawCode = url.searchParams.get('code');
      const code = rawCode && /^\d{3}$/.test(rawCode) ? Number(rawCode) : 401;
      if (code < 200 || code >= 300) {
        send(code, { error: { message: `mock refresh ${code}` } });
        return;
      }
      const token = url.searchParams.get('token') ?? 'mock-refreshed-token';
      send(code, { access_token: token, token_type: 'bearer' });
    });
    return;
  }

  send(404, { error: { message: 'not found' } });
});

server.listen(PORT, HOST, () => {
  console.log(`[mock-provider] listening http://${HOST}:${PORT} MOCK_UA=${EXPECTED_UA}`);
});
