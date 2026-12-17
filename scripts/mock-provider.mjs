#!/usr/bin/env node
/**
 * Mock provider untuk smoke test Fase 6 (adapter & model map) dan Fase 7 (probe).
 * Plain Node (tanpa dependency), port 8788.
 *
 * Kontrak:
 *   GET  /health                  -> 200 {"ok":true}; ?code=NNN membalas kode NNN;
 *                                    ?delay=MS menunda balasan (uji konkurensi)
 *   POST /v1/chat/completions     -> 200 JSON tetap; 401 bila header x-mock-ua
 *                                    tidak cocok dengan MOCK_UA; 429 bila ?fail=429
 *   POST /refresh                 -> 401 (refresh selalu gagal di mock); dihitung
 *   GET  /__stats                 -> counter panggilan (health, refresh, chat,
 *                                    max_health_inflight); ?reset=1 menolkan
 *   header x-mock-ua diharapkan = process.env.MOCK_UA ?? 'mock/1'
 */
import { createServer } from 'node:http';

const PORT = Number(process.env.MOCK_PORT ?? 8788);
const HOST = process.env.MOCK_HOST ?? '127.0.0.1';
const EXPECTED_UA = process.env.MOCK_UA ?? 'mock/1';

const stats = {
  health_calls: 0,
  refresh_calls: 0,
  chat_calls: 0,
  health_inflight: 0,
  max_health_inflight: 0,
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
      stats.health_inflight = 0;
      stats.max_health_inflight = 0;
    }
    send(200, { ...stats });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      stats.chat_calls += 1;
      if (url.searchParams.get('fail') === '429') {
        send(429, { error: { message: 'mock rate limited' } });
        return;
      }
      if (req.headers['x-mock-ua'] !== EXPECTED_UA) {
        send(401, { error: { message: 'mock ua mismatch' } });
        return;
      }
      send(200, {
        id: 'chatcmpl-mock',
        object: 'chat.completion',
        model: 'mock-1',
        choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
    });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/refresh') {
    req.resume();
    req.on('end', () => {
      stats.refresh_calls += 1;
      send(401, { error: { message: 'mock refresh rejected' } });
    });
    return;
  }

  send(404, { error: { message: 'not found' } });
});

server.listen(PORT, HOST, () => {
  console.log(`[mock-provider] listening http://${HOST}:${PORT} MOCK_UA=${EXPECTED_UA}`);
});
