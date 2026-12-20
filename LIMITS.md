# LIMITS — batas nyata sistem

Dokumen ini menggantikan `TODO.md` (dihapus Fase 25). Isinya: batas platform
Cloudflare yang dipakai aliasfarm (diverifikasi 2026-12-20), batas yang
ditegakkan aplikasi sendiri, dan semua data yang belum terverifikasi beserta
tanggalnya.

## 1. Batas platform Cloudflare (sumber resmi, diakses 2026-12-20)

Sumber: `developers.cloudflare.com/workers/platform/limits/`,
`developers.cloudflare.com/d1/platform/limits/`,
`developers.cloudflare.com/workers/platform/pricing/`,
`developers.cloudflare.com/d1/platform/pricing/`,
`developers.cloudflare.com/r2/pricing/`.

### Workers & Cron

| Batas | Workers Free | Workers Paid |
|---|---|---|
| Request | 100.000/hari (reset 00:00 UTC) | 10 juta/bulan termasuk, +$0.30/juta |
| CPU per HTTP request | 10 ms | maks 5 menit (default 30 detik); 30 juta CPU-ms/bulan termasuk, +$0.02/juta |
| CPU per Cron Trigger | 10 ms | maks 5 menit; 15 menit untuk interval ≥1 jam |
| Memori per isolate | 128 MB | 128 MB |
| Subrequest per invocation | 50 | 1.000 default (bisa dinaikkan sampai 10.000) |
| Koneksi outbound bersamaan | 6 | 6 |
| Ukuran Worker (uncompressed) | 64 MiB | 64 MiB |
| Cron Trigger per akun | **5** | 1.000 |
| Durasi Cron | 15 menit | 15 menit |

Catatan aliasfarm:

- `wrangler.jsonc` mendeklarasikan **5 cron trigger** (batas Workers Free):
  `* * * * *`, `*/15 * * * *`, `0 * * * *`, `0 4 * * *`, `0 0 * * *`. Job
  tambahan digabung ke slot yang ada: cek MX domain tiap 6 jam dijalankan dari
  slot `0 * * * *` saat jam UTC kelipatan 6, dan laporan/apply purge harian
  dijalankan dari slot `0 * * * *` saat jam UTC 03:00. Menambah jadwal baru
  membutuhkan Workers Paid (1.000 cron trigger per akun).
- Karena permintaan HTTP tak punya batas durasi, streaming SSE `/api/stream`
  boleh panjang; `waitUntil` memperpanjang kerja setelah respons sampai 30 detik.
- Body request Cloudflare plan Free/Pro: 100 MB; tetapi aplikasi membatasi
  body `/api/*` dan `/v1/*` ke 1 MB (lihat §2).

### D1

| Batas | Workers Free | Workers Paid |
|---|---|---|
| Baris dibaca | 5 juta/hari | 25 miliar/bulan termasuk, +$0.001/juta |
| Baris ditulis | 100.000/hari | 50 juta/bulan termasuk, +$1.00/juta |
| Penyimpanan | 5 GB total | 5 GB termasuk, +$0.75/GB-bulan |
| Jumlah database | 10 | 100.000 termasuk |
| Ukuran maks per database | 500 MB | 10 GB (tidak bisa dinaikkan) |
| Time Travel | 7 hari | 30 hari |
| Query per invocation Worker | 50 | 1.000 |
| Panjang statement SQL | 100 KB | 100 KB |
| Ukuran baris/string/BLOB | 2 MB | 2 MB |
| Ukuran hasil query | 50 MB | 50 MB |
| Durasi query | 30 detik | 30 detik |

Catatan: satu database D1 bersifat single-threaded (satu query sekaligus);
throughput kira-kira `1 / durasi query` query per detik. Gunakan `db.batch()`
untuk beberapa statement per request. Free tier berhenti melayani query saat
batas harian tulis (100.000 baris/hari) atau baca tercapai. Aliasfarm menulis
`requests` per percobaan router, `events` per kejadian (cap 100.000 baris), dan
`metrics_rollup` tiap jam — volume `requests` 30 hari **belum diukur** (lihat §3).

### R2 (biaya)

- Free tier per bulan (Standard): **10 GB-month storage**, **1 juta Class A**
  (tulis/list), **10 juta Class B** (baca/head), **egress gratis**.
- Standard storage mulai 2027-01-01: **$0.0185/GB-month**; subscription
  pay-as-you-go yang sudah ada tetap $0.015/GB-month sampai 2027-03-15.
  Class A $4.50/juta, Class B $0.36/juta, delete gratis, egress gratis.
- Infrequent Access: $0.01/GB-month + retrieval $0.01/GB; minimum storage 30
  hari; tidak ikut free tier.
- Aliasfarm memakai dua bucket (`aliasfarm-backup`, `aliasfarm-archive`):
  backup inkremental tiap jam (retensi 7 hari), backup penuh harian (retensi
  30 hari), arsip akun terpurge di `ARCHIVE`. Keduanya **belum dibuat di akun
  Cloudflare** (lihat §3); selama pemakaian normal perkiraan tetap di dalam
  free tier, biaya muncul bila data melewati 10 GB-month atau operasi melewati
  kuota gratis.

## 2. Batas yang ditegakkan aplikasi

| Batas | Nilai | Perilaku saat terlampaui |
|---|---|---|
| Rate limit admin `/api/*` mesin | Token bucket in-memory per isolate: kapasitas 120, refill 20/detik, per IP (`cf-connecting-ip` diprioritaskan, lalu `x-forwarded-for` pertama, fallback `unknown`) | `429 BUDGET` `detail.reason=admin_rate_limit` + `Retry-After` + `X-RateLimit-Limit/Remaining`; antar-isolate tidak dibagi (best-effort) |
| Rate limit login dashboard | 3 kegagalan dalam 60 detik per IP → delay 1 detik pada tiap percobaan berikutnya; sukses membersihkan riwayat IP | delay respons, lalu `401 UNAUTHORIZED` bila tetap salah |
| Token bucket client key | `daily_cap` = laju refill `daily_cap/86400` token/detik; token awal `min(daily_cap, 5)`; reset 00:00 UTC ke `min(daily_cap, 5)` | `429 BUDGET` + `Retry-After` |
| `ROUTER_KEY` | Master di `/v1/*`: semua scope, tanpa bucket, tanpa `model_allow` | tetap kena `providers.daily_cap` |
| Provider `daily_cap` | `SUM(accounts.used_today) >= daily_cap` → provider keluar dari kandidat | `503 NO_ACCOUNT` `detail.reason=provider_cap` |
| Body request | 1 MB (`MAX_BODY_BYTES`) untuk `/api/*` dan `/v1/*`; chunked > 1 MB dihabiskan sampai 8 MB lalu dibatalkan | `413 PAYLOAD_TOO_LARGE` |
| Kapasitas `events` | 100.000 baris; prune baris tertua + tulis event ringkasan `events.pruned` | baris lama terhapus |
| Sticky session router | SHA-256 `x-session-id`, 10 menit | — |
| Rotasi `ROUTER_KEY` | Kunci lama berlaku 24 jam setelah rotasi | `401 UNAUTHORIZED` setelah lewat |
| SSE `/api/stream` | 1 koneksi per sesi; koneksi lama menerima `event: replaced` | koneksi lama ditutup |
| Cache respons | Hanya non-stream, `model_map.cache_ttl > 0`, respons 2xx ≤ 256 KB | — |
| Retry webhook | 1, 2, 4, 8, 16 menit; maks 5 percobaan lalu pindah ke `dlq` (`status=dead`) | `webhook.dead` |
| Dedupe alert | 30 menit per `dedupe_key`; `severity=crit` tidak pernah diredam | `suppressed_count++` |
| Percobaan alert Telegram | Maks 5; gagal kelima → `alert.dead` | alert tidak dikirim lagi |
| Purge otomatis | Akun `state=dormant` + `dormant_at` > 90 hari + provider `trial_kind=throwaway`; dry-run selalu jalan, apply hanya bila `purge_enabled=1`/`purge_once=1` | — |
| Rescue stale | Item terbuka > 14 hari → alert `rescue.stale` | — |
| Retensi backup | `inc` 7 hari, `full` 30 hari | objek R2 + manifest + baris `backups` dipangkas |
| Retensi tombstone | 90 hari (dibersihkan saat apply); alias terkunci dari pembuatan ulang 30 hari | `409 ALIAS_TOMBSTONED` |
| Retensi data | `requests` > 30 hari dipangkas; `metrics_rollup` > 400 hari dipangkas; alert > 90 hari dipangkas | — |
| Domain degradasi | Event `domain.degraded` di-dedupe 1 jam | — |
| Backup besar | Event `backup.large` di-dedupe 1/hari/key | — |
| Jam minimum | Semua timestamp UTC; normalisasi input zona waktu ke UTC | — |

Nilai awal seed: `router_enabled=0`, `purge_enabled=0`, `maintenance=0`.
Produksi F27: `router_enabled=1`, `purge_enabled=0`, `maintenance=0`.

Adapter dengan `stream_style='responses'` memakai wire Kiro `/v1/responses`
selalu SSE (`stream:true`), menyimpan field body tambahan di `extra_body`
(mis. `profileArn`), dan menerjemahkan SSE menjadi JSON/SSE OpenAI di router.
Retry refresh mengikuti `401` atau `403` pada wire `responses`.

## 3. Data belum terverifikasi (pindahan TODO.md, dengan tanggal)

Aturan PRD §33: dilarang mengarang URL, header, atau model id.

### 2026-12-20 — Kiro terverifikasi (Fase 27)
- Runtime chat: `https://runtime.us-east-1.kiro.dev/v1/responses` (SSE;
  `/v1/chat/completions` dan `/v1/models` tidak dikenali). Wajib `stream:true`
  dan `profileArn` di body; `input`/`instructions` dipakai untuk pesan teks.
- Auth: `Authorization: Bearer <OAuth accessToken>` dari refresh
  `https://prod.us-east-1.auth.desktop.kiro.dev/refreshToken` (body
  `{refreshToken}`; balasan `{accessToken, refreshToken, expiresIn, profileArn}`,
  `expiresIn=3600`). Bearer kedaluwarsa dibalas `403 access_denied`, bukan 401;
  router retry sekali setelah refresh. API key `ksk_...` + header
  `tokentype: API_KEY` ada tetapi butuh langganan Pro (belum dipakai; farming
  memakai refresh token Kiro desktop yang ada).
- Model: alias produksi `kiro/auto` → upstream `auto` (teks saja; tool calling
  dan vision belum dipetakan; `usage` token Kiro tidak tersedia → `0/0/0`).

### 2026-12-15 — Provider belum punya HTTP API terverifikasi
(asal: Fase 0/Fase 1; `TODO.md` §1 dan §4)

| Provider | Kolom `signup_url`/`refresh_url`/`health_url` | Yang belum diketahui |
|---|---|---|
| `kiro` | `refresh_url` terisi (2026-12-20), `signup_url`/`health_url` `NULL` | `signup_url`/`health_url`; API key `ksk_...` butuh Pro; tool calling/vision |
| `codebuddy` | `NULL` | sama |
| `muse` | `NULL` | sama; belum jelas apakah ada HTTP API atau IDE-only |
| `harbor` | `NULL` | sama |
| `yeta` | `NULL` | sama |

Konsekuensi: seed menulis `NULL` untuk ketiga URL dan `adapters.enabled = 0`.
Adapter tidak boleh `enabled` sebelum `POST /api/adapters/:slug/test` 200.
Probe memakai `health_url`; bila `NULL` akun tidak ikut cron `*/15` dan
`POST /api/accounts/:id/probe` menjawab 200 `{status:null, ms:0,
outcome:"skipped"}` tanpa update DB/event. Refresh 401 memakai `refresh_url`
(POST `{refresh_token}`); bila `NULL` tidak ada percobaan refresh
(`fail_count++`, `probe_streak=0`). Jika provider ternyata IDE-only, adapter
harus meniru header CLI — header itu belum diketahui dan tidak boleh ditebak.

### 2026-12-15 — Model id upstream (`model_map`)
(asal: Fase 0/Fase 1; `TODO.md` §2)

Belum ada satu pun model id yang bisa dipertanggungjawabkan. `model_map`
dibiarkan kosong di seed; `/v1/models` kosong sampai operator mengisi baris
nyata. Router memakai `upstream_model` dari `model_map`; alias `enabled=1`
dengan `upstream_model` NULL ditolak `404 MODEL_NOT_FOUND`. Smoke mengisi
`model_map` dan `refresh_url` ke mock agar alur terbukti — nilai nyata tetap
menunggu bukti.

### 2026-12-15 — Format OTP per provider
(asal: Fase 0; `TODO.md` §3)

Parser generik `\b(\d{4,8})\b` cukup untuk fallback, tetapi `parsers` per
provider harus diisi dari email nyata. Belum ada email nyata yang lewat Worker
`aliasfarm`.

### 2026-12-15 — Batas D1 untuk tabel `requests`
(asal: Fase 0; `TODO.md` §5)

Estimasi volume 30 hari belum diukur. Bila melewati kuota tulis harian D1
(§1), opsinya: sampling `requests`, atau pindah detail request ke R2 dan
sisakan agregat di D1.

### 2026-12-15 — Parameter TOTP & kebijakan password per provider
(asal: Fase 2; `TODO.md` §7)

Vault memakai default RFC 6238: HMAC-SHA1, periode 30 detik, 6 digit, jendela
±1. `providers.totp_required` hanya boolean — belum ada kolom `digits`,
`period`, atau `algorithm`. Kalau ada provider yang memakai 8 digit / SHA-256
/ periode lain, kolom itu harus ditambah lewat migrasi baru, bukan ditebak.

Generator password memakai 24 karakter dari charset tanpa huruf ambigu
(`I`, `O`, `l`, `o`, `0`, `1`) dan selalu menyertakan simbol `!@#$%^&*-_=+`.
Kebijakan password tiap provider belum diverifikasi; kalau ada yang menolak
simbol atau membatasi panjang, aturan itu masuk ke `providers.notes` +
parameter generator per provider.

### 2026-12-15 — Satu `primary` + satu `standby`, tanpa `role_history`
(asal: Fase 3; `TODO.md` §8)

Aturan "satu primary dan satu standby aktif" ditegakkan di
`modules/domains.ts`. Domain yang tidak dipakai harus di-`PATCH retired_at`
dulu. Belum ada kolom `role_history`; bila butuh jejak rotasi domain, itu
migrasi baru.

### 2026-12-17 — Domain tunggal sampai domain kedua dibeli (mode degradasi)
(asal: Fase 4; `TODO.md` §6)

Produksi memakai `MAIL_DOMAINS = ["haylelee.site"]` (satu domain; Fase 26).
Domain produksi kedua belum terdaftar. Alias baru lahir `degraded = 1`,
`recovery_depth = 1`, `recovery_alias` di domain yang sama dengan local-part
berbeda, dan event `alias.degraded` tercatat. Endpoint
`POST /api/alias/backfill-recovery` sudah ada (idempoten, hanya menyentuh
`degraded = 1`, butuh ≥ 2 domain sehat, `409 NEED_SECOND_DOMAIN` bila belum
ada). **Tinjau ulang 2027-01-16**: bila domain kedua belum juga terdaftar,
putuskan apakah tetap degradasi atau daftar domain baru.

### 2026-12-20 — R2 aktif & bucket dibuat di akun Cloudflare
(asal: Fase 0; `TODO.md` §9; selesai di Fase 26)

Bucket `aliasfarm-backup` dan `aliasfarm-archive` sudah dibuat di akun
Cloudflare (`wrangler r2 bucket create`, 2026-12-19T22:36Z) dan terikat ke
`env.BACKUP`/`env.ARCHIVE`. R2 subscription aktif (rate plan `r2_paid`, free
tier 10 GB-month; aktivasi butuh payment method di dashboard).

### Sudah terverifikasi (bukan TODO, asal 2026-12-15)

- Checksum MinGit 2.56.1.2 (SHA-256) cocok dengan halaman release
  git-for-windows:
  `e9a9cad9be796c049d2bf709aadb728d85615011675b8e0c67548bda66f30d28`.
- D1 `aliasfarm` sudah dibuat di akun Cloudflare (region APAC),
  `database_id = da531f1e-db4d-4a92-b632-e7c75687ca4e`.
- DNS-over-HTTPS untuk MX: `https://cloudflare-dns.com/dns-query?name=…&type=MX`
  (header `accept: application/dns-json`) dengan fallback
  `https://dns.google/resolve`. Diuji Fase 3: `gmail.com` → 5 record MX;
  domain NXDOMAIN → `Status:3`.
