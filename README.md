# aliasfarm

Worker Cloudflare untuk mengoperasikan banyak akun layanan AI coding trial: alias email,
penangkapan OTP, vault kredensial, pemeliharaan akun, dan gateway OpenAI-compatible.

Nama resource (Worker, D1, R2, binding) semuanya **aliasfarm**.
`mailfarm` hanya label historis untuk Worker lama yang masih hidup sampai Fase 13, dan
sekarang disimpan apa adanya di `mailfarm/` sebagai referensi + sumber impor data.

Sumber kebenaran tunggal: PRD `aliasfarm v2.0`. Peta eksekusi: `PLAN.md` di direktori plan.

## Runbook & onboarding (M22)

- [`RUNBOOK.md`](RUNBOOK.md) — 5 skenario operasi: (a) domain primary mati / MX
  hilang, (b) banyak akun cooling/dormant, (c) kebocoran kunci (`API_KEY`,
  `ROUTER_KEY`, `VAULT_KEY`), (d) penghapusan purge tidak sengaja, (e) provider
  mengubah API (adapter tiba-tiba 4xx). Tiap skenario punya gejala, cek cepat,
  langkah berurutan berisi perintah PowerShell yang bisa ditempel apa adanya,
  verifikasi pemulihan, dan rollback.
- [`ONBOARDING.md`](ONBOARDING.md) — menambah provider baru (`nimbus`) dari nol:
  probe manual, parser, adapter + tes, `trial_kind` + score, naik status dari
  `probe` ke `active`.
- [`RESTORE.md`](RESTORE.md) — prosedur restore D1/R2 dari backup.

## Status

Fase 0–14 selesai (lihat `docs/acceptance/F00.md`–`F14.md`).
Skema 30 tabel + seed ada; vault kriptografi hidup; admin API untuk
`personas`, `providers`, `domains` (termasuk cek MX via DNS-over-HTTPS) sudah
berjalan; pembuatan alias + rantai pemulihan (`POST /api/alias`,
`POST /api/alias/backfill-recovery`), parser OTP (`/api/parsers`), pembacaan OTP
(`GET /api/otp/:alias`), dan email handler (disposisi per penerima + forward
loop-guard) sudah aktif. Lifecycle akun M8 hidup: transisi state legal lewat
`POST /api/accounts/:id/transition` (event `state.changed` tiap langkah,
`purged_at` saat `dormant→purged`), trigger otomatis OTP pertama
(`created→verified→onboarded`) dan cron warmup (`onboarded→warm`,
`warmup_day > 7` → `warm→active`), kuota/konkurensi efektif warmup
(`GET /api/accounts/eligible?provider=`), `PATCH /api/accounts/:id` untuk
`warmup_day`/`daily_quota`/`max_concurrency`, dan `POST /api/dev/reset-quota`.
M12 adapter & model map (Fase 6) hidup: `GET/POST /api/adapters`,
`PATCH/DELETE /api/adapters/:slug`, `POST /api/adapters/:slug/test`
(request minimal ke upstream, mencatat `last_test_at`/`last_test_status`,
hasil 200 `{status, ms, snippet}`), `enabled=1` hanya setelah tes 2xx (selain
itu 409 `NEED_TEST`), `POST/GET /api/model_map` (alias `{provider}/{nama}`),
dan `GET /v1/models` bebas kill switch yang hanya mengembalikan alias
`enabled=1`. Mock provider smoke: `scripts/mock-provider.mjs` (port 8788).
M9 probing & anomali (Fase 7) hidup: `POST /api/accounts/:id/probe`
(`{status, ms, outcome}`), cron `*/15` memprobe akun `warm|active|cooling`
yang provider-nya punya `health_url` + adapter enabled (maks 3 paralel per
provider), transisi `cooling`/`recovered`/`dormant` dengan event & alert
(`probe.cooling` warn, `probe.dormant` crit, `probe.latency` warn bila ≥ 20
`requests` 1 jam dan p95 > 3× baseline 7 hari; Telegram menyusul Fase 15).
M13 router inti (Fase 8) hidup: `POST /v1/chat/completions` wajib
`Authorization: Bearer <ROUTER_KEY>` lalu `router_enabled=0` → 503 `ROUTER_OFF`,
`maintenance=1` → 503 `MAINTENANCE` (urutan auth → ROUTER_OFF → MAINTENANCE);
validasi `model` (alias `model_map.enabled=1`, selain itu 404 `MODEL_NOT_FOUND`)
dan `messages` (422 `VALIDATION`), payload diteruskan dengan `model` diganti
`upstream_model`; kandidat PRD §20, maks 3 akun berbeda, 401 refresh sekali,
429 cooldown +15 menit, 5xx/timeout `fail_count++`, 4xx lain langsung ke client,
sukses `used_today++`/`used_total++`/`last_used` + header `x-router-provider`,
`x-router-attempts`, `x-router-account`; streaming diteruskan tanpa buffer;
sticky `x-session-id` (SHA-256, 10 menit, tabel `sticky`); `inflight` naik/turun
di try/finally; satu baris `requests` per percobaan. `router_enabled = 0`,
`purge_enabled = 0`, `maintenance = 0` tetap default seed (belum diaktifkan).
Semua error validasi kini 422 `VALIDATION`.

Fase 9 (M14/M15): circuit breaker per provider (`circuits`, `src/modules/circuits.ts`)
— gagal timeout/network/5xx → `fails++` + event `circuit.fail`; 5 gagal dalam 60 detik
→ `open` + event `circuit.open` + alert `warn`; open 30 detik → `half_open` satu probe;
probe sukses → `closed` (`fails=0`, event `circuit.close`); probe gagal → `open` lagi;
401/429/4xx tidak dihitung. Rute `GET /api/circuits`, `POST /api/circuits/:slug/reset`
(event `circuit.reset`). Cache non-stream (`cache`, `src/modules/cache.ts`) hanya bila
`model_map.cache_ttl > 0`, `x-cache: on` (atau `refresh` = lewati baca tetap tulis),
`stream=false`; key `sha256(alias + JSON kanonik messages + temperature)`; hit →
body tersimpan + `x-cache: hit` + `hits++` + event `cache.hit`, tanpa upstream/`used_today`;
miss 2xx ≤ 256 KB disimpan; 4xx/5xx tidak; cron `0 * * * *` hapus kedaluwarsa;
`DELETE /api/cache` bersihkan semua. Mock `/__stats` menambah `upstream_calls`.

Fase 10 (M19): perbandingan rahasia waktu-konstan (`src/lib/secure.ts`, tanpa
`!==`/`===` pada kunci — API_KEY, ROUTER_KEY, client key, tanda tangan webhook);
ring `VAULT_KEYS` (JSON `{"1":"<hex>","2":"<hex>"}`) + migrasi `007_key_version.sql`
(`accounts.key_version`); `POST /api/vault/rotate` memigrasi 100 baris/panggilan
(`{remaining, version}`, progres di `settings.rotate_progress`), rollback = hapus
kunci tujuan dari ring → 503 `KEY_MISSING`; `POST /api/keys/rotate-router`
mengembalikan kunci baru sekali, kunci lama valid 24 jam (`settings.router_key_prev`
+ `router_key_prev_expires`) lalu 401; error tak tertangani → 500 `INTERNAL`
(envelope tetap, tanpa stack/nama internal); body chunked tanpa `Content-Length`
> 1 MB → 413 `PAYLOAD_TOO_LARGE`. Unit test `timingSafeEqual` ada di
`scripts/unit-secure.mjs` (4 kasus). Rute debug `POST /api/internal/probe-500`
(sengaja melempar error mentah untuk menguji catch-all) ada di rute admin
(lihat deviasi #27).

Fase 11 (M14 client key & pagar): `POST /api/client_keys` (`{label, scopes[],
model_allow[], daily_cap}`; key `af_` + base32 32 byte dikembalikan sekali, 201;
scopes subset tak kosong `chat|models`; `model_allow` alias valid atau `["*"]`;
`daily_cap` 1..100000), `GET /api/client_keys` (hanya `key_masked` = 6 karakter
akhir, tanpa nilai penuh), `DELETE /api/client_keys/:key` (`revoked=1`, berlaku
instan). Pemisahan jalur: client key ditolak 401 di `/api/*`, API_KEY ditolak
401 di `/v1/*`; ROUTER_KEY tetap master di `/v1/*` (semua scope, tanpa bucket).
`GET /v1/models` wajib scope `models`, `POST /v1/chat/completions` wajib scope
`chat` (selain itu 403 `FORBIDDEN`); alias di luar `model_allow` → 403
`FORBIDDEN` `detail.reason=model_not_allowed`. Token bucket per key (`tokens` +
`refilled_at`, migrasi `008_client_keys.sql`; `tokens` menjadi INTEGER lewat
migrasi `009_client_key_tokens_int.sql`): `daily_cap` adalah **laju refill**
`daily_cap/86400` token per detik, token awal `min(daily_cap, 5)`. `tokens`
selalu bilangan bulat (floor); sisa pecahan disimpan dengan memundurkan
`refilled_at`, bukan drift di kolom. Habis → 429 `BUDGET` + `Retry-After` detik
numerik. `providers.daily_cap` berlaku juga untuk `ROUTER_KEY`: bila
`SUM(accounts.used_today)` provider ≥ cap, provider keluar dari kandidat → 503
`NO_ACCOUNT` `detail.reason=provider_cap` (`ROUTER_KEY` tetap kena cap provider).
`GET /v1/models` tidak mengonsumsi token bucket (hanya butuh scope `models`).
`ROUTER_KEY` adalah master di `/v1/*`: semua scope, tanpa bucket, tanpa
`model_allow` (tetapi tetap kena `providers.daily_cap`). Cron `0 0 * * *`
mengembalikan token ke `min(daily_cap,5)` dan me-nol-kan `used_today` key + akun.

Fase 12 (M15 dashboard): ada **dua kelas auth yang tidak saling menembus**:

- **Aplikasi mesin** (`x-api-key: <API_KEY>` atau `Authorization: Bearer <API_KEY>`):
  `/api/accounts*`, `/api/model_map*`, `/api/adapters*`, `/api/alias*`,
  `/api/providers*`, `/api/domains*`, `/api/personas*`, `/api/client_keys*`,
  `/api/circuits*`, `/api/cache*`, `/api/vault*`, `/api/parsers*`, `/api/otp*`,
  `/api/migrations*`, `/api/purge` (Fase 13), `/api/export`, `/api/import`,
  `/api/backup` (Fase 14), `/api/rescue*` (Fase 20), `/api/webhooks*` dan
  `/api/dlq*` (Fase 21). Cookie sesi saja **tidak** diterima
  di rute mesin (401 `UNAUTHORIZED`); API_KEY mesin tidak perlu CSRF.
- **Aplikasi dashboard** (hanya cookie sesi `af_session`; `x-api-key` tidak
  diterima). Daftar lengkap rute cookie-only:
  - `GET /api/dashboard/overview`
  - `PATCH /api/dashboard/flags`
  - `GET /api/dashboard/accounts`
  - `POST /api/dashboard/accounts/:id/reveal`
  - `GET /api/dashboard/model_map`, `POST /api/dashboard/model_map`,
    `PATCH /api/dashboard/model_map/:provider/:model`
  - `GET /api/dashboard/adapters`, `POST /api/dashboard/adapters`,
    `PATCH /api/dashboard/adapters/:slug`, `POST /api/dashboard/adapters/:slug/test`
  - `GET /api/dashboard/rescue`, `PATCH /api/dashboard/rescue/:id`
  - `GET /api/stream`
  - `POST /api/logout`
  Mutasi berbasis sesi wajib header `x-csrf` yang cocok dengan cookie
  `af_csrf` (selain itu 403 `FORBIDDEN`).

`POST /api/login {key}` (dibandingkan timing-safe dengan `API_KEY`) → 200 +
cookie sesi `af_session` (`HttpOnly`, `SameSite=Strict`, `Secure`,
`Max-Age=43200`, nilai `HMAC(API_KEY,"sess"+ts)`) dan cookie CSRF `af_csrf`
(non-HttpOnly); key salah → 401. Throttle: 3 kegagalan dalam 60 detik dari IP
yang sama (`cf-connecting-ip` / `x-forwarded-for`, tabel `login_failures`)
memicu delay 1 detik untuk setiap attempt berikutnya; sukses membersihkan
riwayat IP. `/login` dan `/monitor` adalah HTML inline tanpa framework/CDN;
`/monitor` tanpa cookie sesi → 302 `/login`. `GET /api/dashboard/overview`
mengembalikan kartu per provider (p50/p95 1 jam, error rate, jumlah cooling,
sisa kuota agregat), failover (`attempt>1` hari ini), token 30 hari, flag kill
switch, dan daftar insiden; `PATCH /api/dashboard/flags` mengubah
`router_enabled`, `purge_enabled`, `maintenance`; `GET /api/stream` SSE (50
request terakhir lalu live, heartbeat `: heartbeat` tiap 15 detik, maksimal 1
koneksi per sesi — koneksi lama menerima `event: replaced` lalu ditutup).
Halaman monitor memuat editor `model_map` + tombol test adapter, bar kuota per
akun + hitung mundur cooldown, tombol reveal password (password tidak pernah
dirender di daftar), dan `POST /api/logout`.

Fase 13 (M11 purge & arsip): `POST /api/purge` (tanpa `apply=1`) adalah
dry-run yang mengembalikan `{alias_candidates, account_candidates,
bytes_estimate}` tanpa menulis D1 maupun R2; `POST /api/purge?apply=1`
mengeksekusi purge. Kandidat alias: `status='active'` dengan `expires_at`
sudah lewat (alias dihapus saja; akun tetap). Kandidat akun: `state='dormant'`
dengan `dormant_at` > 90 hari dan provider `trial_kind='throwaway'` (durable
dan active tidak pernah; `unknown` diperlakukan non-throwaway). Sebelum akun
dihapus, baris JSON lengkapnya ditulis ke R2 `ARCHIVE`
`archive/YYYY-MM-DD/account-<id>.json` (field terenkripsi tetap ciphertext,
`customMetadata.sha256` + sha256 di respons/event); gagal tulis R2 → akun
tidak dihapus, lanjut ke berikutnya, dicatat di `failed`. Setiap purge menulis
`tombstones(alias, provider_slug, reason, archive_key, deleted_at)` (retensi
90 hari, dibersihkan saat apply; alias terkunci dari pembuatan ulang 30 hari
→ `409 ALIAS_TOMBSTONED`; `archive_key` terisi untuk purge akun, NULL untuk
alias). Cron `30 3 * * *` selalu menjalankan dry-run + event `purge.report`,
dan apply (event `purge.done` berisi hitungan) hanya bila `purge_enabled=1`.
`transitionAccount` mengisi `dormant_at` saat target `'dormant'`.
`GET /api/internal/r2-check?key=...` (Bearer) memeriksa objek arsip untuk tes.
`POST /api/alias` menerima `alias` opsional untuk meminta alamat eksplisit.

Closure Fase 13: `purge_enabled` tidak pernah direset; ada flag sekali pakai
`purge_once` (di-set lewat dashboard/mesin, dikonsumsi cron 03:30 menjadi `0`
setelah apply; `purge_enabled` tetap). Apply menghapus baris orphan `requests`
(`account_id`) dan `otps` (`alias`) milik akun terpurge dalam `db.batch` yang
sama dengan `DELETE accounts` + `INSERT tombstones`; bila tulis R2 gagal, tidak
ada baris yang dihapus, akun tetap ada, masuk `failed[]`, tanpa tombstone.
Alias manual: format salah → `422 VALIDATION` (`detail.field='alias'`), sudah
ada → `409 CONFLICT`, tombstoned → `409 ALIAS_TOMBSTONED`.

Fase 14 (M18 backup & DR):

- Cron `0 * * * *` (selain cache purge) menulis backup inkremental
  `inc/YYYY-MM-DDTHH.sql` + manifest JSON `inc/YYYY-MM-DDTHH.sql.manifest.json`
  (retensi 7 hari). Cron `0 4 * * *` menulis backup penuh
  `backup/YYYY-MM-DD.sql` + manifest (`kind='full'`, retensi 30 hari). Payload
  SQL dienkripsi AES-256-GCM dengan kunci turunan `VAULT_KEY`
  (`SHA-256("aliasfarm:vault:v1:"+VAULT_KEY)`); format objek = 12 byte nonce +
  ciphertext + tag GCM 16 byte, dan `sha256` (objek, manifest, baris
  `backups`, `customMetadata.sha256`) selalu dihitung atas ciphertext. Setiap
  manifest plaintext `aliasfarm-backup-manifest/v2` memuat `encrypted:true`,
  `crypto:'aes-256-gcm'`, `nonce_bytes:12`, `files[]` (key/size/sha256),
  `total_files`, `total_bytes`, `tables`, `row_counts`; baris
  `backups(key, size, sha256, created_at, kind, drill_at)` di-upsert. Retensi
  memangkas objek SQL + manifest + baris `backups` untuk `inc` > 7 hari dan
  `full` > 30 hari. Dump SQL (setelah dekripsi) bersifat data-only (semua 29
  tabel, ciphertext vault apa adanya). Bila satu file `inc` > 5 MB
  (`5*1024*1024`), `runBackup` mencatat event `backup.large`
  (`ref=key`, body `kind/threshold/size`).
- `GET /api/export` mengembalikan payload biner terenkripsi AES-256-GCM
  (`application/octet-stream`, JSON `aliasfarm-export/v2` di dalam ciphertext,
  header `x-checksum` = SHA-256 ciphertext, `x-export-encrypted: aes-256-gcm`).
  `POST /api/import` wajib header `x-checksum`; verifikasi checksum atas
  ciphertext dilakukan sebelum menulis apa pun (salah → `422 CHECKSUM_MISMATCH`,
  tidak ada baris tertulis), lalu payload didekripsi (gagal → `422 VALIDATION`
  tanpa menulis); tabel ber-PK memakai `INSERT OR REPLACE`, tabel tanpa PK
  diganti utuh, satu batch D1 — impor berulang idempoten.
  `POST /api/backup?kind=inc|full&at=<ISO>&prune=0|1` untuk backup
  manual/penyemaian fixture.
- `RESTORE.md` berisi langkah pemulihan lengkap (buat DB baru, migrasi,
  restore file backup SQL atau impor JSON, verifikasi row count + satu reveal,
  isi `drill_at`). `POST /api/internal/backup-drill {key}` mengisi
  `backups.drill_at` dan mencatat event `backup.drill`;
  `GET /api/internal/backup-check?key=...` membaca objek SQL/manifest R2 untuk
  verifikasi sha256/bytes/isi (payload SQL didekripsi dulu; `text`/`json`
  adalah plaintext, `bytes`/`sha256` tetap nilai ciphertext).

Fase 15 (M2 domain pool + policy backup/DR):

- `POST /api/domains {domain, role}`: domain dinormalisasi lowercase tanpa
  titik akhir, wajib FQDN valid (format salah → `422 VALIDATION`
  `detail.field='domain'`), unik (`409 CONFLICT` `detail.field='domain'`);
  role `primary|standby` (role bentrok → `409` `field='role'`; domain baru
  mulai `mx_ok=0, health='unknown'`). `PATCH /api/domains/:id {role?,
  retired_at?}` (`:id` menerima nama domain) dan `GET /api/domains` (daftar +
  ringkasan servis `MAIL_DOMAINS`).
- Cron `0 */6 * * *` (`runDomainHealthCron`) + manual
  `POST /api/domains/:id/check`: DoH Cloudflare
  `https://cloudflare-dns.com/dns-query?name=<domain>&type=MX` (Accept
  `application/dns-json`, fallback Google). Ada ≥1 MX → `mx_ok=1, health='ok',
  last_ok=now` + event `domain.mx_ok` (transisi dari belum ok); tanpa MX /
  gagal → `mx_ok=0, health='down'` + event `domain.mx_fail` (transisi dari
  belum down; kegagalan DoH seluruhnya dicatat sebagai `down`, respons check
  tetap 200).
- Pemilihan domain alias: `role='primary' AND mx_ok=1 AND health='ok' AND
  retired_at IS NULL` (jumlah alias aktif paling sedikit, seri nama domain);
  kosong → `standby` dengan syarat sama + event `domain.degraded` per domain
  standby (dedupe 1 jam: satu event per insiden); keduanya kosong → `503
  NO_DOMAIN`. Domain `retired_at` tidak pernah dipilih untuk alias baru, tetapi
  alias lama di domain itu tetap menerima email masuk/OTP.
- `domain.mx_ok` dicatat saat domain kembali dipulihkan dan domain otomatis
  dipakai lagi oleh alias baru.

Fase 15 follow-up (backup & v1 compat):

- Kunci backup diturunkan via **HKDF-SHA256** dari `VAULT_KEY` dengan salt
  acak 16 byte (dibuat sekali saat pertama dipakai, disimpan hex di
  `settings.backup_salt`) dan info `aliasfarm-backup-v2` (AES-256-GCM),
  terpisah dari vault key (`SHA-256("aliasfarm:vault:v1:"+VAULT_KEY)`). Bukti
  8 byte awal berbeda dicetak di smoke `[197]`.
- Envelope terenkripsi v3: `AFB3` (4) + salt (16) + nonce (12) + ciphertext +
  tag (16); salt ikut envelope (bukan rahasia) supaya export bisa diimpor ke
  DB kosong. Payload lama tanpa magic (nonce+ciphertext) tetap didukung
  memakai salt tetap lama `aliasfarm-backup-v2`.
- GCM tag gagal → kode error baru `422 DECRYPT_FAILED` (`detail.reason`
  `gcm_tag`/`too_short`), menggantikan `VALIDATION`.
- Backward compat v1: payload JSON polos (diawali `{`) diimpor tanpa
  dekripsi (`encrypted: false`); file backup tanpa `manifest.crypto` dibaca
  plaintext oleh `backup-check` (`encrypted: false`) dan drill tetap sukses.
- Event `backup.large` di-dedupe: maksimal satu per hari per key backup.
- Drill verifikasi sha256 eksplisit: `POST /api/internal/backup-drill` menerima
  `sha256` opsional dan mengembalikan `422 CHECKSUM_MISMATCH` bila tidak cocok
  dengan `backups.sha256`.
- `POST /api/internal/backup-put {key, text}` (Bearer `API_KEY`) menulis objek
  mentah ke bucket BACKUP untuk fixture v1/verifikasi.

Fase 16 (M16 alert & insiden):

- Migrasi `013_alerts_m16.sql`: `alerts.error`, `alerts.suppressed_count`,
  `alerts.attempts`, `alerts.created_at`, indeks `ix_alerts_created`.
- `src/modules/alerts.ts`: ambang severity dari `settings.alert_min_severity`
  (`info|warn|crit`, default `warn`); alert di bawah ambang tetap disimpan
  tetapi tidak dikirim. Dedupe `dedupe_key` 30 menit → tidak menambah baris,
  `suppressed_count` baris pertama bertambah. `PATCH /api/alerts/:id/silence
  {minutes}` mengisi `silenced_until` (1–10080 menit). `GET /api/alerts?since=`
  mengembalikan daftar. `POST /api/alerts {kind, severity, ref?, body?,
  dedupe_key?}` mencatat alert manual (201; `suppressed`, `suppressed_count`).
- Cron tiap menit `* * * * *` → `runAlertCron(env)`: memilih alert belum
  terkirim (`sent_at IS NULL`), tidak disenyapkan (`silenced_until` lewat),
  memenuhi ambang, `attempts < 5`; kirim Telegram Bot API
  (`TELEGRAM_TOKEN`/`TELEGRAM_CHAT`, atau `TELEGRAM_SEND_URL` untuk mock).
  Sukses → `sent_at`; gagal → `error` + `attempts++`, berhenti di 5.
- `src/modules/incidents.ts`: `POST /api/incidents {title, severity}` membuat
  insiden (timeline append-only `[{action, at}]`) dan alert `crit`
  `incident.open`; `PATCH /api/incidents/:id/close` menutup insiden dan
  menambah timeline `closed`; `GET /api/incidents` (`?open=1` hanya terbuka).
  Overview dashboard hanya memuat insiden terbuka → banner `#incident-banner`
  tampil saat insiden terbuka, hilang saat ditutup.
- `scripts/mock-provider.mjs`: `POST /telegram` (atau `.../sendMessage`)
  mencatat payload ke `/__stats` (`telegram_calls`, `telegram_payloads`);
  `POST /__telegram_fail {fail}` untuk mensimulasikan kegagalan (500).

Follow-up Fase 16 (alert & backup):

- `severity=crit` tidak pernah diredam dedupe: selalu baris baru.
- `attempts=5` dan `sent_at IS NULL` → event `alert.dead` dicatat sekali per
  alert (`ref: alert:<id>`); `GET /api/alerts?failed=1` memfilter alert mati.
- `GET /api/alerts` default `limit=100`, maks 500 (`limit` di luar 1–500 →
  `422 VALIDATION`).
- Cron tiap menit memangkas alert yang `created_at`-nya lebih tua dari 90 hari.

Fase 17 (M17 metrik & laporan):

- Migrasi `014_metrics_m17.sql` membangun ulang `metrics_rollup` dengan
  `bucket_start` di PK `(bucket, bucket_start, provider_slug)` + indeks
  `ix_metrics_rollup_start`/`ix_metrics_rollup_provider`; `tokens NOT NULL
  DEFAULT 0`; total tabel tetap 29.
- `src/modules/metrics.ts`: cron tiap jam `0 * * * *` menjalankan
  `runMetricsHourlyCron` — menghitung ulang bucket `1h` (jam sebelumnya dan
  jam berjalan, format `YYYY-MM-DD HH:00:00` UTC) dari `requests`: `requests`,
  `errors` (status `NULL`/`>=400` atau `err` terisi), `cached` (jumlah
  request `cached=1`), `tokens` (`prompt_tokens + completion_tokens`),
  `p50`/`p95` nearest-rank atas `latency_ms` **hanya dari request
  `cached=0`** (bukan rata-rata; request cached tetap dihitung di
  `requests`/`tokens`). Idempoten: hapus bucket lalu upsert
  (`ON CONFLICT DO UPDATE`), bukan menambah. Kolom `cached` ditambahkan
  migrasi `015_assets_m18.sql` (`INTEGER NOT NULL DEFAULT 0`).
- Cron harian `0 0 * * *` menjalankan `runMetricsDailyCron`: menggabungkan
  bucket `1h` 31 hari terakhir menjadi bucket `1d` (`bucket_start=YYYY-MM-DD`;
  `cached` dijumlahkan; p50/p95 harian dari `requests` mentah non-cached hari
  itu), lalu retensi: `requests` > 30 hari dan `metrics_rollup` > 400 hari
  dipangkas.
- `src/modules/reports.ts` + rute admin (Bearer `API_KEY`):
  - `GET /api/report/cohort` → per provider: `accounts`, `median_days`,
    `p25_days`, `p75_days` (persentil linear; hari bertahan =
    `julianday(COALESCE(dormant_at, purged_at, now)) - julianday(created_at)`).
  - `GET /api/report/cost?days=30` → `providers[].by_day[]` token per
    provider per hari dari bucket `1d`; hari tanpa data bernilai `0`; `days`
    1–400.
  - `GET /api/report.csv?type=cohort|cost(&days=)` → `content-type:
    text/csv; charset=utf-8`, header tetap
    `provider_slug,accounts,median_days,p25_days,p75_days` atau
    `provider_slug,days,total_tokens`, tanpa BOM; `type` lain → `422
    VALIDATION`.

Fase 18 (M6 kartu & telepon):

- Migrasi `015_assets_m18.sql`: `cards.cooldown_minutes` dan
  `phones.cooldown_minutes` (`INTEGER NOT NULL DEFAULT 60`) plus
  `metrics_rollup.cached` (`INTEGER NOT NULL DEFAULT 0`).
- `src/modules/assets.ts` + rute admin (Bearer `API_KEY`):
  - `POST /api/cards {label, last4, bin?, exp_month, exp_year, max_uses?,
    cooldown_minutes?, notes?}` — `last4` tepat 4 digit, `exp_month` 1..12,
    `exp_year` >= tahun berjalan (UTC), `cooldown_minutes` 1..10080 (default
    60; 0 dan 10081 ditolak); field gagal → `422 VALIDATION` dengan
    `detail.field`.
  - `GET /api/cards` → `{cards, count}` dengan `usable` (boolean) dan
    `reason` (`expired`/`exhausted`/`cooldown`/null); `PATCH /api/cards/:id`,
    `DELETE /api/cards/:id` (akun yang memakai kartu di-reset `card_id=NULL`).
  - `POST /api/phones {label, e164, provider?, max_uses?, cooldown_minutes?}`
    — `e164` wajib format `+<kode><nomor>` (`^\+[1-9]\d{6,14}$`); `GET
    /api/phones`, `PATCH /api/phones/:id`, `DELETE /api/phones/:id` (reset
    `phone_id=NULL`).
  - Migrasi `016_asset_assign_count.sql` mengganti nama `uses` menjadi
    `assign_count` di `cards` dan `phones` (dipakai semua rute/response).
  - `POST /api/accounts/:id/assign {card_id?, phone_id?}` — menaikkan
    `assign_count` dan menyetel `cooldown_until = now + cooldown_minutes`,
    mengisi `accounts.card_id`/`phone_id` (boleh keduanya sekaligus);
    `card_id`/`phone_id` yang tidak ada → `404 NOT_FOUND`; kartu kedaluwarsa
    → `409 ASSET_EXPIRED` (terpisah); `assign_count >= max_uses` atau masih
    cooldown → `409 ASSET_EXHAUSTED`.
  - `GET /api/accounts/:id/assign` → `{account_id, cards, phones}` saran yang
    `usable`, urut `assign_count` paling sedikit lalu `id`; kartu kedaluwarsa
    tidak pernah masuk.

Fase 19 (M7 ledger kredit):

- Migrasi `017_credits_m19.sql`: `accounts.credit_balance INTEGER NOT NULL
  DEFAULT 0`; `credits_ledger` dibangun ulang dengan `id INTEGER PRIMARY KEY
  AUTOINCREMENT` + kolom `account_id, delta, reason, balance_after,
  created_at` dan indeks `account_id` (`ix_credits_ledger_account_id`).
- `src/modules/credits.ts` + rute admin (Bearer `API_KEY`):
  - `POST /api/accounts/:id/credits {delta, reason}` — atomik dalam satu
    `db.batch` (insert ledger bersyarat + sinkron `accounts.credit_balance`),
    sehingga request paralel tetap menghasilkan `balance_after` unik; `delta`
    wajib bilangan bulat != 0 dan `reason` 1..64 karakter (`422 VALIDATION`);
    hasil < 0 ditolak `409 INSUFFICIENT_CREDIT` tanpa entri baru kecuali
    `reason = "adjust"`.
  - `GET /api/accounts/:id/credits` → `{account_id, credit_balance, entries,
    count}` riwayat urut `id`.
  - `GET /api/accounts/:id/burn` → laju 7 hari: `total_delta_negatif` (jumlah
    delta negatif 7 hari terakhir; entri 8 hari lalu tidak dihitung),
    `rate_per_day = |total|/7`, `days_until_zero` (`null` bila laju 0 ATAU
    saldo <= 0).
  - `GET /api/report/low` → akun `credit_balance = 0` dengan provider
    `trial_kind = 'throwaway'` (durable tidak ikut).
- Kode error baru `INSUFFICIENT_CREDIT` (409) dan `ASSET_EXPIRED` (409).
  Bukti di `docs/acceptance/F19.md`.

Fase 20 (M10 rescue queue):

- Migrasi `018_rescue_m20.sql`: `rescue_queue` dibangun ulang dengan
  `id INTEGER PRIMARY KEY AUTOINCREMENT`, `account_id`, `reason`, `state`
  (`pending|working|done|abandoned`), `checklist` JSON, `created_at`,
  `closed_at`; indeks `ix_rescue_state`, `ix_rescue_account`, dan unique
  parsial `ux_rescue_open_account` (satu item terbuka per akun).
- `src/modules/rescue.ts` + rute admin (Bearer `API_KEY`):
  - Enqueue otomatis dari `transitionAccount` saat akun masuk `cooling`
    (`reason=cooling`) atau `dormant` (`reason=dormant`); checklist default
    JSON (`cooling`: cek email terbaru, login manual, isi TOTP, catat hasil;
    `dormant`: cek apakah akun masih ada, reset password bila bisa, login
    ulang, catat hasil). Idempoten: enqueue ganda tidak menambah item terbuka.
  - `GET /api/rescue?state=` → `{items, count}`; default `pending` + `working`.
  - `PATCH /api/rescue/:id {state, checklist?}` → `working` / `done` /
    `abandoned` (`checklist` opsional array string). `done` → akun `active`,
    `fail_count=0`, `cooling_at=NULL`, `closed_at` terisi, event
    `rescue.done`; `abandoned` → akun tetap `dormant`, event
    `rescue.abandoned`.
  - Cron `*/15`: item terbuka > 14 hari → alert `rescue.stale` severity
    `warn` sekali per item (dicek lewat `dedupe_key` di tabel alerts).
- Dashboard `/monitor`: panel "Antrean rescue" + endpoint cookie-only
  `GET/PATCH /api/dashboard/rescue` dengan tombol "Ambil" (`working`) dan
  "Selesai" (`done`).
- Penutupan Fase 20 (migrasi `019_rescue_closed_by.sql` menambah
  `rescue_queue.closed_by`):
  - `probe.recovered` (cron probe `*/15`) menutup otomatis item rescue
    terbuka milik akun: `state=done`, `closed_at` terisi,
    `closed_by='probe'`, event `rescue.auto`. Penutupan manual lewat PATCH
    mengisi `closed_by='manual'`.
  - `PATCH /api/rescue/:id` memvalidasi `state` harus salah satu dari
    `working|done|abandoned` dan `checklist` (bila ada) harus array string;
    selain itu `422 VALIDATION` dengan `detail.field` (`state`/`checklist`)
    tanpa mengubah baris.
  - `done` pada akun yang sudah `purged` tetap menutup item dan menulis event
    `rescue.done`, tetapi tidak menghidupkan akun kembali (`state` tetap
    `purged`).
- Bukti di `docs/acceptance/F20.md` dan `docs/acceptance/F21.md`.

Fase 21 (M20 webhook & DLQ):

- Migrasi `020_webhooks_m20.sql`: tabel `webhook_queue` (`id`, `webhook_id`,
  `event`, `body_json`, `attempts`, `next_attempt_at`, `last_error`,
  `created_at`, `signature_ts`; indeks `ix_webhook_queue_next`,
  `ix_webhook_queue_webhook`) dan kolom `dlq.status` (default `'dead'`) +
  `dlq.replayed_at`.
- CRUD webhook (Bearer `API_KEY`): `POST /api/webhooks {url, secret, events[]}`
  → `201` (`url` wajib `https`; `http` hanya diterima untuk localhost/127.0.0.1
  saat pengembangan; `secret` wajib 16..128 karakter; `events` subset
  `otp.received`, `account.cooling`, `account.dormant`, `budget.warn`,
  `purge.done`, tidak kosong; pelanggaran → `422 VALIDATION` field
  `url`/`secret`/`events`), `GET /api/webhooks` (secret tidak dikembalikan),
  `PATCH /api/webhooks/:id {enabled}`, `DELETE /api/webhooks/:id` (baris
  `webhook_queue` miliknya ikut dihapus; baris `dlq` tetap disimpan dengan
  `webhook_id` menggantung).
- Event dicatat ke `webhook_queue` hanya untuk webhook `enabled=1` yang
  berlangganan event tersebut. Sumber event: OTP masuk (`otp.received`),
  transisi akun `cooling`/`dormant` (`account.cooling`/`account.dormant`),
  router `429 BUDGET token_empty` (`budget.warn`), purge selesai
  (`purge.done`).
- Pengiriman oleh cron `* * * * *`: body JSON, header `x-ts` (detik epoch) dan
  `x-sig` = hex HMAC-SHA256(`secret`, `${x-ts}.${body}`), timeout 10 detik.
  `x-ts`/`x-sig` dihitung ulang pada setiap percobaan dan `signature_ts`
  diperbarui per percobaan. Gagal → retry berjenjang 1, 2, 4, 8, 16 menit
  (maks 5 percobaan); setelah percobaan ke-5 gagal, baris pindah ke `dlq`
  (`status='dead'`, `attempts=5`) dan event `webhook.dead` dicatat. Webhook
  `enabled=0` tidak diantrekan dan tidak dikirim.
- DLQ (Bearer `API_KEY`): `GET /api/dlq` → `{items, count}`;
  `POST /api/dlq/:id/replay` me-nol-kan `attempts` lalu mengirim ulang sekali;
  sukses menandai `status='replayed'` + `replayed_at`; replay ulang item yang
  sudah `replayed` → `409 ALREADY_REPLAYED`.
- Mock provider (`scripts/mock-provider.mjs`): `POST /__hook` memverifikasi
  `x-ts` (±300 detik) dan `x-sig` (HMAC hex secret `s3cret-webhook-01` atas
  `${x-ts}.${rawBody}`) → `200` valid / `401` tidak; `POST /__hook_fail?n=5`
  memaksa 5 kegagalan (500) lalu sukses; counter di `/__stats` (ikut di-reset
  dengan `?reset=1`, termasuk `last_hook_ts`/`last_hook_sig`).
- Bukti di `docs/acceptance/F21.md`.

## Perintah

```bash
npm install                # hono + wrangler + typescript + workers-types
npm run dev                # wrangler dev --local
npm run check              # tsc --noEmit && node scripts/smoke.mjs
npm run verify             # typecheck + smoke + db:verify (satu rangkaian)
npm run smoke              # harness acceptance saja
npm run typecheck          # tsc --noEmit
npm run db:create          # buat D1 aliasfarm (sekali, sudah dijalankan)
npm run db:reset:local     # hapus .wrangler/state lalu migrasi 001-020 + seed dari nol
npm run db:migrate:local   # apply migrasi ke D1 lokal (Fase 1+)
npm run db:verify          # assertion skema (30 tabel + indeks/kolom kunci)
npm run deploy             # wrangler deploy
```

## Layout

```
src/
  index.ts          # Hono app + export { fetch, email, scheduled }
  env.ts            # typing Bindings & Secrets
  http/router.ts    # auth: /api/health publik, /api/login publik+throttle, /api/logout+/api/stream+/api/dashboard/* cookie-only, /api/* mesin (x-api-key/Bearer), /v1/* client key
  http/admin.ts     # app `admin` (rute mesin x-api-key/Bearer) + app `dashboard` (cookie-only + CSRF) (Fase 2–6, M15)
  http/gateway.ts   # /v1/*   (Fase 6/F11: auth client key/ROUTER_KEY; Fase 8: ROUTER_OFF/MAINTENANCE; Fase 11: scope models/chat)
  http/dashboard-page.ts # M15: HTML inline /login & /monitor (tanpa framework/CDN)
  lib/session.ts    # M15: token sesi HMAC(API_KEY,"sess"+ts), cookie af_session/af_csrf, CSRF
  modules/dashboard.ts # M15: overview kartu/failover/token/flag, SSE /api/stream (50 histori + live)
  modules/router.ts    # M13: POST /v1/chat/completions — kandidat §20, failover, refresh 401, streaming, sticky, requests (+ Fase 9: circuit & cache; Fase 11: model_allow, token bucket, provider cap)
  modules/client-keys.ts # M14: client key (af_ + base32), scopes, model_allow, token bucket, revoke, cron reset
  modules/circuits.ts  # M14: circuit breaker per provider (closed/open/half_open), event circuit.*, alert warn
  modules/cache.ts     # M15: cache non-stream — key kanonik sha256, TTL, hit/hits, purge kedaluwarsa
  modules/adapters.ts  # M12: CRUD adapter, validasi base_url/auth_style/auth_name/extra_headers/timeout_ms, testAdapter
  modules/model-map.ts # M12: model_map + alias enabled untuk /v1/models
  modules/purge.ts     # M11: kandidat purge, dry-run, arsip R2 + sha256, tombstone, cron 03:30
  modules/backup.ts    # M18: backup inc/full + manifest sha256, export/import JSON, retensi, drill
  modules/metrics.ts   # M17: rollup metrik 1h/1d (p50/p95 nearest-rank non-cached), retensi requests/metrics
  modules/reports.ts   # M17: laporan cohort & biaya token, ekspor CSV tanpa BOM
  modules/assets.ts    # M6: kartu & telepon, status usable, saran, assign assign_count/cooldown
  modules/credits.ts   # M7: ledger kredit atomik, burn 7 hari, report low throwaway
  modules/rescue.ts    # M10: antrean rescue cooling/dormant, checklist, stale alert
  modules/probes.ts    # M9: probe akun, cron */15, cooling/recovered/dormant, alert latensi
  modules/accounts.ts  # tulis/baca akun, segel rahasia, transisi state, warmup, eligible, cron warmup
  modules/personas.ts  # CRUD persona + usage + proteksi hapus
  modules/providers.ts # CRUD provider + usage + proteksi hapus
  modules/domains.ts   # CRUD domain + cek MX + ringkasan degradasi
  modules/aliases.ts   # M3: createAlias (validasi berurutan, pick domain, recovery) + backfillRecovery
  modules/parsers.ts   # tabel parsers: validasi regex (1 grup, <=200), CRUD
  modules/mail.ts      # M4: handleInboundEmail, ekstraksi OTP, getLatestOtp
  lib/errors.ts     # envelope {error, code, message, detail?}, code = enum tertutup
  lib/events.ts     # recordEvent -> tabel events
  lib/mime.ts       # parser MIME mentah (header, RFC 2047, base64/QP, multipart, HTML)
  lib/otp.ts        # regex fallback \b(\d{4,8})\b
  lib/guard.ts      # batas body 1 MB -> 413 PAYLOAD_TOO_LARGE
  lib/secure.ts     # constant-time compare + bearer parsing
  lib/validate.ts   # parsing bodyBytes + validator field -> VALIDATION detail.field
  lib/flags.ts      # helper boolean kill switch (dibaca dari tabel settings)
  lib/settings.ts   # baca/tulis settings, termasuk key_version
  lib/crypto.ts     # AES-GCM 256, base32/base64, password, backup code, TOTP RFC 6238
  lib/vault.ts      # kunci turunan per key_version + sealSecret/unsealSecret
  lib/dns.ts        # lookup MX via Cloudflare DoH -> Google DoH
  lib/mail.ts       # parsing MAIL_DOMAINS + normalisasi/validasi domain
scripts/
  smoke.mjs         # acceptance harness, fixture dibuat sendiri
  f08-stream-check.mjs # bukti curl -N streaming (manual, menyalakan mock + wrangler dev)
  db-reset.mjs      # hapus .wrangler/state lalu apply migrasi
  db-verify.mjs     # harness assertion skema
  lib/              # d1.mjs, env.mjs, rfc6238.mjs (pembanding TOTP independen)
legacy/             # kode Node lama (browser automation) - read-only, di luar tsconfig
mailfarm/           # Worker lama yang masih live - tidak disentuh sampai Fase 13
```

## Envelope error

```json
{ "error": true, "code": "UNAUTHORIZED", "message": "missing or invalid credentials" }
```

`code` adalah enum tertutup: `UNAUTHORIZED, FORBIDDEN, NOT_FOUND, MODEL_NOT_FOUND, VALIDATION, CONFLICT,
ILLEGAL_TRANSITION, SAME_STATE, NEED_TEST, PROVIDER_SKIP, PROVIDER_LOW_SCORE, PERSONA_REUSED,
ALIAS_TOMBSTONED, NEED_SECOND_DOMAIN, INSUFFICIENT_CREDIT, ALREADY_REPLAYED, PAYLOAD_TOO_LARGE, ROUTER_OFF,
MAINTENANCE, NO_ACCOUNT, NO_DOMAIN, CHECKSUM_MISMATCH, DECRYPT_FAILED, ALL_FAILED, BUDGET, INTERNAL`.
Tidak ada stack trace dan tidak ada pesan internal Cloudflare yang bocor ke respons.

## Secret

Hanya di `wrangler secret` (produksi) dan `.dev.vars` (lokal, gitignored):

`VAULT_KEY` (atau ring `VAULT_KEYS`), `API_KEY`, `ROUTER_KEY`, `WEBHOOK_SECRET`,
`TELEGRAM_TOKEN`, `TELEGRAM_CHAT`, `FORWARD_TO`.

Non-secret: `MAIL_DOMAINS` (JSON array di `wrangler.jsonc` `vars`).
`min_score`, `router_enabled`, `purge_enabled`, `maintenance` tinggal di tabel `settings`
supaya kill switch bisa live tanpa redeploy (lihat `PLAN.md` §5.3).

## CI

`.github/workflows/ci.yml` berjalan pada `push` ke `main` dan **semua**
`pull_request`, satu job bernama `verify`. Langkah berurutan (gagal di langkah
mana pun = job gagal):

1. `actions/checkout`
2. `actions/setup-node` Node 22 (cache npm; wrangler 4.173 mensyaratkan
   Node.js ≥ 22.19.0)
3. `npm ci`
4. Siapkan `.dev.vars` dari `.dev.vars.example` dengan nilai dummy — `cp
   .dev.vars.example .dev.vars` lalu `sed` mengganti `API_KEY`, `ROUTER_KEY`,
   `VAULT_KEY`, `WEBHOOK_SECRET`, `TELEGRAM_TOKEN` ke nilai dummy; baris kosong
   dicacah dengan `grep -c '^[A-Z_]*=.' .dev.vars` sebagai bukti file terisi.
   Langkah ini memastikan `.dev.vars.example` memuat semua kunci yang dibutuhkan
   smoke dan clone bersih tidak gagal karena file gitignored.
5. `npm run db:reset:local` — menghapus `.wrangler/state`, apply migrasi
   `001`–`020` dari nol, lalu seed `002` (idempoten, `INSERT OR IGNORE`)
6. `npm run check` — `tsc --noEmit` + `node scripts/smoke.mjs`
7. `npm run db:verify` — assertion skema (30 tabel aplikasi + indeks/kolom kunci)

`npm run verify` menjalankan rangkaian yang sama secara lokal dalam satu
perintah (`typecheck` + `smoke` + `db:verify`), setelah `db:reset:local`.

**Syarat hijau sebelum merge:** CI harus hijau seluruhnya (ketujuh langkah exit
0). Smoke butuh port bebas di `127.0.0.1`: `8787` (wrangler dev, bisa digeser
lewat `SMOKE_PORT`), `8788` (mock provider), serta `8790`/`8791` untuk server
aux Fase 14; jangan jalankan dua smoke bersamaan di mesin yang sama. Smoke
membuat `.dev.vars` dari `.dev.vars.example` bila belum ada (gitignored).

### Visibilitas repo, branch protection, dan hook lokal

- **Visibilitas repo: PRIVATE** (keputusan pemilik repo, 2026-12-20).
- **Branch protection tidak diaktifkan** — akun GitHub Free tidak mendukung
  branch protection untuk repo privat.
- **Gantinya:** `.githooks/pre-push` menjalankan `npm run verify` sebelum push,
  dan `core.hooksPath` diset ke `.githooks` (keduanya di-commit). Clone baru
  mengaktifkannya dengan `git config core.hooksPath .githooks`. Di Windows
  (MinGit) hook memanggil `npm.cmd` bila ada — skrip `npm` POSIX memicu WSL
  bash yang salah di mesin ini; di POSIX tetap memakai `npm`.

## Deviasi yang dicatat

1. `scripts/smoke.mjs` membuat `.dev.vars` dari `.dev.vars.example` bila belum ada,
   supaya tes 413 reproducible dari clone bersih. File itu gitignored.
2. `MAIL_DOMAINS` juga ada di `.dev.vars.example`, jadi saat `--local` ia muncul sebagai
   Secret (menimpa `vars`). Di produksi nilainya datang dari `vars`.
3. Tabel `migrations` (aplikasi) berdampingan dengan `d1_migrations` (wrangler) — dibahas
   di `PLAN.md` §4.3.
4. `package.json` punya field `allowScripts` (`esbuild`, `workerd`) karena npm di mesin ini
   memblokir postinstall paket tersebut secara default. Tanpa itu `wrangler dev` tidak bisa
   jalan. Field ini bukan dependency tambahan.
5. Blok D1 di `wrangler.jsonc` memakai `migrations_pattern` = `migrations/!*.down.sql`
   supaya `001_init.down.sql` (dipakai drill Fase 14 dan `scripts/db-reset.mjs`) tidak
   pernah dijalankan sebagai migrasi naik. Tanpa field itu wrangler menjalankan semua
   `migrations/*.sql` berurutan, termasuk file down.
6. `accounts.session_pin` ada di luar daftar kolom PRD §7 — dipakai untuk sticky
   `x-session-id` (PLAN §5.9), sudah disetujui operator.
7. `POST /api/accounts` selalu menerbitkan password 24 karakter, secret TOTP 20 byte,
   dan 10 backup code sekaligus; klien tidak boleh mengirim `password` atau
   `totp_secret` sendiri (ditolak `VALIDATION`, `detail.field = "secrets"`). PRD tidak
   menentukan siapa yang membangkitkan rahasia; dipilih Worker supaya tidak ada jalur
   masuk rahasia lemah dari operator.
8. Nama kunci vault mengikat `settings.key_version`:
   `SHA-256("aliasfarm:vault:v<key_version>:" + VAULT_KEY)`. Ciphertext lama tetap
   terbuka selama versinya tidak berubah, jadi rotasi `VAULT_KEY` (Fase 21) wajib
   menyegel ulang seluruh baris, bukan hanya menukar nilai secret.
9. `domains.mx_ok` hanya bisa menjadi 1 lewat `POST /api/domains/:domain/check`
   (DNS-over-HTTPS: Cloudflare lalu Google sebagai fallback). `POST /api/domains`
   selalu mulai dari `mx_ok = 0`. Satu domain `primary` dan satu `standby` aktif
   sekaligus; role yang masih dipakai harus di-`retired_at` dulu. Field `served`
   pada respons = domain ada di `MAIL_DOMAINS`.
10. `PATCH /api/accounts/:id` di Fase 3 hanya menerima `persona_id` (angka ≥1 atau
   `null`); Fase 5 menambah `warmup_day`, `daily_quota`, `max_concurrency`.
11. Fase 4 menambah kode error baru ke enum tertutup: `NO_DOMAIN` (503) untuk "tidak
   ada domain sehat", serta `PROVIDER_SKIP`, `PROVIDER_LOW_SCORE`, `PERSONA_REUSED`,
   `NEED_SECOND_DOMAIN` (semuanya 409) untuk kegagalan spesifik M3/backfill. Spesifikasi
   menyebut kode-kode itu apa adanya; menaruhnya di `code` (bukan hanya `detail.code`)
   menjaga aturan "satu penanda error per respons". Semua `VALIDATION` kini 422
   (amandemen pra-Fase 6); override khusus regex parser sudah dihapus.
12. Alias disimpan sebagai alamat lengkap `local@domain` (sesuai fixture `db-verify`),
   huruf kecil. Format local-part: `{provider}-{8 char}` dengan alfabet
   `bcdfghjklmnpqrstvwxyz234567` (tanpa a/e/i/o/0/1), dibangkitkan `crypto.getRandomValues`.
   `email` di respons = `alias`.
13. Pemilihan domain mengikuti urutan SPEC: `role=primary` sehat dulu, baru `standby`,
   masing-masing urut jumlah alias aktif paling sedikit (seri: nama domain). Karena itu
   primary tetap terpilih meski sudah punya lebih banyak alias daripada standby.
14. Smoke Fase 4 menandai domain sehat (`mx_ok=1, health='ok'`) langsung di D1 lokal
   setelah domain dibuat lewat API, sebab `example.test` tidak punya MX nyata dan
   `mx_ok` hanya dinaikkan oleh `check` DoH. Email diuji lewat endpoint local explorer
   Miniflare `POST /cdn-cgi/local/explorer/api/local/email/routing/send?worker=aliasfarm`
   (bukan rute HTTP baru di Worker); bukti forward dibaca dari log wrangler
   (`Email handler forwarded message`).
15. Fase 5 menambah kode error `ILLEGAL_TRANSITION` dan `SAME_STATE` (keduanya 409)
   dengan `detail: {from,to}`; nilai `to` yang bukan state dikenal menjadi 422
   `VALIDATION` `detail.field = "to"` (semula 400 sebelum amandemen pra-F6). Semua
   perubahan `accounts.state` (manual maupun trigger email/cron) lewat satu fungsi
   `transitionAccount()`.
16. Migrasi `003_accounts_warmup.sql` membangun ulang tabel `accounts` tanpa data
   hilang: CHECK `warmup_day` dilonggarkan dari 1..7 menjadi 1..31 (amandemen
   pra-F6 menaikkan batas atas 30 → 31; cron harus bisa membaca `warmup_day > 7`
   untuk `warm→active`), dan `daily_quota` menjadi nullable (NULL = kuota efektif 0,
   akun tidak eligible).
17. Fase 5 menafsirkan "kredensial lengkap" untuk `verified→onboarded` sebagai
   `password_ct` + `password_iv` tersegel **dan** minimal satu kredensial lain
   (TOTP, backup code, atau access/refresh token). `GET /api/accounts/eligible`
   menerapkan seluruh syarat PRD §20 (state warm/active, health ok, token ada,
   cooldown lewat, `inflight < max_concurrency`) plus `used_today < effective_quota`;
   `effective_concurrency` dibatasi 1 saat `warmup_day < 3`. Smoke menjalankan cron
   lewat `wrangler dev --test-scheduled` + `GET /__scheduled?cron=...` dan memberi
   `access_token` fixture langsung di D1 lokal (token belum diterbitkan provider nyata).
18. Amandemen pra-Fase 6: (a) `idx_accounts_due ON accounts (state, warmup_day, last_checked)`
    ditambahkan di akhir `003_accounts_warmup.sql` agar selamat dari rebuild dan
    diuji `db-verify`; (b) semua `VALIDATION` menjadi 422 lewat `ERROR_STATUS`;
    (c) `warmup_day` 1..31 di migrasi, PATCH, dan `db-verify` (uji 32); (d) envelope
    `{error:boolean, code, message, detail?}` diverifikasi smoke pada ≥ 4 kode
    (`UNAUTHORIZED`, `NOT_FOUND`, `PAYLOAD_TOO_LARGE`, `VALIDATION`, `CONFLICT`).
19. Fase 6 (M12) membebaskan `GET /v1/models` dari kill switch (metadata, bukan
    trafik); rute `/v1/*` lain tetap 503 `ROUTER_OFF`/`MAINTENANCE`. Respons hanya
    alias `model_map.enabled = 1` dalam bentuk `{object:"list", data:[{id,object:"model"}]}`;
    auth client key menyusul Fase 11. Catatan `F00.md` sudah diamandemen.
20. Fase 6 menambah kode error `NEED_TEST` (409): `enabled=1` hanya boleh setelah
    `last_test_status` 2xx. `base_url` wajib https, kecuali loopback `http://localhost`,
    `http://127.0.0.1`, `http://[::1]` untuk mock smoke (port 8788,
    `scripts/mock-provider.mjs`). `extra_headers` disimpan sebagai string JSON
    (input boleh string JSON atau objek; divalidasi ≤ 20 pasangan string) dan
    ditampilkan sebagai objek di respons. `POST /api/adapters/:slug/test` selalu
    menjawab 200 `{status, ms, snippet, adapter:{provider_slug,last_test_at,last_test_status}}`
    (plus `error?` bila fetch gagal); `snippet` dipotong ≤ 200 byte.
21. Fase 6 menambah migrasi `004_adapters_test.sql` (`adapters.last_test_at`,
    `adapters.last_test_status` lewat `ALTER TABLE ... ADD COLUMN`); `GET /api/model_map`
    ditambahkan sebagai pelengkap `POST /api/model_map` (POST tidak punya cara membaca
    ulang). Alias wajib `{provider}/{nama}` dengan segmen provider = `provider_slug`.
22. Perbaikan pasca-F6: index `ix_accounts_pick` (didefinisikan di
    `001_init.sql` dan rebuild `003_accounts_warmup.sql`) di-rename menjadi
    `idx_accounts_pick`; `003` menambah `idx_accounts_token ON accounts (token_expires_at)`;
    `db-verify` mewajibkan keduanya (`PRAGMA index_list(accounts)`) dan EXPLAIN
    §20 menjadi `SEARCH a USING INDEX idx_accounts_pick`. `PATCH /api/adapters/:slug`
    mengosongkan `last_test_status` bila `base_url`/`auth_style`/`auth_name`/`extra_headers`
    berubah (nilai berbeda), sehingga `enabled=1` sesudahnya (termasuk patch yang
    sama) → 409 `NEED_TEST` sampai tes ulang. `GET /api/adapters/:slug` ditambahkan
    sebagai pasangan DELETE (200 lalu 404).
23. Fase 7 (M9) menambah `migrations/005_probes.sql` (`accounts.cooling_at`;
    `probe_streak` sudah ada di 001/003), `src/modules/probes.ts`, rute
    `POST /api/accounts/:id/probe`, dan `GET /health?code=&delay=` + `POST /refresh`
    + `GET /__stats` di mock. Refresh 401 memakai `providers.refresh_url`
    (POST `{refresh_token}`); seed masih `NULL` (TODO.md §1) sehingga tanpa
    `refresh_url` 401 langsung dihitung gagal. Anomali latensi: baseline 7 hari
    di luar 1 jam terakhir, p95 dihitung di Worker, dedupe satu alert aktif per
    provider. `outcome` = `ok|recovered|throttled|misconfig|failed|cooling|skipped`.
24. Perbaikan putaran kedua F7 (tercatat juga di `docs/acceptance/F08.md`):
   (index) `ix_accounts_probe`, `ix_accounts_provider`, `ix_accounts_cooldown`
    di-rename menjadi `idx_accounts_*` di `001_init.sql` dan rebuild
    `003_accounts_warmup.sql`; `db-verify` mewajibkan ketujuhnya. (perilaku)
    probe akun `state='created'` → 409 `ILLEGAL_TRANSITION`
    `{from:"created", to:"probe"}`; provider tanpa `health_url`/adapter enabled →
    200 `{status:null, ms:0, outcome:"skipped"}` tanpa update DB/event; PASS 98
    smoke mencetak `fail_count_before`/`fail_count_after` dan meng-assert sama
    (nilai awal 2 diset fixture baris itu); assert `probe_streak=0` setelah 500.
25. Fase 8 (M13) menambah `migrations/006_sticky.sql` (tabel `sticky` +
    `idx_sticky_expires`, `idx_sticky_provider`; total 27 tabel) dan
    `src/modules/router.ts`; `gateway.ts` kini memasang `guardTraffic` pada
    `POST /v1/chat/completions` dan `all('*')` (urutan auth `ROUTER_KEY` →
    `router_enabled=0` 503 `ROUTER_OFF` → `maintenance=1` 503 `MAINTENANCE`);
    `GET /v1/models` tetap publik tanpa auth (keputusan Fase 6). Kode error
    `MODEL_NOT_FOUND` (404) ditambahkan; `MODEL_NOT_FOUND` juga dipakai untuk
    alias `enabled=1` dengan `upstream_model` NULL/kosong (tidak pernah mengirim
    alias sebagai model upstream). `x-router-account` = `String(id).slice(-4)`
    tanpa zero-padding. Kandidat §20 di-`LIMIT 5`, dipakai maks 3 akun berbeda;
    klaim `inflight` atomik (`UPDATE ... WHERE inflight < max_concurrency`).
    401 → `POST providers.refresh_url` sekali per akun (sukses → simpan
    `access_token` + retry akun sama; gagal → `fail_count++` + failover, baris
    `requests` `status=401, err='refresh_failed'`); 429 → `cooldown_until` +15
    menit; timeout/network/5xx → `fail_count++`; 4xx lain diteruskan langsung
    tanpa failover; 2xx → `used_today++`, `used_total++`, `last_used=now`.
    Streaming: chunk pertama dibaca sebelum sukses (failover masih boleh bila
    belum ada byte), chunk diteruskan apa adanya via `ReadableStream`, error
    setelah byte terkirim ditutup dengan `data: {"error":{"message":"upstream
    stream error","attempts":N}}`; `used_today++` dicatat saat chunk pertama
    diterima, baris `requests` saat stream selesai/error/cancel. Sticky:
    `x-session-id` di-hash SHA-256, berlaku 10 menit, hanya dipakai bila akun
    masih lolos kandidat §20. Mock: `Authorization: Bearer code:NNN[;delay=MS]`,
    `stream:true` 5 chunk `@200ms` + `[DONE]`, `model` respons = model yang
    diterima di body, `/refresh?code=NNN&token=NAME` (default 401). Bukti
    `curl.exe -N` ada di `scripts/f08-stream-check.mjs` + `F08.md` §2d.
26. Fase 9 (M14/M15) menambah `src/modules/circuits.ts` + `src/modules/cache.ts`
    (tanpa migrasi baru; `circuits`/`cache` sudah ada di `001_init.sql`, total 27
    tabel) dan rute admin `GET /api/circuits`, `POST /api/circuits/:slug/reset`,
    `DELETE /api/cache`; cron `0 * * * *` menjalankan `purgeExpiredCache`.
    `x-cache` hanya `on`/`refresh` (absen = off); miss tidak mengirim header
    `x-cache`; hit mengirim `x-cache: hit` + `x-router-provider`, tanpa
    `x-router-attempts`/`x-router-account`, `used_today` tidak naik, event
    `cache.hit`. Key cache memakai `messages` kanonik + `temperature` saja. Baris
    `circuits` dibuat saat kegagalan pertama atau reset manual (`INSERT OR
    IGNORE`). Threshold 5 gagal/60 dtk dihitung dari event `circuit.fail`; alert
    `warn` satu per episode `opened_at`. Saat circuit terbuka di tengah request,
    sisa akun tidak dicoba → 503 `NO_ACCOUNT` `detail.reason="circuit_open"` +
    `Retry-After` (1–30 dtk). Probe `half_open` yang 4xx/401 melepas kunci probe.
    Mock `/__stats` menambah `upstream_calls` (ikut reset) dan header
    `x-mock-pad: N` untuk uji body > 256 KB. Bukti di `docs/acceptance/F09.md`.
27. Fase 10 (M19) menambah `src/lib/secure.ts` + `src/lib/vault.ts` (ring
    `VAULT_KEYS`) + `src/modules/vault-rotate.ts` + `src/modules/router-key.ts`,
    migrasi `007_key_version.sql` (`accounts.key_version`, total 27 tabel), rute
    admin `POST/GET /api/vault/rotate`, `POST/GET /api/keys/rotate-router`, dan
    `POST /api/internal/probe-500` (debug catch-all 500). Kode error baru:
    `KEY_MISSING` (503). Rotasi router menyimpan `router_key_prev` +
    `router_key_prev_expires` di `settings` (bukan `env`), grace 24 jam; setelah
    kedaluwarsa kunci lama 401. `routerKeyMatches` memakai `timingSafeEqual`
    (hash SHA-256 dulu, XOR penuh, tanpa `break`). Body guard membaca body
    chunked bertahap dan melempar 413 begitu total > 1 MB tanpa menunggu
    `Content-Length`. Unit test konstant-waktu di `scripts/unit-secure.mjs`
    (dikompilasi via tsc ke folder sementara). Bukti di `docs/acceptance/F10.md`.
28. Fase 11 (M14) menambah migrasi `008_client_keys.sql` (`client_keys.tokens`
    REAL NOT NULL DEFAULT 0, `client_keys.refilled_at` TEXT; total 27 tabel) dan
    `src/modules/client-keys.ts`, rute admin `POST/GET /api/client_keys` +
    `DELETE /api/client_keys/:key`. Key disimpan penuh di D1 (`client_keys.key`),
    tetapi GET hanya mengembalikan `key_masked` (`af_...` + 6 akhir). `POST`
    mengembalikan `{key, client_key}`; `key` hanya ada di respons 201 itu.
    Validasi `POST` memakai 422 `VALIDATION` `detail.field` (`scopes`,
    `model_allow`, `daily_cap`). ROUTER_KEY diperlakukan sebagai master di
    `/v1/*` (semua scope, tanpa bucket, tanpa `model_allow`) agar rotasi
    Fase 10 dan tes F8/F9/F10 tetap jalan; `/v1/models` kini wajib kredensial
    (tanpa auth 401). Provider cap dihitung dari `SUM(accounts.used_today)`
    provider tersebut; cron `0 0 * * *` (ditambahkan ke `wrangler.jsonc`)
    me-reset token key + `used_today` key/akun. Bukti di
    `docs/acceptance/F11.md`.
29. Fase 11 closure + Fase 12 (M15) menambah migrasi `009_client_key_tokens_int.sql`
    (rebuild tabel `client_keys` agar `tokens INTEGER NOT NULL DEFAULT 0`; nilai
    pecahan lama di-floor) dan berkas `src/lib/session.ts`,
    `src/modules/dashboard.ts`, `src/http/dashboard-page.ts`. Closure Fase 12
    memisahkan dua kelas auth: rute mesin (`/api/accounts*`, `/api/model_map*`,
    `/api/adapters*`, dst.) hanya menerima `x-api-key`/`Bearer API_KEY` (cookie
    sesi saja → 401), sedangkan rute dashboard (`/api/dashboard/*`, `/api/stream`,
    `/api/logout`) hanya menerima cookie sesi `af_session` (plus `x-csrf` == cookie
    `af_csrf` pada mutasi). Sesi stateless di cookie (`HMAC(API_KEY,"sess"+ts)`,
    TTL 12 jam, `Secure` — di `wrangler dev` lokal atribut tetap dikirim dan
    dicek lewat header `Set-Cookie`). Login ditambah throttle: 3 gagal/60 dtk per
    IP → delay 1 detik (tabel `login_failures`, migrasi
    `010_login_failures.sql`). SSE memakai polling D1 tiap 1 detik di dalam
    `ReadableStream` (tanpa Durable Object) dan peta koneksi aktif per sesi di
    level modul isolate; heartbeat `: heartbeat` tiap 15 detik. Toggle `model_map`
    memakai `PATCH /api/dashboard/model_map/:provider/:model` (versi mesin tetap
    ada) agar alias ber-slash tidak perlu di-encode. Bukti di
    `docs/acceptance/F12.md`.
30. Fase 13 (M11 purge & arsip) menambah migrasi `011_purge_tombstones.sql`
    (tabel `tombstones` — kolom persis `id, alias, provider_slug, reason,
    archive_key, deleted_at`, indeks `ix_tombstones_alias` dan
    `ix_tombstones_deleted`; total 29 tabel), `src/modules/purge.ts`, rute
    `POST /api/purge` + `GET /api/internal/r2-check`, dan cron `30 3 * * *`.
    Keputusan/deviasi: (a) pembeda throwaway/durable diambil dari
    `providers.trial_kind`; `unknown` diperlakukan non-throwaway agar tidak
    menghapus akun yang mungkin berharga. (b) `bytes_estimate` = jumlah byte
    UTF-8 dari JSON baris akun yang akan diarsipkan. (c) sha256 arsip disimpan
    di `customMetadata.sha256` objek R2, respons apply, dan event
    `purge.done`; skema tombstone tetap 6 kolom tanpa kolom sha256.
    (d) Pembersihan tombstone > 90 hari hanya terjadi saat apply (dry-run
    tidak boleh menulis D1). (e) `dormant_at` diisi `datetime('now')` saat
    transisi ke `dormant` (sebelumnya kolom ada tetapi tak pernah diisi).
    (f) `POST /api/alias` menerima field `alias` opsional (huruf kecil,
    domain sehat terdaftar) untuk menguji larangan pakai ulang 30 hari;
    tanpa field itu perilaku lama tidak berubah (alias acak juga melewati
    cek tombstone). (g) `r2-check` adalah rute support/tes berpagar Bearer
    `API_KEY` (preseden `POST /api/internal/probe-500`). Bukti di
    `docs/acceptance/F13.md`.
31. Closure Fase 13 menambah `purge_once` (sekali pakai, `purge_enabled` tidak
    direset), `db.batch` hapus orphan `requests` + `otps` bersama akun +
    tombstone, mock kegagalan R2 (`POST /api/internal/purge-apply-r2-fail`),
    dan validasi alias manual. Fase 14 (M18 backup & DR) menambah migrasi
    `012_backups_dr.sql` (`backups.kind TEXT NOT NULL DEFAULT 'full'`,
    `backups.drill_at TEXT`; tabel `backups` sudah ada sejak `001`, total tetap
    29 tabel), `src/modules/backup.ts`, rute `GET /api/export`,
    `POST /api/import`, `POST /api/backup`,
    `GET /api/internal/backup-check`, `POST /api/internal/backup-drill`,
    cron `0 * * * *` (inc) + `0 4 * * *` (full), kode error
    `CHECKSUM_MISMATCH` (422), dan `RESTORE.md`. Keputusan/deviasi:
    (a) dump SQL data-only (tanpa DDL) karena restore selalu menerapkan migrasi
    dulu ke DB kosong; (b) manifest disimpan terpisah sebagai
    `<key>.manifest.json` dengan `files[0].sha256` = sha256 file SQL;
    (c) `importExport` memverifikasi sha256 atas byte body mentah sebelum
    menulis; (d) retensi berjalan di setiap `runBackup`; (e) snapshot diambil
    sebelum upsert baris `backups` milik backup itu sendiri; (f) backup manual
    menerima `at` + `prune=0` untuk fixture retensi; (g) dua rute internal baru
    berpagar Bearer `API_KEY`. Bukti di `docs/acceptance/F14.md`.
32. Fase 15 (M2 domain pool) + policy backup/DR (keputusan operator 19 Des):
    (a) payload backup/export/import dienkripsi AES-256-GCM dengan kunci
    turunan `VAULT_KEY` versi 1, nonce 12 byte di awal, sha256 atas ciphertext,
    manifest tetap plaintext (`v2`); (b) drill dan import memverifikasi sha256
    ciphertext **sebelum** menulis apa pun — mismatch `422 CHECKSUM_MISMATCH`,
    tag GCM rusak `422 VALIDATION`, keduanya tanpa menyentuh baris/file;
    (c) file `inc` > 5 MB menulis event `backup.large`; (d) domain health
    memakai `down` (bukan `dead`), cron `0 */6 * * *` + cek manual, event
    transisi `domain.mx_ok`/`domain.mx_fail`; (e) fallback ke `standby`
    mencatat `domain.degraded` dengan dedupe 1 jam per domain standby; tanpa
    domain sehat `503 NO_DOMAIN`; domain retired dikecualikan dari pemilihan
    tetapi inbox tetap hidup; (f) `routes :domain` diganti `:id` (nilai tetap
    nama domain). Bukti di `docs/acceptance/F15.md`.
33. Follow-up Fase 15 + Fase 16 (M16 alert & insiden): (a) kunci backup
    didekripsi via HKDF-SHA256 (`aliasfarm-backup-v2`, salt=info) sehingga
    terpisah dari vault key; (b) payload JSON polos v1 diimpor tanpa dekripsi
    dan file tanpa `manifest.crypto` dibaca plaintext oleh `backup-check`/drill;
    (c) tag GCM gagal → `422 DECRYPT_FAILED`; (d) `backup.large` dedupe satu
    per hari per key; (e) drill menerima `sha256` eksplisit → mismatch
    `422 CHECKSUM_MISMATCH`; (f) `alerts` menambah `error`,
    `suppressed_count`, `attempts`, `created_at` (migrasi 013); ambang
    `alert_min_severity`, dedupe 30 menit, silence per-alert, cron tiap menit
    kirim Telegram max 5 percobaan, insiden membuka alert `crit` + timeline
    append-only, banner dashboard hanya insiden terbuka. Bukti di
    `docs/acceptance/F16.md`.
34. Follow-up Fase 16 + Fase 17 (M17 metrik & laporan): (a) salt HKDF backup
    acak 16 byte di `settings.backup_salt` (dibuat sekali), envelope v3
    `AFB3`+salt+nonce+ciphertext agar export portabel ke DB kosong, payload
    lama tanpa magic tetap didekripsi dengan salt tetap lama; (b) `crit` tidak
    di-dedupe, `alert.dead` sekali per alert, `?failed=1`, limit default 100
    maks 500, retensi alert 90 hari; (c) `metrics_rollup` diberi
    `bucket_start` di PK (migrasi 014), rollup `1h` idempoten tiap jam dan
    merge `1d` + retensi (`requests` 30 hari, `metrics_rollup` 400 hari) tiap
    hari, persentil nearest-rank; (d) laporan cohort & cost (hari kosong 0)
    serta CSV header tetap tanpa BOM; cron jam/hari memakai slot
    `0 * * * *`/`0 0 * * *` yang sudah ada. Bukti di
    `docs/acceptance/F17.md`.
35. Perbaikan Fase 17 + Fase 18 (M6 kartu & telepon): (a) p50/p95 rollup
    hanya dari `requests.cached=0`, `requests`/`tokens` tetap menghitung
    semua, bucket menyimpan `cached`; (b) fixture cohort memakai hari penuh
    (created -10 hari, dormant -3 hari) dan mencetak nilai mentah +
    selisihnya; (c) status `usable` dihitung saat baca (`expired` → 
    `exhausted` → `cooldown`), kartu kedaluwarsa tak pernah disarankan;
    (d) assign menaikkan `uses` + `cooldown_until = now + cooldown_minutes`
    (default 60), `409 ASSET_EXHAUSTED` untuk habis/cooldown/kedaluwarsa;
    (e) hapus kartu/telepon me-reset `card_id`/`phone_id` akun ke NULL;
    (f) migrasi 015. Bukti di `docs/acceptance/F18.md`.
36. Penutupan Fase 18 + Fase 19 (M7 ledger kredit): (a) kartu kedaluwarsa →
    `409 ASSET_EXPIRED`, terpisah dari `ASSET_EXHAUSTED`; (b) `uses` diganti
    `assign_count` (migrasi 016); (c) `cooldown_minutes` valid 1..10080;
    (d) assign `card_id` tak ada → 404, assign kartu+telepon sekaligus 200,
    DELETE kartu di 2 akun me-reset keduanya; (e) migrasi 017 menambah
    `accounts.credit_balance` + `credits_ledger.id` AUTOINCREMENT + indeks
    `account_id`; (f) mutasi kredit menolak saldo negatif dengan
    `409 INSUFFICIENT_CREDIT` kecuali `reason=adjust`, `credit_balance`
    selalu = `balance_after` entri terakhir; (g) `/burn` memakai total delta
    negatif 7 hari; `/api/report/low` hanya throwaway saldo 0. Bukti di
    `docs/acceptance/F19.md`.
37. Penutupan Fase 19 + Fase 20 (M10 rescue queue): (a) `days_until_zero`
    `null` bila saldo <= 0 atau laju 0; (b) `POST /credits` memvalidasi
    `delta` bilangan bulat != 0 dan `reason` 1..64 (`422`), serta memakai
    batch atomik (10 request paralel +1 → saldo 10, `balance_after` 1..10
    unik); (c) burn mengabaikan entri lebih dari 7 hari; (d) migrasi 018
    membangun ulang `rescue_queue` dengan `id` PK + `closed_at` + unique
    parsial satu item terbuka per akun; (e) enqueue otomatis dari transisi
    ke `cooling`/`dormant` dengan checklist default, idempoten; `done`
    mengaktifkan akun kembali + event `rescue.done`, `abandoned` membiarkan
    dormant + event `rescue.abandoned`; (f) item terbuka > 14 hari → alert
    warn `rescue.stale` sekali; (g) dashboard menampilkan panel rescue dengan
    tombol Ambil/Selesai. Bukti di `docs/acceptance/F20.md`.
38. Penutupan Fase 20 + Fase 21 (M20 webhook & DLQ): (a) migrasi 019 menambah
    `rescue_queue.closed_by`; penutupan manual `closed_by='manual'`, penutupan
    otomatis oleh `probe.recovered` `closed_by='probe'` + event `rescue.auto`;
    `done` pada akun `purged` tidak mengubah state akun; (b) PATCH rescue
    menolak `state` di luar `working|done|abandoned` dan `checklist` bukan
    array string dengan `422 VALIDATION`; (c) migrasi 020 menambah
    `webhook_queue` (total 30 tabel aplikasi) serta `dlq.status` default
    `'dead'` dan `dlq.replayed_at`; (d) URL webhook wajib `https`, dengan
    pengecualian `http://localhost` / `127.0.0.1` untuk pengembangan lokal
    (mock); (e) `x-sig` memakai hex murni HMAC-SHA256 atas `x-ts.body` (bukan
    format `sha256=` milik helper lama), toleransi receiver 300 detik;
    (f) retry 1/2/4/8/16 menit, setelah 5 kegagalan pindah ke `dlq` + event
    `webhook.dead`; replay me-nol-kan `attempts`, mengirim ulang sekali, dan
    menandai `replayed`/`replayed_at`; (g) webhook disabled tidak diantrekan
    maupun dikirim. Bukti di `docs/acceptance/F21.md`.
39. Catatan drift skema pasca-Fase 21: `webhook_queue` (tabel ke-30) dan kolom
    `dlq.status`/`dlq.replayed_at` ditambahkan lewat migrasi `020`, di luar
    daftar 29 tabel awal di `PLAN.md` §4.3; `db-verify` dan smoke memakai
    angka 30. `x-ts`/`x-sig` dihitung ulang tiap percobaan retry (kolom
    `webhook_queue.signature_ts` menyimpan ts percobaan terakhir). `DELETE
    /api/webhooks/:id` menghapus antrean milik webhook tetapi membiarkan baris
    `dlq` dengan `webhook_id` menggantung (tanpa FK). Replay DLQ kedua →
    `409 ALREADY_REPLAYED`. Secret webhook wajib 16..128 karakter (mock
    memakai `s3cret-webhook-01`). Seed `002_seed.sql` tetap idempoten; CI
    (`ci.yml`, `npm run verify`) menjaga migrasi dari nol + smoke + db:verify.
    Bukti di `docs/acceptance/F22.md`.
