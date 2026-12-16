/**
 * Parser email mentah yang cukup untuk kebutuhan OTP aliasfarm.
 *
 * Tidak menambah dependency MIME: hanya header, RFC 2047 encoded-word,
 * quoted-printable/base64, multipart, dan pembersih HTML sederhana.
 * Semua byte diproses sebagai "binary string" lalu didekode UTF-8 pada
 * bagian yang memang teks supaya byte non-ASCII tidak rusak sebelum waktunya.
 */

export interface ParsedEmail {
  subject: string;
  text: string;
  raw: string;
}

function bytesToBinary(bytes: Uint8Array): string {
  let out = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    out += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return out;
}

function binaryToBytes(bin: string): Uint8Array {
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i) & 0xff;
  return out;
}

function decodeUtf8(bin: string): string {
  return new TextDecoder('utf-8', { fatal: false, ignoreBOM: false }).decode(binaryToBytes(bin));
}

function decodeBase64Binary(payload: string): string {
  const clean = payload.replace(/\s+/g, '');
  try {
    return atob(clean);
  } catch {
    return '';
  }
}

function decodeQuotedPrintableBinary(bin: string): string {
  const noSoft = bin.replace(/=\r?\n/g, '');
  let out = '';
  for (let i = 0; i < noSoft.length; i += 1) {
    const ch = noSoft[i];
    if (ch === '=' && /^[0-9A-Fa-f]{2}$/.test(noSoft.slice(i + 1, i + 3))) {
      out += String.fromCharCode(parseInt(noSoft.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      out += ch;
    }
  }
  return out;
}

function decodeEncodedWord(charset: string, encoding: string, payload: string): string {
  let bin: string;
  if (encoding.toLowerCase() === 'b') {
    bin = decodeBase64Binary(payload);
  } else {
    const q = payload.replace(/_/g, ' ');
    bin = '';
    for (let i = 0; i < q.length; i += 1) {
      if (q[i] === '=' && /^[0-9A-Fa-f]{2}$/.test(q.slice(i + 1, i + 3))) {
        bin += String.fromCharCode(parseInt(q.slice(i + 1, i + 3), 16));
        i += 2;
      } else {
        bin += q[i];
      }
    }
  }
  const cs = charset.toLowerCase();
  if (cs.includes('iso-8859-1') || cs.includes('latin1')) {
    let out = '';
    for (let i = 0; i < bin.length; i += 1) out += String.fromCharCode(bin.charCodeAt(i) & 0xff);
    return out;
  }
  return decodeUtf8(bin);
}

function decodeHeaderValue(rawBin: string): string {
  const re = /=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g;
  let out = '';
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(rawBin)) !== null) {
    out += decodeUtf8(rawBin.slice(last, match.index));
    out += decodeEncodedWord(match[1], match[2], match[3]);
    last = re.lastIndex;
  }
  out += decodeUtf8(rawBin.slice(last));
  return out.replace(/\u0000/g, '');
}

function splitHeadersBody(rawBin: string): { headers: string; body: string } {
  const crlf = rawBin.indexOf('\r\n\r\n');
  if (crlf >= 0) return { headers: rawBin.slice(0, crlf), body: rawBin.slice(crlf + 4) };
  const lf = rawBin.indexOf('\n\n');
  if (lf >= 0) return { headers: rawBin.slice(0, lf), body: rawBin.slice(lf + 2) };
  const only = rawBin.indexOf('\r\n');
  if (only === 0) return { headers: '', body: rawBin.slice(2) };
  return { headers: rawBin, body: '' };
}

function parseHeaders(headerBin: string): Map<string, string> {
  const unfolded = headerBin.replace(/\r?\n[ \t]+/g, ' ');
  const map = new Map<string, string>();
  for (const line of unfolded.split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    if (!map.has(key)) map.set(key, line.slice(colon + 1).trim());
  }
  return map;
}

function headerParam(value: string, name: string): string | null {
  const re = new RegExp(`(?:^|;)\\s*${name}\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))`, 'i');
  const m = re.exec(value);
  if (!m) return null;
  return m[1] ?? m[2] ?? null;
}

function decodeEntities(input: string): string {
  return input
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, code: string) => {
      const n = Number(code);
      return Number.isFinite(n) ? String.fromCodePoint(n) : '';
    });
}

function stripHtml(html: string): string {
  return decodeEntities(
    html
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/p>/gi, '\n')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function decodeTransfer(bodyBin: string, encoding: string): string {
  const enc = encoding.trim().toLowerCase();
  if (enc === 'base64') return decodeBase64Binary(bodyBin);
  if (enc === 'quoted-printable') return decodeQuotedPrintableBinary(bodyBin);
  return bodyBin;
}

interface PartTexts {
  plain: string[];
  html: string[];
}

function walkPart(headerBin: string, bodyBin: string, out: PartTexts): void {
  const headers = parseHeaders(headerBin);
  const contentType = headers.get('content-type') ?? 'text/plain; charset=utf-8';
  const type = contentType.split(';')[0].trim().toLowerCase();
  const boundary = headerParam(contentType, 'boundary');

  if (type.startsWith('multipart/') && boundary) {
    const marker = `--${boundary}`;
    const pieces = bodyBin.split(marker);
    for (let i = 1; i < pieces.length; i += 1) {
      let piece = pieces[i];
      if (piece.startsWith('--')) break;
      piece = piece.replace(/^\r?\n/, '');
      piece = piece.replace(/\r?\n$/, '');
      const split = splitHeadersBody(piece);
      walkPart(split.headers, split.body, out);
    }
    return;
  }

  const decoded = decodeTransfer(bodyBin, headers.get('content-transfer-encoding') ?? '');
  const text = decodeUtf8(decoded);
  if (type === 'text/html') out.html.push(text);
  else if (type.startsWith('text/') || type === '') out.plain.push(text);
}

export function parseEmailRaw(rawBytes: Uint8Array): ParsedEmail {
  const rawBin = bytesToBinary(rawBytes);
  const { headers: headerBin, body: bodyBin } = splitHeadersBody(rawBin);
  const headers = parseHeaders(headerBin);
  const subjectRaw = headers.get('subject') ?? '';
  const subject = decodeHeaderValue(subjectRaw).replace(/\s+/g, ' ').trim();

  const texts: PartTexts = { plain: [], html: [] };
  walkPart(headerBin, bodyBin, texts);
  let text = '';
  if (texts.plain.length > 0) {
    text = texts.plain.join('\n');
  } else if (texts.html.length > 0) {
    text = texts.html.map((part) => stripHtml(part)).join('\n');
  }
  text = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  const raw = decodeUtf8(rawBin);
  return { subject, text, raw };
}
