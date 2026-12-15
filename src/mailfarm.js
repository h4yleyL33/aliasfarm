import { cfg, requireMailfarm, sleep } from './config.js';
import { extractLink, extractOtp, normalizeOtpBody } from './otp.js';

function auth() {
  requireMailfarm();
  return {
    authorization: `Bearer ${cfg.inboxToken}`,
    'content-type': 'application/json',
  };
}

async function call(path, { method = 'GET', body = null } = {}) {
  const res = await fetch(`${cfg.mailfarmUrl}${path}`, {
    method,
    headers: auth(),
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    const err = new Error(`mailfarm ${method} ${path} -> ${res.status} ${text.slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

export async function health() {
  const res = await fetch(`${cfg.mailfarmUrl}/health`);
  return { ok: res.ok, status: res.status };
}

export async function newAlias({ prefix = '', tag = '', ttl = null } = {}) {
  const params = new URLSearchParams();
  if (prefix) params.set('prefix', prefix);
  if (tag) params.set('tag', tag);
  if (ttl) params.set('ttl', String(ttl));
  const qs = params.toString();
  const data = await call(`/new${qs ? `?${qs}` : ''}`, { method: 'POST' });
  return data.alias;
}

export async function bulkAliases({ count, prefix = '', tag = '', ttl = null }) {
  const data = await call('/bulk', { method: 'POST', body: { count, prefix, tag, ttl } });
  return data.aliases;
}

export async function listAliases({ tag = null, limit = 100, cursor = null } = {}) {
  const params = new URLSearchParams({ limit: String(limit) });
  if (tag) params.set('tag', tag);
  if (cursor) params.set('cursor', cursor);
  return call(`/aliases?${params.toString()}`);
}

export async function deleteAlias(alias) {
  return call(`/alias/${encodeURIComponent(alias)}`, { method: 'DELETE' });
}

export async function inbox(alias, { limit = 20, cursor = null } = {}) {
  const params = new URLSearchParams({ limit: String(limit) });
  if (cursor) params.set('cursor', cursor);
  return call(`/inbox/${encodeURIComponent(alias)}?${params.toString()}`);
}

export async function getMessage(id) {
  return call(`/message/${encodeURIComponent(id)}`);
}

/**
 * Tunggu email yang masuk untuk satu alias, lalu kembalikan { code, link, message }.
 * `since` (ms) membatasi supaya email lama tidak ikut terbaca.
 */
export async function waitForEmail(
  alias,
  { since = Date.now() - 5_000, timeoutMs = 180_000, preferLink = false, pollMs = 2_500 } = {},
) {
  const deadline = Date.now() + timeoutMs;
  let seen = new Set();

  while (Date.now() < deadline) {
    let list = null;
    try {
      list = await inbox(alias, { limit: 10 });
    } catch (error) {
      if (error.status === 401) throw error;
      await sleep(pollMs);
      continue;
    }
    for (const msg of list.messages ?? []) {
      if (msg.received_at < since || seen.has(msg.id)) continue;
      const detail = await getMessage(msg.id).catch(() => null);
      if (!detail?.message) continue;
      seen.add(msg.id);
      const { subject, body } = detail.message;
      const text = normalizeOtpBody(subject, body);
      const code = extractOtp(text);
      const link = extractLink(text);
      if (preferLink ? link : code || link) {
        return { code, link, subject, body, messageId: msg.id, receivedAt: msg.received_at };
      }
    }
    await sleep(pollMs);
  }
  return null;
}

export async function purgeAlias(alias) {
  if (!alias) return { skipped: true };
  try {
    return await deleteAlias(alias);
  } catch (error) {
    return { error: String(error?.message ?? error) };
  }
}
