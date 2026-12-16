/**
 * Tabel `parsers`: regex OTP per provider.
 * Regex wajib valid, tepat satu capture group, panjang maksimal 200 karakter.
 * Pelanggaran regex -> 422 VALIDATION dengan detail.field = "regex".
 */
import { AppError } from '../lib/errors.js';
import { getProvider } from './providers.js';

export const PRIORITY_FIELDS = ['subject', 'body', 'any'] as const;
export type PriorityField = (typeof PRIORITY_FIELDS)[number];

export interface ParserRow {
  provider_slug: string;
  regex: string;
  priority_field: string;
  enabled: number;
}

export interface PublicParser {
  provider_slug: string;
  regex: string;
  priority_field: string;
  enabled: boolean;
}

export function toPublicParser(row: ParserRow): PublicParser {
  return {
    provider_slug: row.provider_slug,
    regex: row.regex,
    priority_field: row.priority_field,
    enabled: row.enabled === 1,
  };
}

function invalidRegex(): never {
  throw new AppError('VALIDATION', { field: 'regex' }, 422);
}

/** Validasi regex: string, 1..200 karakter, dapat dikompilasi, tepat 1 capture group. */
export function assertValidRegex(source: unknown): string {
  if (typeof source !== 'string') invalidRegex();
  if (source.length < 1 || source.length > 200) invalidRegex();
  try {
    // eslint-disable-next-line no-new
    new RegExp(source);
  } catch {
    invalidRegex();
  }
  let groups = 0;
  try {
    const probe = new RegExp(`${source}|`).exec('');
    groups = (probe?.length ?? 1) - 1;
  } catch {
    invalidRegex();
  }
  if (groups !== 1) invalidRegex();
  return source;
}

export async function listParsers(db: D1Database): Promise<ParserRow[]> {
  const { results } = await db
    .prepare('SELECT provider_slug, regex, priority_field, enabled FROM parsers ORDER BY provider_slug ASC')
    .all<ParserRow>();
  return results ?? [];
}

export async function getParser(db: D1Database, slug: string): Promise<ParserRow | null> {
  const row = await db
    .prepare('SELECT provider_slug, regex, priority_field, enabled FROM parsers WHERE provider_slug = ?')
    .bind(slug)
    .first<ParserRow>();
  return row ?? null;
}

export interface CreateParserInput {
  provider_slug: string;
  regex: unknown;
  priority_field?: PriorityField;
  enabled?: boolean;
}

export async function createParser(db: D1Database, input: CreateParserInput): Promise<ParserRow> {
  const slug = input.provider_slug.toLowerCase();
  const provider = await getProvider(db, slug);
  if (!provider) throw new AppError('VALIDATION', { field: 'provider_slug' });
  const regex = assertValidRegex(input.regex);
  const exists = await getParser(db, slug);
  if (exists) throw new AppError('CONFLICT', { field: 'provider_slug', reason: 'parser_sudah_ada' });
  await db
    .prepare('INSERT INTO parsers (provider_slug, regex, priority_field, enabled) VALUES (?, ?, ?, ?)')
    .bind(slug, regex, input.priority_field ?? 'any', input.enabled === false ? 0 : 1)
    .run();
  return (await getParser(db, slug)) as ParserRow;
}

export interface ParserPatch {
  regex?: unknown;
  priority_field?: PriorityField;
  enabled?: boolean;
}

export async function updateParser(
  db: D1Database,
  slug: string,
  patch: ParserPatch,
): Promise<ParserRow | null> {
  const existing = await getParser(db, slug);
  if (!existing) return null;
  const regex = patch.regex === undefined ? existing.regex : assertValidRegex(patch.regex);
  const priorityField = patch.priority_field ?? existing.priority_field;
  const enabled = patch.enabled === undefined ? existing.enabled : patch.enabled ? 1 : 0;
  await db
    .prepare('UPDATE parsers SET regex = ?, priority_field = ?, enabled = ? WHERE provider_slug = ?')
    .bind(regex, priorityField, enabled, slug)
    .run();
  return getParser(db, slug);
}
