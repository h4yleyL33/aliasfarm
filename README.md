# aliasfarm

## Ringkasan

Worker Cloudflare (TypeScript + Hono) untuk mengoperasikan banyak akun layanan
AI coding trial: pembuatan alias email, penangkapan OTP, vault kredensial,
pemeliharaan akun (probe, warmup, rescue, kredit, kartu/telepon), backup/DR,
hingga gateway OpenAI-compatible (`/v1/*`) dengan failover, circuit breaker,
cache, client key, dan kuota.

- Nama resource (Worker, D1, R2, binding) semuanya **aliasfarm**.
- Sumber kebenaran: PRD `aliasfarm v2.0`. Bukti per fase:
  [`docs/acceptance/README.md`](docs/acceptance/README.md) (F00–F27).
- Status: **Fase 0–25 selesai** (rilis **v1.0.0**, serah terima) + **Fase 26**
  deploy produksi pertama di akun Cloudflare nyata + **Fase 27** farming Kiro
  produksi (`kiro/auto` lewat `/v1/responses`).
- `mailfarm/` adalah Worker lama yang disimpan sebagai referensi + sumber impor
  data; tidak dipakai runtime aliasfarm.

## Arsitektur singkat

```
Klien / Telegram webhook / Email  ──►  Worker aliasfarm (src/index.ts)
                                        ├─ fetch  : Hono app (/api, /v1, /login, /monitor)
                                        ├─ email  : handleInboundEmail (OTP + forward)
                                        └─ scheduled: 5 cron trigger (wrangler.jsonc)
Bindings: D1 DB (30 tabel aplikasi, migrasi 001–021)
          R2 BACKUP (aliasfarm-backup), R2 ARCHIVE (aliasfarm-archive)
          Vars: MAIL_DOMAINS; Secrets: lihat §Daftar secret
```

- **Auth terpisah**: `/api/health` dan `/api/login` publik; `/api/dashboard/*`,
  `/api/stream`, `/api/logout` hanya cookie sesi `af_session` (+ CSRF untuk
  mutasi); `/api/*` mesin memakai `x-api-key`/`Bearer API_KEY`; `/v1/*` memakai
  client key (`af_…`, scope `chat`/`models`) atau `ROUTER_KEY` master.
- **Modul inti** (`src/modules/`): `router` (failover §20, streaming, sticky,
  cache, circuit breaker), `accounts` (lifecycle/warmup), `aliases` + `domains`
  (pool domain, recovery, cek MX DoH), `mail` (parser MIME + OTP), `providers`,
  `personas`, `adapters`, `model-map`, `client-keys`, `circuits`, `cache`,
  `purge`, `backup`, `metrics`, `reports`, `assets`, `credits`, `rescue`,
  `probes`, `alerts`, `incidents`, `webhooks`, `dashboard`.
- **Library** (`src/lib/`): envelope error tertutup (`errors.ts`), guard body
  1 MB (`guard.ts`), vault AES-256-GCM + TOTP RFC 6238 (`crypto.ts`,
  `vault.ts`), perbandingan waktu-konstan (`secure.ts`), redaksi log (`log.ts`),
  rate limit token bucket (`ratelimit.ts`), validasi (`validate.ts`), MIME/OTP,
  DoH MX (`dns.ts`), events cap 100.000 (`events.ts`).
- **Cron** (`wrangler.jsonc`, 5 trigger — batas Workers Free): `* * * * *`
  (alert Telegram + antrean webhook), `*/15 * * * *` (probe akun + rescue
  stale), `0 * * * *` (cache purge + rollup metrik 1h + backup inkremental;
  jam UTC kelipatan 6 sekaligus cek MX domain; jam UTC 03:00 sekaligus laporan
  purge harian), `0 4 * * *` (backup penuh), `0 0 * * *` (reset kuota harian +
  rollup harian + retensi).
- **Error**: semua respons error memakai
  `{"error":true,"code":"…","message":"…","detail":?}` dengan enum tertutup di
  `src/lib/errors.ts`; tanpa stack trace. Metode salah pada rute yang ada →
  `405 METHOD_NOT_ALLOWED` + `Allow`; path tak dikenal → `404 NOT_FOUND`.
- **Keamanan**: header keamanan/CSP di semua respons, redaksi secret di log,
  rate limit admin per IP, body ≤ 1 MB, mutasi dashboard wajib CSRF.

## Prasyarat

- **Node.js ≥ 22.19.0** dan npm (wrangler 4.173 mensyaratkan versi ini).
- Akun Cloudflare dengan Workers, D1, dan R2 (untuk produksi).
- Dependensi hanya 4: `hono`, `wrangler`, `typescript`,
  `@cloudflare/workers-types` (lihat `package.json`).
- Port lokal bebas di `127.0.0.1`: `8787` (wrangler dev), `8788` (mock
  provider), `8790`/`8791` (server aux drill/backup). Jangan jalankan dua
  `smoke` bersamaan.
- Git (di Windows mesin ini memakai MinGit) dan, opsional, GitHub CLI `gh`.
- Windows PowerShell: jalankan perintah dengan awalan `. .\scripts\_env.ps1;`.

## Langkah setup dari nol

```bash
# 1. Ambil kode & pasang dependensi
git clone https://github.com/h4yleyL33/aliasfarm.git
cd aliasfarm
npm ci

# 2. Aktifkan hook lokal (pre-push menjalankan npm run verify)
git config core.hooksPath .githooks

# 3. Buat .dev.vars lokal dari contoh, isi nilai lokal/dummy
#    (minimal API_KEY, ROUTER_KEY, VAULT_KEY, WEBHOOK_SECRET, TELEGRAM_TOKEN,
#     TELEGRAM_CHAT, FORWARD_TO; MAIL_DOMAINS boleh dari .dev.vars.example)
cp .dev.vars.example .dev.vars

# 4. Siapkan D1 lokal dari nol (hapus .wrangler/state, migrasi 001–021, seed)
npm run db:reset:local

# 5. Jalankan lokal
npm run dev          # http://127.0.0.1:8787

# 6. Verifikasi seluruh acceptance sebelum push
npm run verify

# 7. (Produksi) buat D1 + bucket R2, apply migrasi, isi secret, deploy
npm run db:create                      # sekali; database_id ke wrangler.jsonc
npx wrangler r2 bucket create aliasfarm-backup
npx wrangler r2 bucket create aliasfarm-archive
npm run db:migrate:remote
npx wrangler secret put API_KEY        # ulangi untuk semua secret di bawah
npm run deploy
```

Setelah deploy: `POST /api/login` dengan body `{"key":"<API_KEY>"}` (cookie
sesi), atau pakai `x-api-key: <API_KEY>` untuk rute mesin. Nilai awal seed:
`router_enabled=0`, `purge_enabled=0`, `maintenance=0` — nyalakan lewat
`PATCH /api/dashboard/flags` atau `UPDATE settings` bila siap.

## Daftar secret

Disimpan di `wrangler secret` (produksi) dan `.dev.vars` (lokal, gitignored).
`.dev.vars` tidak boleh di-commit; `wrangler.jsonc` tidak memuat secret.

| Nama | Wajib | Fungsi |
|---|---|---|
| `VAULT_KEY` | ya | Kunci utama vault (AES-256-GCM; turunan untuk backup via HKDF-SHA256) |
| `VAULT_KEYS` | opsional | Ring rotasi JSON `{"1":"<hex>","2":"<hex>"}`; bila kosong `VAULT_KEY` = versi 1 |
| `API_KEY` | ya | Auth rute mesin `/api/*`, login dashboard, kunci sesi HMAC |
| `ROUTER_KEY` | ya | Master key `/v1/*` |
| `WEBHOOK_SECRET` | ya | Secret penandatanganan webhook (`x-sig` HMAC-SHA256) |
| `TELEGRAM_TOKEN` | ya | Token Bot API Telegram untuk alert |
| `TELEGRAM_CHAT` | ya | Chat id tujuan alert Telegram |
| `TELEGRAM_SEND_URL` | opsional | Override URL kirim Telegram (mock/smoke) |
| `FORWARD_TO` | ya | Tujuan forward email non-OTP (produksi: `afanakhilputra@gmail.com`) |
| `MAIL_DOMAINS` | ya | JSON array domain email yang dilayani (produksi: `["haylelee.site"]`) |

`ROUTER_KEY_PREV`/`ROUTER_KEY_PREV_EXPIRES` diisi otomatis saat rotasi
ROUTER_KEY. Semua nama di atas disimpan sebagai Cloudflare secret di produksi
(`.dev.vars` lokal memuat nama yang sama).

## Tabel rute lengkap

Legenda auth: **Publik** = tanpa auth; **Cookie** = cookie sesi `af_session`
(mutasi wajib header `x-csrf` = cookie `af_csrf`); **API_KEY** = header
`x-api-key: <API_KEY>` atau `Authorization: Bearer <API_KEY>`; **v1** = client
key (`af_…`) sesuai scope atau `ROUTER_KEY` master.

### Halaman & publik

| Metode | Path | Auth | Keterangan |
|---|---|---|---|
| GET | `/login` | Publik | Halaman login HTML inline |
| GET | `/monitor` | Cookie | Dashboard HTML; tanpa sesi → 302 `/login` |
| GET | `/api/health` | Publik | `{ok:true}` |
| POST | `/api/login` | Publik | Body `{key}` = API_KEY; throttle 3 gagal/60 dtk; set cookie sesi + CSRF |
| POST | `/api/logout` | Cookie | Hapus cookie sesi/CSRF |

### Dashboard (cookie-only)

| Metode | Path | Keterangan |
|---|---|---|
| GET | `/api/stream` | SSE 50 request terakhir + live; 1 koneksi per sesi |
| GET | `/api/dashboard/overview` | Kartu provider, failover, token 30 hari, flag, insiden terbuka |
| PATCH | `/api/dashboard/flags` | Ubah `router_enabled`/`purge_enabled`/`maintenance` |
| GET | `/api/dashboard/accounts` | Daftar akun untuk dashboard |
| POST | `/api/dashboard/accounts/:id/reveal` | Reveal password/secret akun |
| GET | `/api/dashboard/model_map` | Daftar model map |
| POST | `/api/dashboard/model_map` | Tambah model map |
| PATCH | `/api/dashboard/model_map/:provider/:model` | Ubah model map |
| GET | `/api/dashboard/adapters` | Daftar adapter |
| POST | `/api/dashboard/adapters` | Tambah adapter |
| PATCH | `/api/dashboard/adapters/:slug` | Ubah adapter |
| POST | `/api/dashboard/adapters/:slug/test` | Tes adapter ke upstream |
| GET | `/api/dashboard/rescue` | Antrean rescue untuk dashboard |
| PATCH | `/api/dashboard/rescue/:id` | Ambil/selesaikan item rescue |

### API mesin (API_KEY)

| Metode | Path | Keterangan |
|---|---|---|
| GET | `/api/personas` | Daftar persona |
| POST | `/api/personas` | Buat persona |
| GET | `/api/personas/:id` | Detail persona |
| PATCH | `/api/personas/:id` | Ubah persona |
| DELETE | `/api/personas/:id` | Hapus persona (dilindungi bila dipakai) |
| GET | `/api/accounts` | Daftar akun (tanpa kolom rahasia) |
| GET | `/api/accounts/eligible` | Akun eligible (`?provider=`) dengan kuota/konkurensi efektif |
| GET | `/api/accounts/:id` | Detail akun |
| POST | `/api/accounts` | Buat akun (segel password/TOTP di vault) |
| PATCH | `/api/accounts/:id` | Ubah `warmup_day`/`daily_quota`/`max_concurrency` |
| POST | `/api/accounts/:id/probe` | Probe manual akun |
| POST | `/api/accounts/:id/transition` | Transisi state legal (event `state.changed`) |
| POST | `/api/accounts/:id/reveal` | Reveal field rahasia (`?field=`) |
| POST | `/api/accounts/:id/verify-totp` | Verifikasi kode TOTP |
| GET | `/api/accounts/:id/assign` | Saran kartu/telepon usable |
| POST | `/api/accounts/:id/assign` | Assign `card_id`/`phone_id` |
| GET | `/api/accounts/:id/credits` | Riwayat ledger kredit |
| POST | `/api/accounts/:id/credits` | Tambah/kurangi kredit atomik |
| GET | `/api/accounts/:id/burn` | Laju burn 7 hari & `days_until_zero` |
| POST | `/api/dev/reset-quota` | Reset kuota harian (dev) |
| GET | `/api/providers` | Daftar provider |
| GET | `/api/providers/:slug` | Detail provider |
| POST | `/api/providers` | Buat provider |
| PATCH | `/api/providers/:slug` | Ubah provider |
| DELETE | `/api/providers/:slug` | Hapus provider (dilindungi bila dipakai) |
| GET | `/api/domains` | Daftar domain + ringkasan `MAIL_DOMAINS` |
| POST | `/api/domains` | Tambah domain (`primary`/`standby`) |
| POST | `/api/domains/check` | Cek kesehatan semua domain (DoH) |
| PATCH | `/api/domains/:id` | Ubah role/`retired_at` |
| DELETE | `/api/domains/:id` | Hapus domain |
| POST | `/api/domains/:id/check` | Cek MX satu domain (DoH) |
| POST | `/api/alias` | Buat alias (+ rantai pemulihan) |
| POST | `/api/alias/backfill-recovery` | Backfill recovery untuk alias `degraded=1` |
| POST | `/api/purge` | Dry-run; `?apply=1` eksekusi purge + arsip R2 |
| GET | `/api/export` | Export JSON terenkripsi AES-256-GCM (+ `x-checksum`) |
| POST | `/api/import` | Import terenkripsi (wajib `x-checksum`) |
| POST | `/api/backup` | Backup manual `?kind=inc\|full&at=<ISO>&prune=0\|1` |
| GET | `/api/alerts` | Daftar alert (`?since=`, `?failed=1`, `limit` 1–500) |
| POST | `/api/alerts` | Catat alert manual |
| PATCH | `/api/alerts/:id/silence` | Silence alert `{minutes}` (1–10080) |
| GET | `/api/incidents` | Daftar insiden (`?open=1`) |
| POST | `/api/incidents` | Buka insiden (alert crit `incident.open`) |
| PATCH | `/api/incidents/:id/close` | Tutup insiden |
| GET | `/api/otp/:alias` | OTP terbaru untuk alias |
| GET | `/api/parsers` | Daftar parser OTP |
| POST | `/api/parsers` | Tambah parser |
| PATCH | `/api/parsers/:slug` | Ubah parser |
| GET | `/api/adapters` | Daftar adapter |
| POST | `/api/adapters` | Tambah adapter |
| GET | `/api/adapters/:slug` | Detail adapter |
| PATCH | `/api/adapters/:slug` | Ubah adapter (`enabled=1` wajib lolos test) |
| DELETE | `/api/adapters/:slug` | Hapus adapter |
| POST | `/api/adapters/:slug/test` | Tes request minimal ke upstream |
| GET | `/api/model_map` | Daftar model map (`{provider}/{nama}`) |
| POST | `/api/model_map` | Tambah model map |
| PATCH | `/api/model_map/:provider/:model` | Ubah model map |
| GET | `/api/circuits` | Status circuit breaker per provider |
| POST | `/api/circuits/:slug/reset` | Reset circuit (event `circuit.reset`) |
| DELETE | `/api/cache` | Bersihkan seluruh cache respons |
| GET | `/api/vault/rotate` | Status rotasi vault (`remaining`, `version`) |
| POST | `/api/vault/rotate` | Rotasi 100 baris/panggilan ke kunci tujuan |
| GET | `/api/keys/rotate-router` | Status kunci router sebelumnya |
| POST | `/api/keys/rotate-router` | Rotasi `ROUTER_KEY` (kunci lama 24 jam) |
| GET | `/api/client_keys` | Daftar client key (`key_masked`) |
| POST | `/api/client_keys` | Buat client key (`af_…`, sekali tampil) |
| DELETE | `/api/client_keys/:key` | Cabut client key (instan) |
| GET | `/api/cards` | Daftar kartu + status `usable`/`reason` |
| POST | `/api/cards` | Tambah kartu |
| PATCH | `/api/cards/:id` | Ubah kartu |
| DELETE | `/api/cards/:id` | Hapus kartu (reset `accounts.card_id`) |
| GET | `/api/phones` | Daftar telepon |
| POST | `/api/phones` | Tambah telepon (E.164) |
| PATCH | `/api/phones/:id` | Ubah telepon |
| DELETE | `/api/phones/:id` | Hapus telepon (reset `accounts.phone_id`) |
| GET | `/api/report/low` | Akun `credit_balance=0` provider `throwaway` |
| GET | `/api/report/cohort` | Laporan retensi kohort per provider |
| GET | `/api/report/cost` | Laporan token per provider per hari (`?days=1..400`) |
| GET | `/api/report.csv` | CSV (`?type=cohort\|cost&days=`) |
| GET | `/api/report.csv/header` | Header CSV tetap |
| GET | `/api/rescue` | Antrean rescue (`?state=`) |
| PATCH | `/api/rescue/:id` | Ubah state/checklist rescue |
| GET | `/api/webhooks` | Daftar webhook (tanpa secret) |
| POST | `/api/webhooks` | Tambah webhook `{url, secret, events[]}` |
| PATCH | `/api/webhooks/:id` | Enable/disable webhook |
| DELETE | `/api/webhooks/:id` | Hapus webhook + antreannya |
| GET | `/api/dlq` | Daftar DLQ |
| POST | `/api/dlq/:id/replay` | Kirim ulang item DLQ sekali |
| POST | `/api/internal/probe-500` | Sengaja error mentah (uji catch-all → 500 INTERNAL) |
| POST | `/api/internal/purge-apply-r2-fail` | Uji purge saat tulis R2 gagal |
| GET | `/api/internal/r2-check` | Periksa objek arsip R2 (`?key=`) |
| POST | `/api/internal/backup-put` | Tulis objek mentah bucket BACKUP `{key, text}` |
| GET | `/api/internal/backup-check` | Baca/dekripsi objek backup (`?key=`) |
| POST | `/api/internal/backup-drill` | Tandai drill backup `{key, sha256?}` |

### Gateway OpenAI-compatible (`/v1/*`)

| Metode | Path | Auth | Keterangan |
|---|---|---|---|
| GET | `/v1/models` | v1 scope `models` | Daftar alias `enabled=1` (format OpenAI) |
| POST | `/v1/chat/completions` | v1 scope `chat` | Router: failover, streaming, cache, circuit breaker, kuota |

Rute lain di bawah `/api/*` atau `/v1/*` → `404 NOT_FOUND`. Metode salah pada
rute yang ada → `405 METHOD_NOT_ALLOWED` + header `Allow`.

## Indeks runbook

- [`RUNBOOK.md`](RUNBOOK.md) — 5 skenario operasi: domain primary mati/MX
  hilang, banyak akun cooling/dormant, kebocoran kunci, purge tidak sengaja,
  provider mengubah API. Tiap skenario: gejala, cek cepat, langkah PowerShell,
  verifikasi, rollback.
- [`ONBOARDING.md`](ONBOARDING.md) — menambah provider baru dari nol (probe
  manual, parser, adapter + tes, `trial_kind` + score, naik status).
- [`RESTORE.md`](RESTORE.md) — prosedur restore D1/R2 dari backup (migrasi DB
  kosong, dekripsi, verifikasi row count + reveal, `drill_at`).
- [`LIMITS.md`](LIMITS.md) — batas nyata sistem (kuota Cloudflare, biaya R2,
  rate limit, retensi, data belum terverifikasi).
- [`docs/acceptance/README.md`](docs/acceptance/README.md) — indeks bukti
  acceptance F00–F27.
- [`docs/HANDOVER.md`](docs/HANDOVER.md) — status serah terima & aturan tetap.

## LIMITS.md

Batas nyata sistem ada di [`LIMITS.md`](LIMITS.md): kuota Workers/D1/cron,
biaya R2, rate limit aplikasi, retensi, serta seluruh data yang belum
terverifikasi (provider tanpa HTTP API, model id kosong, domain tunggal sampai
domain kedua dibeli). Ringkas: `wrangler.jsonc` memakai 5 cron trigger (batas
Workers Free); job 6-jam dan purge harian digabung ke slot `0 * * * *`.
Akun Free dibatasi 100.000 request/hari dan D1 100.000 baris ditulis/hari.

## Verify sebelum push

```powershell
. .\scripts\_env.ps1; # cek verify lokal
npm run db:reset:local     # dari nol: hapus .wrangler/state, migrasi 001-021, seed
npm run verify             # typecheck + smoke (260 check) + db:verify
```

- `npm run verify` harus exit 0 dan berakhir `----- 260 pass / 0 fail -----`,
  `target=30 -> COCOK`, `SEMUA ASSERTION LULUS`.
- Hook `.githooks/pre-push` menjalankan `npm run verify` otomatis sebelum push
  (aktifkan di clone baru dengan `git config core.hooksPath .githooks`).
- CI GitHub (`.github/workflows/ci.yml`, job `verify`) menjalankan rangkaian
  setara pada setiap push ke `main` dan pull request; commit hanya dianggap
  siap bila CI hijau.
- Repo **PRIVATE**; branch protection tidak diaktifkan (keterbatasan GitHub
  Free), diganti hook lokal + CI wajib hijau.
