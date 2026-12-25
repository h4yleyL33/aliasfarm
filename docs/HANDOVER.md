# HANDOVER — aliasfarm v2.0

## 1. Fase terakhir yang lulus

- **Fase 40 - optimasi CPU router tahap 2 (Error 1102 Cloudflare Free)** selesai:
  lanjutan Fase 39 karena CPU masih 10–27 ms di atas limit Free 10 ms.
  Optimasi: `timingSafeEqual` murni JS tanpa WebCrypto, body `arrayBuffer()`
  saat `content-length` ada, auth+kill switch gateway masuk batch D1
  pra-upstream bersama pulihkan inflight basi + konfigurasi rute + klaim
  atomik kandidat teratas (`UPDATE ... RETURNING`); daftar 60 kandidat baru
  dibaca saat failover; penalti/cooldown + release inflight + log digabung 1
  batch; cache parse `extra_headers`/`extra_body`; `bodyText` upstream sekali
  bangun. Worker produksi versi
  `394f2c87-b608-45b7-ab96-cb814ee43216`; uji produksi `HTTP 200`: stream=true
  8 request avg 6.3 ms (2–17 ms, outlier cold), stream=false 4 request avg
  3.8 ms (3–4 ms). Verifikasi `smoke` 269 pass / 0 fail; `db:verify` lulus.
  Bukti: `docs/acceptance/F40.md`.
- **Fase 39 - optimasi CPU jalur router (Error 1102 Cloudflare Free)** selesai:
  `503` berulang di OpenCode ternyata HTML Cloudflare Error 1102
  (`Worker exceeded resource limits`; 53 kejadian sejak 20 Des 2026) karena
  plan Free limit CPU 10 ms per invocation, sementara request router memakai
  CPU ~16–56 ms. Optimasi: 1 query settings untuk auth+kill switch, 1 query
  JOIN `model_map`+`adapters`+`providers`+`circuits`, state circuit dari JOIN,
  batch D1 untuk pemulihan inflight+kandidat+sticky dan untuk tulis sukses
  (akun+sticky+log+release), tabel rute statis dikompilasi sekali, body satu
  chunk tanpa salinan. Worker produksi versi
  `6225c86d-892f-4582-9903-fb3165e1dea1`; uji produksi `HTTP 200`, CPU chat
  kecil 10–23 ms (sebelumnya 28–56 ms), health 5 ms. Verifikasi `smoke`
  269 pass / 0 fail; `db:verify` lulus. Bukti: `docs/acceptance/F39.md`.
- **Fase 38 - failover otomatis 403 IP allowlist TokenRouter** selesai: saat
  upstream membalas `403 IP access denied` (API key allowlist tidak mencakup
  IPv6 egress Cloudflare `2a06:98c0:3600::103`), router men-cooldown akun
  `+1 hari`, mencatat event `account.ip_denied`, `requests.err = 'ip_denied'`,
  lalu failover ke akun berikutnya; 403 biasa tetap diteruskan ke klien.
  Worker produksi versi `7df2b54b-1bcd-41e0-ab5a-d98d82e3c8e5`; uji produksi
  nyata: akun `6` kena 403 `IP_NOT_ALLOWED` -> failover ke akun `152` ->
  `HTTP 200` dengan `x-router-attempts: 2`. Verifikasi `smoke` 269 pass /
  0 fail; `db:verify` lulus. Bukti: `docs/acceptance/F38.md`.
- **Fase 37 - error router jelas untuk `circuit_open` / upstream 503** selesai:
  `503 NO_ACCOUNT circuit_open` kini memuat `circuit_state`, `fails`,
  `retry_after`, `last_error`, `last_upstream_status`, `last_upstream_code`,
  dan `last_upstream_message`; `502 ALL_FAILED` memuat detail serupa +
  `attempts`. `message` menyebut error terakhir (mis.
  `provider circuit is open after upstream failures (last error: http_503 bad_response_status_code)`).
  Detail upstream disimpan di event `circuit.fail`/`circuit.open` (fallback ke
  `requests` untuk event lama), tanpa migrasi baru. Worker produksi versi
  `be755550-d1b8-4fbc-99e8-44c7f2aabf36`; uji produksi saat circuit TokenRouter
  open membalas `503` dengan `last_upstream_status=503`,
  `last_upstream_code=bad_response_status_code`, dan
  `last_upstream_message="Service temporarily unavailable. Please try again later."`.
  Verifikasi `smoke` 266 pass / 0 fail; `db:verify` lulus. Bukti:
  `docs/acceptance/F37.md`.
- **Fase 36 - perbaikan 503 `NO_ACCOUNT all_throttled` TokenRouter** selesai:
  `MAX_ATTEMPTS` dinaikkan 5 -> 10 (migrasi `024_requests_attempt_10.sql`,
  `requests.attempt` CHECK 1..10 diterapkan ke D1 remote) dan router kini
  mereset `inflight` basi (> 10 menit tanpa pemakaian sukses) sebelum query
  kandidat. Pembersihan awal D1 remote: 22 akun macet dibersihkan, eligible
  naik dari 21 -> 42. Worker produksi versi
  `169907d0-96d9-412d-a0ba-2c7d0afccf93`. Uji produksi: 1 request tunggal 200
  (`attempts=1`), 12 request paralel 12/12 HTTP 200 dengan attempts 1-3;
  log D1 tidak menunjukkan 503 baru dan `inflight` kembali normal. Verifikasi
  `smoke` 263 pass / 0 fail; `db:verify` lulus. Bukti: `docs/acceptance/F36.md`.
- **Fase 35 - soft-disable Mancer & Griphub** selesai di D1 produksi:
  `model_map.enabled=0`, `adapters.enabled=0`, `providers.status='skip'`
  (baris akun/provider dipertahankan untuk rollback). Router membalas `404
  MODEL_NOT_FOUND` untuk alias `griphub/*` dan `mancer/mytholite`; alias
  TokenRouter tetap `HTTP 200`. OpenCode dibersihkan: blok `provider.griphub`,
  model `griphub-*` dan `mancer-mytholite`, serta agent `worker-griphub.md` /
  `worker-mancer.md` dihapus; agent yang sebelumnya memakai Griphub kembali ke
  `aliasfarm/tokenrouter-deepseek-v4.1-flash-1214-free`. Bukti:
  `docs/acceptance/F35.md`.
- **Fase 34 - tambah akun TokenRouter otomatis dari dashboard** selesai:
  dashboard punya section **Tambah akun TokenRouter (otomatis)** (jumlah 1–10,
  tombol **Daftar Otomatis**, tabel job, **Coba Lagi**). Job masuk tabel
  `signup_jobs`; agen lokal `scripts/signup-agent.mjs` (`npm run signup:agent`)
  mengklaim job lewat `POST /api/signup-jobs/claim`, signup via Playwright +
  Turnstile, ambil OTP via `GET /api/otp/:alias`, buat API key, verifikasi, lalu
  lapor `POST /api/signup-jobs/:id/complete`. Worker membuat akun `tokenrouter`
  (`warm`, `ok`, `warmup_day=8`, `daily_quota=1000000`, `max_concurrency=1`).
  Migrasi `023_signup_jobs.sql` diterapkan ke D1 remote; Worker versi
  `bb6b29e6-4c0e-4ea9-8da4-94e22fdd3c5f` (termasuk follow-up alias bernama
  manusia). Alias signup otomatis memakai `createAlias(..., { human: true })`
  (`naufal.anggara@...`), bukan `tokenrouter-xxxx`; akun id 195 masih alias lama.
- Uji nyata: job #1 alias `tokenrouter-blx6gljs@haylelee.site` selesai, akun
  id `195` masuk pool, request router via akun 195 `HTTP 200`
  (`x-router-account=195`). IP rumah kena limit pendaftaran TokenRouter; agen
  mendukung `TR_PROXY` dan retry via dashboard berhasil dengan proxy.
- **Fase 33 — distribusi kandidat router + cooldown TokenRouter 3 menit**
  selesai: kandidat query `LIMIT 60`, `inflight_full` tidak menghabiskan
  `MAX_ATTEMPTS=5`, `attempt` hanya naik untuk percobaan upstream nyata, dan
  cooldown `429` TokenRouter menjadi 3 menit. Deploy produksi versi
  `22589420-5477-4a17-8307-1c5568339f0c`.
- **Fase 32 — auto-refill akun Abliterated.cc** selesai; cron tiap menit
  menambah akun Abliterated baru saat akun sehat < target (default 2), status
  `402` di-failover + cooldown 1 hari.
- Verifikasi lokal terakhir: `npm run verify` → `269 pass / 0 fail`,
  `SEMUA ASSERTION LULUS`; `db:verify` 31 tabel.
- Bukti mentah: `docs/acceptance/F40.md`, `F39.md`, `F38.md`, `F37.md`,
  `F36.md`, `F35.md`, `F34.md`, `F33.md`, `F32.md` (dan
  `docs/acceptance/README.md` mengindeks F00–F40).
- Fase sebelumnya: Fase 31 fix Mancer + nama akun normal
  (`docs/acceptance/F31.md`).

## 2. Fase 32 — auto-refill akun Abliterated.cc (selesai)

- Modul `src/modules/refill.ts`: daftar akun baru via API Abliterated
  (`signup` + `trial_claim`), tunggu email `otps`, `trial_confirm`, poll `me`
  sampai `trial_state=granted`, lalu insert akun (`active`, `health=ok`,
  `warmup_day=8`, `max_concurrency=2`). Nama acak normal di domain sehat
  (`haylelee.site`), bukan pola `aliasfarm-*`.
- Endpoint manual `POST /api/refill/abliterated`; cron menit memanggil otomatis.
- Setting: `refill_abliterated_enabled=1`, `refill_abliterated_target=2`,
  `refill_abliterated_min_balance=0.05`. Pending disimpan di
  `refill_abliterated_pending`; resend email dibatasi 5 menit sekali.
- Router: status `402` → `cooldown_until +1 hari`, event `account.exhausted`,
  failover `throttled`; event `refill.abliterated.*` mencatat tiap tahap.
- Hasil nyata: akun id 14 `reza.wulandari@haylelee.site` dibuat dengan saldo
  `$0.50`; chat router `abliterated/uncensored` sukses via akun 14; refill
  melaporkan `enough` saat 2 akun sehat.
- Metrik failover: filter kandidat (state/health/kuota/cooldown/inflight/token),
  urutan `score DESC, used_today ASC, last_used ASC`, `MAX_ATTEMPTS=5`, batas
  `inflight < max_concurrency`, kategori error (`inflight_full`, `rate_limited`,
  `insufficient_balance`, 401/429/5xx/timeout), circuit breaker 5 gagal/60 dtk
  → open 30 dtk → half_open, serta rollup `metrics_rollup` p50/p95.
- Bukti mentah: `docs/acceptance/F32.md`.

## 3. Fase 31 — fix Mancer + nama akun normal (selesai)

- Router wire chat OpenAI kini merge `adapter.extra_body` dan menghapus field
  yang nilainya `null` (`buildChatBody` di `src/modules/router.ts`).
- Adapter Mancer diberi `extra_body={"tools":null,"tool_choice":null}`; uji
  router dengan `tools` + `tool_choice:auto` → `HTTP 200`, streaming → `200`.
- Akun id 12 `reza.anggara@haylelee.site` (abliterated, `max_concurrency=2`
  sesuai limit trial 2 paralel) dan id 13 `putri.maharani@haylelee.site`
  (mancer); baris `aliases` ikut diganti. Email login upstream tetap email
  pendaftaran.
- Abliterated.cc top-up manual kripto (USDT TRC20 / USDC Base, min `$20`, no
  auto-refill); trial `$0.50` 7 hari per akun. Akun baru bisa ditambah dan
  router failover otomatis; pakai nama orang biasa acak untuk akun berikutnya.
- Bukti mentah: `docs/acceptance/F31.md`.

## 3. Fase 30 — provider gratis uncensored/abliterated (selesai)

- **Abliterated.cc** (`abliterated/uncensored`): daftar via API email domain
  `haylelee.site`, klaim trial `$0.50` 7 hari lewat email yang ditangkap
  Worker (`otps`), adapter bearer `https://api.abliterated.cc`, tools:true
  terverifikasi. Trial saja (`trial_kind=throwaway`), habis 7 hari/saldo.
- **Mancer AI** (`mancer/mytholite`): daftar via Auth0 dengan alias
  `haylelee.site`, API key dibuat lewat endpoint akun, model gratis permanen
  `mytholite` (harga 0). Upstream `https://neuro.mancer.tech/oai`, kualitas
  terbatas dan tools:false (upstream menolak `tool_choice:auto`).
- Akun baru: id 12 `aliasfarm-abliterated@haylelee.site`, id 13
  `aliasfarm-mancer@haylelee.site`; kunci di
  `~/.config/opencode/kunci-abliterated.txt` dan `kunci-mancer.txt`.
- Aliases `aliasfarm-abliterated@haylelee.site` dan
  `aliasfarm-mancer@haylelee.site` ditambahkan di tabel `aliases` untuk
  menangkap email verifikasi di `otps`.
- Kandidat gratis lain (Venice, NeverRefuse, NanoGPT) belum ditambahkan:
  butuh login/akun tanpa jalur API instan. OpenUncensored/Arli/Featherless/
  NEAR berbayar.
- Tidak ada perubahan kode aplikasi/deploy pada fase ini.
- Bukti mentah: `docs/acceptance/F30.md`.

## 4. Fase 29 — 10 slot konkurensi + abliterated/uncensored (selesai)

- `MAX_ATTEMPTS` router 3 → 5 dan migrasi `022_requests_attempt_5.sql`
  (CHECK `requests.attempt BETWEEN 1 AND 5`) sehingga 5 akun ×
  `max_concurrency=2` bisa terpakai semua saat 10 request paralel.
- Produksi: TokenRouter 5 akun (`max_concurrency=2`, slot lokal memakai
  key yang sama) = 10 slot; Griphub 5 akun (`max_concurrency=2`) = 10 slot;
  Kiro 1 akun (`max_concurrency=10`) = 10 slot.
- Model abliterated Griphub aktif: `griphub/deepseek-v4.1-flash-abliterated`
  dan `griphub/glm-5.3-flash-abliterated`; `kimi-k3.1-pro-abliterated` (402
  out of quota) dan `qwen-4-max-abliterated` (404 out of quota) belum aktif.
- Nutaraline punya `deepseek-v4.1-flash-uncensored` dan
  `deepseek-v4.1-flash-1214-abliterated`, tetapi akun masih 402.
- Kandidat provider uncensored lain (belum ada key): OpenUncensored,
  Abliterated.cc, Venice AI, NanoGPT, NEAR AI Cloud, Arli AI, Featherless AI,
  Mancer, NeverRefuse.
- OpenCode `aliasfarm` kini 12 model (termasuk 2 model abliterated baru).
- Bukti mentah: `docs/acceptance/F29.md`.

## 5. Fase 28 — multi-provider + 8 sub-agen paralel (selesai)

- `testAdapter` untuk wire OpenAI kini memakai `upstream_model` dari
  `model_map` enabled pertama (fallback `extra_body.model` lalu
  `provider_slug`) dan mengirim token akun sesuai `auth_style`.
- Provider produksi: `tokenrouter` (`https://api.tokenrouter.com`, bearer) dan
  `griphub` (`https://griphubrouter.web.id`, bearer), keduanya status `active`
  dan adapter `enabled=true` dengan `last_test_status=200`.
- Model aktif: `tokenrouter/deepseek-v4.1-flash-1214-free` →
  `deepseek/deepseek-v4.1-flash-1214-free`; `griphub/deepseek-v4.1-flash` →
  `deepseek-v4.1-flash`; `griphub/deepseek-v4-flash` dinonaktifkan (upstream
  503 saat tes).
- Akun: id `2` tokenrouter, id `3` griphub (`state=warm`, `health=ok`,
  `daily_quota=1000000`, `max_concurrency=32`); id `1` Kiro `daily_quota=1000`,
  `max_concurrency=8`.
- OpenCode `aliasfarm` kini 10 model; dua model baru OpenAI-wire memakai
  `tools:true` (tool calling terbukti lewat `/v1/chat/completions`).
- Nutaraline belum ditambahkan: API key ada tetapi saldo prepaid akun 402.
- Bukti mentah: `docs/acceptance/F28.md`.

## 6. Fase 27 — Kiro `/v1/responses` + produksi farming (selesai)

- Migrasi `021_adapter_extra_body.sql` menambah kolom `adapters.extra_body`
  (nullable) untuk field body tambahan; diterapkan ke D1 remote.
- Router/adapter mendukung `stream_style='responses'`: request ke
  `/v1/responses` dengan `stream:true`, `input`/`instructions`, `extra_body`
  digabung; SSE Kiro diterjemahkan ke JSON `chat.completion` (non-stream) atau
  SSE `chat.completion.chunk` + `[DONE]` (stream).
- Refresh token mengirim `refresh_token` + `refreshToken`, membaca camelCase
  maupun snake_case, menyimpan kembali `access_token`/`refresh_token`/
  `token_expires_at`; retry sekali pada `403` untuk wire `responses` (Kiro
  membalas `403 access_denied` saat bearer kedaluwarsa).
- Produksi: provider `kiro` `refresh_url` terisi; adapter `kiro` `base_url`
  `https://runtime.us-east-1.kiro.dev`, `auth_style=bearer`,
  `stream_style=responses`, `extra_body` berisi `profileArn` + `origin`
  `AI_EDITOR`, `enabled=true` (`last_test_status=200`); model_map
  `kiro/auto` → `auto`; akun id `1` `health=ok`, `state=warm`,
  `daily_quota=100` dengan token Kiro terisi. Flag produksi:
  `router_enabled=1`, `purge_enabled=0`, `maintenance=0`.
- Sumber kredensial: refresh token Kiro desktop yang sudah ada di mesin
  (`~/.aws/sso/cache/kiro-auth-token.json`) di-refresh ke
  `https://prod.us-east-1.auth.desktop.kiro.dev/refreshToken` (access token
  berlaku 1 jam; refresh otomatis di router terbukti dari token invalid).
- Bukti mentah: `docs/acceptance/F27.md`. Batasan: hanya pesan teks; tool
  calling/vision belum dipetakan; usage token gateway `0/0/0`.

## 7. Fase 26 — deploy produksi (selesai)

- Cron dikonsolidasi dari 8 menjadi **5 trigger** di `wrangler.jsonc`:
  `* * * * *`, `*/15 * * * *`, `0 * * * *`, `0 4 * * *`, `0 0 * * *`. Cek MX
  domain tiap 6 jam dan laporan/apply purge harian digabung ke slot
  `0 * * * *` (UTC hour % 6 === 0 dan UTC hour 03:00). Slot lama tetap
  dikenali untuk harness.
- D1 remote `aliasfarm` (`da531f1e-db4d-4a92-b632-e7c75687ca4e`, APAC) sudah
  ada dan seluruh migrasi 001–020 diterapkan (`✅ No migrations to apply!`).
- R2 diaktifkan (rate plan `r2_paid`); bucket `aliasfarm-backup` dan
  `aliasfarm-archive` dibuat dan terikat ke `env.BACKUP`/`env.ARCHIVE`.
- Secret produksi: `VAULT_KEY`, `API_KEY`, `ROUTER_KEY`, `WEBHOOK_SECRET`
  (acak hex 64 char), `FORWARD_TO=afanakhilputra@gmail.com`,
  `MAIL_DOMAINS=["haylelee.site"]`; `TELEGRAM_*` dibiarkan kosong. Blok
  `vars.MAIL_DOMAINS` di `wrangler.jsonc` dihapus agar tidak menimpa secret.
- Uji curl produksi: `/api/health` 200; `/api/accounts` tanpa key 401, dengan
  `x-api-key`/Bearer 200; `/v1/models` tanpa key 401, dengan ROUTER_KEY 200
  (`data: []`); `POST /v1/chat/completions` dengan ROUTER_KEY 503
  `ROUTER_OFF`. Catatan: `GET /v1/models` di kode memang bebas kill switch.
- `wrangler tail` menangkap 42 event HTTP berurutan: semua `outcome=ok`,
  `exceptions=[]`, tanpa log error/warn.
- State produksi: `router_enabled=0`, `purge_enabled=0`, `maintenance=0`,
  `providers=5` (seed `002_seed.sql`), `model_map=0`.
- Persiapan percobaan 2026-12-20: domain `haylelee.site` terdaftar
  (`mx_ok=true`, `health=ok`, `served=true`), catch-all Email Routing diteruskan
  ke Worker `aliasfarm`, alias pertama `kiro-3s44gwju@haylelee.site` + akun id
  `1` (`kiro`, `state=created`) sudah dibuat. Gateway chat belum aktif sampai
  adapter/model_map diisi.

## 8. Fase 25 — serah terima (selesai)

- `legacy/` dihapus (riwayat aman di commit snapshot); `tsconfig.json` tidak
  lagi mengecualikan `legacy`; `tsc --listFiles` dan `wrangler deploy --dry-run`
  tidak menyentuh `legacy/`; `git log --diff-filter=D -- legacy/` menunjukkan
  commit penghapusan.
- `LIMITS.md` dibuat (batas Cloudflare Workers/D1/cron/R2, rate limit, retensi)
  dan seluruh isi `TODO.md` dipindah ke sana dengan tanggal; `TODO.md` dihapus.
- `README.md` final: ringkasan, arsitektur singkat, prasyarat, setup dari nol,
  daftar secret, tabel rute lengkap, indeks runbook, LIMITS.md, verify sebelum push.
- `docs/acceptance/README.md`: indeks F00–F25 (26 entri).
- Tag rilis: `v1.0.0` (package.json ikut 1.0.0).
- Rate limit admin dikunci `cf-connecting-ip` (diuji: dua request dengan
  `x-forwarded-for` berbeda + `cf-connecting-ip` sama tetap 429) dan sapuan
  `toLocaleString|toLocaleDateString|getHours|getDate(` di `src/` kosong.
- Sesi berikutnya: tidak ada fase lanjutan; serah terima selesai.

## 9. Aturan tetap yang wajib dipatuhi sesi berikutnya

- Envelope error: `{error, code, message, detail?}` (code enum tertutup; tanpa stack trace).
- `VALIDATION` → HTTP **422**; `CONFLICT` → HTTP **409**.
- Tiap fase = **satu commit** (commit hanya setelah acceptance fase hijau).
- Tempel output mentah ke chat **dan** ke `docs/acceptance/FNN.md`.
- Berhenti di akhir fase; jangan lanjut fase berikutnya tanpa instruksi.
- Jangan mengarang URL, header, atau model id yang belum terverifikasi (catat di `LIMITS.md`).
- `router_enabled` dan `purge_enabled` tetap `0` kecuali fase memintanya
  (produksi F27: `router_enabled=1` untuk farming Kiro, `purge_enabled=0`,
  `maintenance=0`).
- Hanya 4 dependensi: `hono`, `wrangler`, `typescript`, `@cloudflare/workers-types`.
- Shell PowerShell 5.1: setiap perintah diawali `. .\scripts\_env.ps1; # cek <tujuan>`.
- Git via `$env:LOCALAPPDATA\Programs\MinGit\cmd\git.exe`; lokal `master` → remote `main`.
- Node >= 22.19.0 (syarat wrangler 4.173.1).
- Repo PRIVATE; tidak ada branch protection GitHub (Free tidak mendukung untuk repo privat) —
  penggantinya hook lokal: `core.hooksPath` = `.githooks`, `.githooks/pre-push` menjalankan
  `npm run verify` (`npm.cmd` di Windows/MinGit, `npm` di POSIX). Clone baru:
  `git config core.hooksPath .githooks`.

## 10. Daftar berkas kunci

- `README.md` — ringkasan, arsitektur, prasyarat, setup dari nol, secret, tabel
  rute lengkap, indeks runbook, LIMITS.md, verify sebelum push.
- `LIMITS.md` — batas nyata sistem + data belum terverifikasi (pengganti `TODO.md`).
- `RUNBOOK.md` — 5 skenario (domain/MX mati, akun massal cooling/dormant, kunci bocor,
  purge salah hapus, provider ubah API), masing-masing 5 bagian.
- `ONBOARDING.md` — 11 langkah onboarding provider baru (contoh provider `nimbus`).
- `RESTORE.md` — prosedur restore D1/R2.
- `docs/acceptance/README.md` — indeks F00–F27; tiap fase punya `FNN.md` bukti mentah
  (termasuk `F24-pra.md`, pemeriksaan global pra-F24).
- `docs/spec/F24.md` — spec Fase 24 verbatim (sudah dikerjakan).
- `docs/HANDOVER.md` — berkas ini.
- `.githooks/pre-push` — hook lokal: `npm run verify || exit 1` sebelum push
  (`core.hooksPath` = `.githooks`).

## 11. Pembersihan registri skill (sesi ini, di luar kode aliasfarm)

- Di-rename menjadi `.disabled`:
  - `%USERPROFILE%\.config\opencode\skills` → `skills.disabled` (direktori kosong).
  - `%USERPROFILE%\.config\opencode\skills-library` → `skills-library.disabled`
    (585 junction: 328 ECC + 257 non-ECC; target asli tidak disentuh).
  - `%USERPROFILE%\.claude\skills` sudah tidak ada (sebelumnya sudah menjadi
    `skills.disabled` berisi `graphify`, `mineru`).
  - `%USERPROFILE%\.agents\skills` → `skills.disabled` (anatomy, caveman, mineru, sculta;
    di-rename 2026-12-20 atas instruksi).
- Tidak ada (tidak perlu rename): `%USERPROFILE%\.dsh\skills`, repo `.opencode\skill`,
  `.claude\skills`.
- Daftar lengkap path + nama skill yang dimatikan: `scripts/skills-disabled.md`.
- Non-ECC yang dibiarkan & dilaporkan: `.codex\skills` (24), `.pencil\skills` (10),
  `.gemini\config\skills` (3d-asset-pipeline), `.gemini\antigravity\skills` (sculta).
- `opencode.json` global tidak punya kunci `plugin`/`hooks`/`skill`/`skills` dan tidak
  merujuk `delivery-gate`, `gateguard`, `config-health`; `opencode.json` project tidak ada.
  Tidak ada perubahan kunci lain.
- Repo root tidak punya `AGENTS.md`/`CLAUDE.md`; `~/CLAUDE.md` kosong;
  `%USERPROFILE%\.claude` tidak disentuh selain subdirektori `skills` (yang sudah di-rename
  sebelum tugas ini).
- 5 berkas instruksi global yang termuat (dibiarkan, hanya dilaporkan): lihat
  `docs/acceptance/F24-pra.md` untuk status rujukan skill tiap berkas.
  - `~/.claude/CLAUDE.md` — MERUJUK SKILL MATI: `mineru` (kini `~/.agents/skills.disabled/mineru`)
    dan `graphify` (`~/.claude/skills.disabled/graphify`).
  - `~/.gemini/config/plugins/graphify/rules/AGENTS.md` — tidak menyebut skill/SKILL.md;
    merujuk CLI/MCP `graphify` dan `graphify-out/` (masih berdiri sendiri).
  - `~/.gemini/config/plugins/firebase/rules/remote-env-auth.md` — tidak merujuk skill mati;
    hanya `npx skills add/update` generik.
  - `~/.gemini/config/plugins/tavily/rules/tavily-awareness.md` — tidak merujuk skill; hanya
    MCP `tavily_search`/`tavily_extract`.
  - `~/.gemini/config/plugins/antigravity-flow/rules/AGENTS.md` — tidak merujuk skill; hanya
    subagent `browser`.

