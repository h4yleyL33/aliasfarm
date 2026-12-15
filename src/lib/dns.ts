/**
 * Pemeriksaan MX lewat DNS-over-HTTPS (RFC 8484 bentuk JSON).
 *
 * Dipakai Fase 3 untuk memutuskan `domains.mx_ok` sebelum domain dipakai
 * membuat alias. Dua penyedia dipakai berurutan supaya satu titik gangguan
 * tidak membuat domain tampak mati:
 *   1. https://cloudflare-dns.com/dns-query  (header accept: application/dns-json)
 *   2. https://dns.google/resolve            (query ?name=&type=MX)
 *
 * Keduanya adalah API publik yang terdokumentasi, bukan URL tebakan. Kalau
 * keduanya gagal ( jaringan/HTTP/timeout ), hasilnya `ALL_FAILED` — bukan
 * "domain tidak punya MX".
 */
import { AppError } from './errors.js';

export interface MxLookup {
  /** Status RCODE DNS: 0 = NOERROR, 3 = NXDOMAIN. */
  dns_status: number;
  /** Data record MX apa adanya (mis. "10 mx.example.com."), urut preferensi. */
  records: string[];
  /** Penyedia yang menjawab, untuk jejak di respons admin. */
  source: 'cloudflare' | 'google';
}

interface DohAnswer {
  name?: string;
  type?: number;
  data?: string;
}

interface DohResponse {
  Status?: number;
  Answer?: DohAnswer[];
}

const MX_TYPE = 15;
const TIMEOUT_MS = 5000;

const PROVIDERS = [
  {
    source: 'cloudflare' as const,
    url: (domain: string) => `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(domain)}&type=MX`,
    headers: { accept: 'application/dns-json' },
  },
  {
    source: 'google' as const,
    url: (domain: string) => `https://dns.google/resolve?name=${encodeURIComponent(domain)}&type=MX`,
    headers: { accept: 'application/dns-json' },
  },
];

function parseAnswer(payload: DohResponse): MxLookup['records'] {
  const answers = Array.isArray(payload.Answer) ? payload.Answer : [];
  const records = answers
    .filter((answer) => answer.type === MX_TYPE && typeof answer.data === 'string')
    .map((answer) => (answer.data as string).trim())
    .filter((data) => data.length > 0);
  const preference = (record: string): number => {
    const [head] = record.split(/\s+/);
    const parsed = Number.parseInt(head ?? '', 10);
    return Number.isFinite(parsed) ? parsed : 0;
  };
  return records.sort((a, b) => preference(a) - preference(b));
}

export async function lookupMx(domain: string): Promise<MxLookup> {
  const failures: string[] = [];
  for (const provider of PROVIDERS) {
    try {
      const response = await fetch(provider.url(domain), {
        headers: provider.headers,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!response.ok) {
        failures.push(`${provider.source}: http ${response.status}`);
        continue;
      }
      const payload = (await response.json()) as DohResponse;
      const dnsStatus = typeof payload.Status === 'number' ? payload.Status : 2;
      return {
        dns_status: dnsStatus,
        records: dnsStatus === 0 ? parseAnswer(payload) : [],
        source: provider.source,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failures.push(`${provider.source}: ${message}`);
    }
  }
  console.error('mx_lookup_failed', { domain, failures });
  throw new AppError('ALL_FAILED', { step: 'mx_lookup' });
}

/** Domain dianggap siap menerima email hanya bila NOERROR dan ada record MX. */
export function mxUsable(lookup: MxLookup): boolean {
  return lookup.dns_status === 0 && lookup.records.length > 0;
}
