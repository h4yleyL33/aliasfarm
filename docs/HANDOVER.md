# HANDOVER — aliasfarm v2.0

## 1. Fase terakhir yang lulus

- **Fase 26 — deploy produksi** selesai: Worker `aliasfarm` ter-deploy di akun
  Cloudflare nyata → **https://aliasfarm.afanakhalitputra.workers.dev**
  (Version ID `b55b3966-46fe-453c-9282-af833d97107c`).
- Verifikasi lokal terakhir: `npm run db:reset:local` + `npm run verify` →
  `RESET_EXIT=0 VERIFY_EXIT=0`, `----- 260 pass / 0 fail -----`,
  `tabel_aplikasi=30 ... target=30 -> COCOK`, `SEMUA ASSERTION LULUS`; drill
  restore F14 `[190]` ikut lulus di rangkaian yang sama.
- Bukti mentah: `docs/acceptance/F26.md` (dan `docs/acceptance/README.md`
  mengindeks F00–F26).
- Fase sebelumnya: Fase 25 serah terima (tag **`v1.0.0`**, CI hijau dicatat di
  `docs/acceptance/F25.md`).

## 2. Fase 26 — deploy produksi (selesai)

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

## 3. Fase 25 — serah terima (selesai)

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

## 4. Aturan tetap yang wajib dipatuhi sesi berikutnya

- Envelope error: `{error, code, message, detail?}` (code enum tertutup; tanpa stack trace).
- `VALIDATION` → HTTP **422**; `CONFLICT` → HTTP **409**.
- Tiap fase = **satu commit** (commit hanya setelah acceptance fase hijau).
- Tempel output mentah ke chat **dan** ke `docs/acceptance/FNN.md`.
- Berhenti di akhir fase; jangan lanjut fase berikutnya tanpa instruksi.
- Jangan mengarang URL, header, atau model id yang belum terverifikasi (catat di `LIMITS.md`).
- `router_enabled` dan `purge_enabled` tetap `0` kecuali fase memintanya.
- Hanya 4 dependensi: `hono`, `wrangler`, `typescript`, `@cloudflare/workers-types`.
- Shell PowerShell 5.1: setiap perintah diawali `. .\scripts\_env.ps1; # cek <tujuan>`.
- Git via `$env:LOCALAPPDATA\Programs\MinGit\cmd\git.exe`; lokal `master` → remote `main`.
- Node >= 22.19.0 (syarat wrangler 4.173.1).
- Repo PRIVATE; tidak ada branch protection GitHub (Free tidak mendukung untuk repo privat) —
  penggantinya hook lokal: `core.hooksPath` = `.githooks`, `.githooks/pre-push` menjalankan
  `npm run verify` (`npm.cmd` di Windows/MinGit, `npm` di POSIX). Clone baru:
  `git config core.hooksPath .githooks`.

## 5. Daftar berkas kunci

- `README.md` — ringkasan, arsitektur, prasyarat, setup dari nol, secret, tabel
  rute lengkap, indeks runbook, LIMITS.md, verify sebelum push.
- `LIMITS.md` — batas nyata sistem + data belum terverifikasi (pengganti `TODO.md`).
- `RUNBOOK.md` — 5 skenario (domain/MX mati, akun massal cooling/dormant, kunci bocor,
  purge salah hapus, provider ubah API), masing-masing 5 bagian.
- `ONBOARDING.md` — 11 langkah onboarding provider baru (contoh provider `nimbus`).
- `RESTORE.md` — prosedur restore D1/R2.
- `docs/acceptance/README.md` — indeks F00–F26; tiap fase punya `FNN.md` bukti mentah
  (termasuk `F24-pra.md`, pemeriksaan global pra-F24).
- `docs/spec/F24.md` — spec Fase 24 verbatim (sudah dikerjakan).
- `docs/HANDOVER.md` — berkas ini.
- `.githooks/pre-push` — hook lokal: `npm run verify || exit 1` sebelum push
  (`core.hooksPath` = `.githooks`).

## 6. Pembersihan registri skill (sesi ini, di luar kode aliasfarm)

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
