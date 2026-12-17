#!/usr/bin/env node
/**
 * Mock provider untuk smoke test Fase 6 (adapter & model map).
 * Plain Node (tanpa dependency), port 8788.
 *
 * Kontrak:
 *   GET  /health                  -> 200 {"ok":true}
 *   POST /v1/chat/completions     -> 200 JSON tetap; 401 bila header x-mock-ua
 *                                    tidak cocok dengan MOCK_UA; 429 bila ?fail=429
 *   header x-mock-ua diharapkan = process.env.MOCK_UA ?? 'mock/1'
 */
import { createServer } from 'node:http';

const PORT = Number(process.env.MOCK_PORT ?? 8788);
const HOST = process.env.MOCK_HOST ?? '127.0.0.1';
const EXPECTED_UA = process.env.MOCK_UA ?? 'mock/1';

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', `http://${HOST}:${PORT}`);
  res.setHeader('content-type', 'application/json');

  if (req.method === 'GET' && url.pathname === '/health') {
    res.writeHead(200);
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (url.searchParams.get('fail') === '429') {
        res.writeHead(429);
        res.end(JSON.stringify({ error: { message: 'mock rate limited' } }));
        return;
      }
      if (req.headers['x-mock-ua'] !== EXPECTED_UA) {
        res.writeHead(401);
        res.end(JSON.stringify({ error: { message: 'mock ua mismatch' } }));
        return;
      }
      res.writeHead(200);
      res.end(
        JSON.stringify({
          id: 'chatcmpl-mock',
          object: 'chat.completion',
          model: 'mock-1',
          choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
    });
    return;
  }

  res.writeHead(404);
  res.end(JSON.stringify({ error: { message: 'not found' } }));
});

server.listen(PORT, HOST, () => {
  console.log(`[mock-provider] listening http://${HOST}:${PORT} MOCK_UA=${EXPECTED_UA}`);
});
