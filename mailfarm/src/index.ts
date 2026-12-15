/**
 * mailfarm — alias email sekali pakai untuk satu pengguna.
 * Semua query D1 lewat prepared statement + bind().
 */

export interface Env {
  DB: D1Database;
  INBOX_TOKEN: string;
  MAIL_DOMAIN: string;
  FORWARD_TO?: string;
}

const RANDOM_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
const MAX_BULK = 100;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const MAX_PREFIX = 20;
const MAX_TAG = 40;
const MAX_NOTE = 500;

class DbError extends Error {
  constructor() {
    super("db_error");
    this.name = "DbError";
  }
}

/* ---------- util ---------- */

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

// Perbandingan constant-time: XOR per byte, panjang ikut dibandingkan.
function timingSafeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const left = enc.encode(a);
  const right = enc.encode(b);
  let diff = left.length ^ right.length;
  const len = Math.max(left.length, right.length);
  for (let i = 0; i < len; i++) {
    diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  }
  return diff === 0;
}

function isAuthorized(request: Request, token: string | undefined): boolean {
  const header = request.headers.get("authorization");
  if (!header) return false;
  const scheme = "bearer ";
  if (header.slice(0, scheme.length).toLowerCase() !== scheme) return false;
  const provided = header.slice(scheme.length).trim();
  return timingSafeEqual(provided, token ?? "");
}

// 10 karakter dari crypto.getRandomValues, tanpa bias modulo.
function randomToken(length = 10): string {
  let out = "";
  const buffer = new Uint8Array(length * 2);
  while (out.length < length) {
    crypto.getRandomValues(buffer);
    for (let i = 0; i < buffer.length; i++) {
      if (out.length >= length) break;
      const byte = buffer[i] as number;
      // 252 = 7 * 36, sisa byte dibuang supaya distribusi rata
      if (byte < 252) out += RANDOM_ALPHABET[byte % RANDOM_ALPHABET.length];
    }
  }
  return out;
}

function sanitizePrefix(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, MAX_PREFIX)
    .replace(/^-+|-+$/g, "");
}

function normalizeOptional(raw: string | null | undefined, max: number): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, max);
}

function parseLimit(raw: string | null): number {
  if (!raw) return DEFAULT_LIMIT;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_LIMIT;
  return Math.min(parsed, MAX_LIMIT);
}

function parseTtl(raw: string | null): number | null {
  if (!raw) return null;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return parsed;
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function encodeCursor(timestamp: number, id: string): string {
  const raw = `${timestamp}:${id}`;
  return btoa(raw).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeCursor(raw: string | null): { timestamp: number; id: string } | null {
  if (!raw) return null;
  try {
    const padded = raw.replace(/-/g, "+").replace(/_/g, "/");
    const decoded = atob(padded);
    const split = decoded.indexOf(":");
    if (split < 1) return null;
    const timestamp = Number(decoded.slice(0, split));
    const id = decoded.slice(split + 1);
    if (!Number.isFinite(timestamp) || !id) return null;
    return { timestamp, id };
  } catch {
    return null;
  }
}

/* ---------- D1 wrapper ---------- */

async function dbAll<T>(stmt: D1PreparedStatement): Promise<T[]> {
  try {
    const result = await stmt.all<T>();
    return (result.results ?? []) as T[];
  } catch (error) {
    console.error("d1_all_failed", error);
    throw new DbError();
  }
}

async function dbFirst<T>(stmt: D1PreparedStatement): Promise<T | null> {
  try {
    return ((await stmt.first<T>()) ?? null) as T | null;
  } catch (error) {
    console.error("d1_first_failed", error);
    throw new DbError();
  }
}

async function dbRun(stmt: D1PreparedStatement): Promise<number> {
  try {
    const result = await stmt.run();
    return result.meta.changes ?? 0;
  } catch (error) {
    console.error("d1_run_failed", error);
    throw new DbError();
  }
}

/* ---------- tipe baris ---------- */

interface AliasRow {
  alias: string;
  tag: string | null;
  note: string | null;
  created_at: number;
  expires_at: number | null;
  message_count: number;
}

interface MessageRow {
  id: string;
  alias: string;
  from_addr: string;
  to_addr: string;
  subject: string | null;
  body: string | null;
  received_at: number;
}

/* ---------- alias ---------- */

async function createAlias(
  env: Env,
  prefix: string,
  tag: string | null,
  ttl: number | null,
): Promise<string> {
  const now = Date.now();
  const expiresAt = ttl ? now + ttl * 1000 : null;

  for (let attempt = 0; attempt < 6; attempt++) {
    const suffix = randomToken(10);
    const local = prefix ? `${prefix}-${suffix}` : suffix;
    const alias = `${local}@${env.MAIL_DOMAIN}`;
    try {
      await env.DB
        .prepare(
          "INSERT INTO aliases (alias, tag, note, created_at, expires_at) VALUES (?, ?, NULL, ?, ?)",
        )
        .bind(alias, tag, now, expiresAt)
        .run();
      return alias;
    } catch (error) {
      // Tabrakan primary key -> coba suffix lain.
      if (attempt === 5) {
        console.error("d1_insert_alias_failed", error);
        throw new DbError();
      }
    }
  }
  throw new DbError();
}

async function handleNew(url: URL, env: Env): Promise<Response> {
  const prefix = sanitizePrefix(url.searchParams.get("prefix") ?? "");
  const tag = normalizeOptional(url.searchParams.get("tag"), MAX_TAG);
  const ttl = parseTtl(url.searchParams.get("ttl"));
  const alias = await createAlias(env, prefix, tag, ttl);
  return json({ alias }, 201);
}

async function handleBulk(request: Request, env: Env): Promise<Response> {
  let body: { count?: unknown; prefix?: unknown; tag?: unknown; ttl?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return json({ error: "invalid_body" }, 400);
  }

  const countRaw = Number(body.count);
  if (!Number.isFinite(countRaw) || Math.floor(countRaw) < 1) {
    return json({ error: "invalid_count" }, 400);
  }
  const count = Math.min(Math.floor(countRaw), MAX_BULK);

  const prefix = sanitizePrefix(typeof body.prefix === "string" ? body.prefix : "");
  const tag = normalizeOptional(typeof body.tag === "string" ? body.tag : null, MAX_TAG);
  const ttl = Number.isFinite(Number(body.ttl)) && Number(body.ttl) > 0
    ? Math.floor(Number(body.ttl))
    : null;

  const aliases: string[] = [];
  for (let i = 0; i < count; i++) {
    aliases.push(await createAlias(env, prefix, tag, ttl));
  }
  return json({ aliases }, 201);
}

async function handleListAliases(url: URL, env: Env): Promise<Response> {
  const tag = url.searchParams.get("tag");
  const limit = parseLimit(url.searchParams.get("limit"));
  const cursor = decodeCursor(url.searchParams.get("cursor"));

  const clauses: string[] = [];
  const binds: unknown[] = [];

  if (tag) {
    clauses.push("a.tag = ?");
    binds.push(tag);
  }
  if (cursor) {
    clauses.push("(a.created_at < ? OR (a.created_at = ? AND a.alias < ?))");
    binds.push(cursor.timestamp, cursor.timestamp, cursor.id);
  }

  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const sql = `
    SELECT a.alias, a.tag, a.note, a.created_at, a.expires_at,
           (SELECT COUNT(*) FROM messages m WHERE m.alias = a.alias) AS message_count
    FROM aliases a
    ${where}
    ORDER BY a.created_at DESC, a.alias DESC
    LIMIT ?
  `;

  const rows = await dbAll<AliasRow>(env.DB.prepare(sql).bind(...binds, limit + 1));
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1];

  return json({
    aliases: page,
    next_cursor: hasMore && last ? encodeCursor(last.created_at, last.alias) : null,
  });
}

async function handlePatchAlias(request: Request, alias: string, env: Env): Promise<Response> {
  let body: { tag?: unknown; note?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return json({ error: "invalid_body" }, 400);
  }

  const sets: string[] = [];
  const binds: unknown[] = [];

  if (Object.prototype.hasOwnProperty.call(body, "tag")) {
    sets.push("tag = ?");
    binds.push(typeof body.tag === "string" ? normalizeOptional(body.tag, MAX_TAG) : null);
  }
  if (Object.prototype.hasOwnProperty.call(body, "note")) {
    sets.push("note = ?");
    binds.push(typeof body.note === "string" ? normalizeOptional(body.note, MAX_NOTE) : null);
  }

  if (!sets.length) return json({ error: "nothing_to_update" }, 400);

  const changes = await dbRun(
    env.DB.prepare(`UPDATE aliases SET ${sets.join(", ")} WHERE alias = ?`).bind(...binds, alias),
  );
  if (changes === 0) return json({ error: "not_found" }, 404);

  const updated = await dbFirst<AliasRow>(
    env.DB
      .prepare(
        "SELECT alias, tag, note, created_at, expires_at FROM aliases WHERE alias = ?",
      )
      .bind(alias),
  );
  return json({ alias: updated });
}

async function handleDeleteAlias(alias: string, env: Env): Promise<Response> {
  const existing = await dbFirst<{ alias: string }>(
    env.DB.prepare("SELECT alias FROM aliases WHERE alias = ?").bind(alias),
  );
  if (!existing) return json({ error: "not_found" }, 404);

  const removedMessages = await dbRun(
    env.DB.prepare("DELETE FROM messages WHERE alias = ?").bind(alias),
  );
  await dbRun(env.DB.prepare("DELETE FROM aliases WHERE alias = ?").bind(alias));

  return json({ ok: true, deleted_messages: removedMessages });
}

/* ---------- pesan ---------- */

async function handleInbox(url: URL, alias: string, env: Env): Promise<Response> {
  const limit = parseLimit(url.searchParams.get("limit"));
  const cursor = decodeCursor(url.searchParams.get("cursor"));

  const clauses = ["alias = ?"];
  const binds: unknown[] = [alias];

  if (cursor) {
    clauses.push("(received_at < ? OR (received_at = ? AND id < ?))");
    binds.push(cursor.timestamp, cursor.timestamp, cursor.id);
  }

  const sql = `
    SELECT id, from_addr, subject, received_at
    FROM messages
    WHERE ${clauses.join(" AND ")}
    ORDER BY received_at DESC, id DESC
    LIMIT ?
  `;

  const rows = await dbAll<Pick<MessageRow, "id" | "from_addr" | "subject" | "received_at">>(
    env.DB.prepare(sql).bind(...binds, limit + 1),
  );
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1];

  return json({
    alias,
    messages: page,
    next_cursor: hasMore && last ? encodeCursor(last.received_at, last.id) : null,
  });
}

/* ---------- ekstraksi OTP & long-poll ---------- */

const OTP_PATTERNS: RegExp[] = [
  /(?:code|otp|kode|verification|verifikasi|pin)[^0-9A-Za-z]{0,15}([0-9]{4,8})/i,
  /(?:code|otp|kode|verification|verifikasi|pin)[^0-9A-Za-z]{0,15}([A-Z0-9]{4,8})\b/,
  /\b([0-9]{6})\b/,
  /\b([0-9]{4,5})\b/,
];

const LINK_PATTERN =
  /(https?:\/\/[^\s"'<>)]*(?:verif|confirm|activate|magic|auth|token|signup|sign-in)[^\s"'<>)]*)/i;

const LINK_NOISE = /(unsubscribe|privacy|terms|twitter|facebook|instagram|linkedin|app store|google play)/i;

function plainText(raw: string): string {
  return raw
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;|&#160;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");
}

function extractOtp(text: string): string | null {
  const cleaned = plainText(text);
  for (const pattern of OTP_PATTERNS) {
    const hit = cleaned.match(pattern);
    if (hit?.[1]) return hit[1];
  }
  return null;
}

function extractLink(text: string): string | null {
  const cleaned = plainText(text);
  const matches = cleaned.matchAll(new RegExp(LINK_PATTERN, "gi"));
  for (const hit of matches) {
    const url = hit[1];
    if (url && !LINK_NOISE.test(url)) return url.replace(/[.,;]+$/, "");
  }
  return null;
}

function readSince(raw: string | null): number {
  const parsed = Number.parseInt(raw ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

async function latestMatching(alias: string, since: number, env: Env): Promise<MessageRow | null> {
  return await dbFirst<MessageRow>(
    env.DB
      .prepare(
        `SELECT id, alias, from_addr, to_addr, subject, body, received_at
         FROM messages
         WHERE alias = ? AND received_at >= ?
         ORDER BY received_at DESC, id DESC
         LIMIT 1`,
      )
      .bind(alias, since),
  );
}

async function handleOtp(url: URL, alias: string, env: Env): Promise<Response> {
  const since = readSince(url.searchParams.get("since"));
  const row = await latestMatching(alias, since, env);
  if (!row) return json({ alias, pending: true });

  const text = `${row.subject ?? ""}\n${row.body ?? ""}`;
  return json({
    alias,
    pending: false,
    code: extractOtp(text),
    link: extractLink(text),
    subject: row.subject,
    received_at: row.received_at,
    message_id: row.id,
  });
}

async function handleWait(url: URL, alias: string, env: Env): Promise<Response> {
  const since = readSince(url.searchParams.get("since"));
  const requested = Number.parseInt(url.searchParams.get("timeout") ?? "20000", 10);
  const timeoutMs = Math.min(Math.max(Number.isFinite(requested) ? requested : 20000, 1000), 25000);
  const deadline = Date.now() + timeoutMs;

  do {
    const row = await latestMatching(alias, since, env);
    if (row) {
      const text = `${row.subject ?? ""}\n${row.body ?? ""}`;
      return json({
        alias,
        pending: false,
        code: extractOtp(text),
        link: extractLink(text),
        subject: row.subject,
        received_at: row.received_at,
        message_id: row.id,
      });
    }
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 1200));
  } while (Date.now() < deadline);

  return json({ alias, pending: true });
}

async function handleGetMessage(id: string, env: Env): Promise<Response> {
  const row = await dbFirst<MessageRow>(
    env.DB
      .prepare(
        "SELECT id, alias, from_addr, to_addr, subject, body, received_at FROM messages WHERE id = ?",
      )
      .bind(id),
  );
  if (!row) return json({ error: "not_found" }, 404);
  return json({ message: row });
}

async function handleDeleteMessage(id: string, env: Env): Promise<Response> {
  const changes = await dbRun(env.DB.prepare("DELETE FROM messages WHERE id = ?").bind(id));
  if (changes === 0) return json({ error: "not_found" }, 404);
  return json({ ok: true, deleted: changes });
}

/* ---------- export ---------- */

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  const text = String(value);
  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

const EXPORT_COLUMNS = [
  "kind",
  "alias",
  "tag",
  "note",
  "created_at",
  "expires_at",
  "id",
  "from_addr",
  "to_addr",
  "subject",
  "body",
  "received_at",
] as const;

async function handleExport(url: URL, env: Env): Promise<Response> {
  const format = (url.searchParams.get("format") ?? "json").toLowerCase();
  if (format !== "json" && format !== "csv") {
    return json({ error: "invalid_format" }, 400);
  }

  const aliases = await dbAll<AliasRow>(
    env.DB
      .prepare(
        "SELECT alias, tag, note, created_at, expires_at, (SELECT COUNT(*) FROM messages m WHERE m.alias = a.alias) AS message_count FROM aliases a ORDER BY created_at DESC, alias DESC",
      ),
  );
  const messages = await dbAll<MessageRow>(
    env.DB
      .prepare(
        "SELECT id, alias, from_addr, to_addr, subject, body, received_at FROM messages ORDER BY received_at DESC, id DESC",
      ),
  );

  const stamp = new Date().toISOString().slice(0, 10);

  if (format === "json") {
    return new Response(JSON.stringify({ exported_at: Date.now(), aliases, messages }, null, 2), {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "content-disposition": `attachment; filename="mailfarm-${stamp}.json"`,
        "cache-control": "no-store",
      },
    });
  }

  const lines: string[] = [EXPORT_COLUMNS.join(",")];
  for (const alias of aliases) {
    lines.push(
      [
        "alias",
        alias.alias,
        alias.tag,
        alias.note,
        alias.created_at,
        alias.expires_at,
        "",
        "",
        "",
        "",
        "",
        "",
      ].map(csvCell).join(","),
    );
  }
  for (const message of messages) {
    lines.push(
      [
        "message",
        message.alias,
        "",
        "",
        "",
        "",
        message.id,
        message.from_addr,
        message.to_addr,
        message.subject,
        message.body,
        message.received_at,
      ].map(csvCell).join(","),
    );
  }

  return new Response(`${lines.join("\r\n")}\r\n`, {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="mailfarm-${stamp}.csv"`,
      "cache-control": "no-store",
    },
  });
}

/* ---------- router ---------- */

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const method = request.method.toUpperCase();

    if (method === "GET" && path === "/health") {
      return json({ ok: true });
    }

    if (!isAuthorized(request, env.INBOX_TOKEN)) {
      return json({ error: "unauthorized" }, 401);
    }

    const segments = path.split("/").filter(Boolean);

    try {
      if (method === "POST" && segments.length === 1 && segments[0] === "new") {
        return await handleNew(url, env);
      }
      if (method === "POST" && segments.length === 1 && segments[0] === "bulk") {
        return await handleBulk(request, env);
      }
      if (method === "GET" && segments.length === 1 && segments[0] === "aliases") {
        return await handleListAliases(url, env);
      }
      if (method === "GET" && segments.length === 1 && segments[0] === "export") {
        return await handleExport(url, env);
      }
      if (segments.length === 2 && segments[0] === "inbox" && method === "GET") {
        return await handleInbox(url, decodeSegment(segments[1] as string), env);
      }
      if (segments.length === 2 && segments[0] === "wait" && method === "GET") {
        return await handleWait(url, decodeSegment(segments[1] as string).toLowerCase(), env);
      }
      if (segments.length === 2 && segments[0] === "otp" && method === "GET") {
        return await handleOtp(url, decodeSegment(segments[1] as string).toLowerCase(), env);
      }
      if (segments.length === 2 && segments[0] === "message") {
        const id = decodeSegment(segments[1] as string);
        if (method === "GET") return await handleGetMessage(id, env);
        if (method === "DELETE") return await handleDeleteMessage(id, env);
      }
      if (segments.length === 2 && segments[0] === "alias") {
        const alias = decodeSegment(segments[1] as string).toLowerCase();
        if (method === "DELETE") return await handleDeleteAlias(alias, env);
        if (method === "PATCH") return await handlePatchAlias(request, alias, env);
      }

      return json({ error: "not_found" }, 404);
    } catch (error) {
      if (error instanceof DbError) return json({ error: "db_error" }, 500);
      console.error("unhandled_error", error);
      return json({ error: "internal_error" }, 500);
    }
  },

 async email(message: ForwardableEmailMessage, env: Env): Promise<void> {
    const to = (message.to ?? "").toLowerCase();
    if (!to) {
      message.setReject("no such alias");
      return;
    }

    try {
      const alias = await dbFirst<{ alias: string; expires_at: number | null }>(
        env.DB.prepare("SELECT alias, expires_at FROM aliases WHERE alias = ?").bind(to),
      );

      if (!alias) {
        message.setReject("no such alias");
        return;
      }

      if (alias.expires_at !== null && alias.expires_at <= Date.now()) {
        message.setReject("alias expired");
        return;
      }

      const raw = await new Response(message.raw).text();
      const separator = raw.match(/\r?\n\r?\n/);
      const bodyText =
        separator && separator.index !== undefined
          ? raw.slice(separator.index + separator[0].length).trim()
          : "";

      const subject = message.headers.get("subject") ?? "(tanpa subjek)";

      await dbRun(
        env.DB
          .prepare(
            "INSERT INTO messages (id, alias, from_addr, to_addr, subject, body, received_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
          )
          .bind(
            crypto.randomUUID(),
            to,
            message.from ?? "",
            to,
            subject,
            bodyText,
            Date.now(),
          ),
      );

      // Kegagalan forward tidak boleh membatalkan penyimpanan.
      if (env.FORWARD_TO) {
        try {
          await message.forward(env.FORWARD_TO);
        } catch (error) {
          console.error("forward_failed", error);
        }
      }
    } catch (error) {
      console.error("email_handler_failed", error);
    }
  },
};