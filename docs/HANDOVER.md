# HANDOVER — aliasfarm v2.0

## 1. Fase terakhir yang lulus

- **Fase 23 — M22 runbook** lulus, di-commit dan di-push ke
  `https://github.com/h4yleyL33/aliasfarm` (`main`).
- Hash commit terakhir: **`086d6f3`** (`docs(f23): catat hasil CI hijau (run 50446125959, job verify)`).
  Rangkaian Fase 23: `dc95bfb` (RUNBOOK 5 skenario, ONBOARDING, README, CI `.dev.vars`,
  `[148]` retry), `0dfe7e7` (fix CI Node 22 + `engines.node >=22.19.0`), `086d6f3` (dokumentasi CI).
- CI GitHub hijau: run `50446125959`, job `verify`, conclusion `success`.
- Verifikasi lokal terakhir: `npm run db:reset:local` + `npm run verify` →
  `RESET_EXIT=0 VERIFY_EXIT=0`, `----- 246 pass / 0 fail -----`,
  `tabel_aplikasi=30 ... target=30 -> COCOK`, `SEMUA ASSERTION LULUS`.
- Bukti mentah: `docs/acceptance/F23.md` (dan `docs/acceptance/F00.md`–`F22.md`).

## 2. Fase 24 — sudah disetujui, belum dikerjakan

- **Fase 24 — hardening** sudah disetujui tetapi **belum dikerjakan** (tidak ada perubahan kode F24).
- Seluruh teks spec Fase 24 (verbatim, termasuk PRD §33 yang dirujuknya) ada di
  `docs/spec/F24.md`.
- Ringkas spec: audit §33 satu per satu, rate limit admin, log redaksi;
  acceptance = checklist §33 semua tercentang dengan bukti.
- Sesi berikutnya mulai dari Fase 24; berhenti di akhir fase.

## 3. Aturan tetap yang wajib dipatuhi sesi berikutnya

- Envelope error: `{error, code, message, detail?}` (code enum tertutup; tanpa stack trace).
- `VALIDATION` → HTTP **422**; `CONFLICT` → HTTP **409**.
- Tiap fase = **satu commit** (commit hanya setelah acceptance fase hijau).
- Tempel output mentah ke chat **dan** ke `docs/acceptance/FNN.md`.
- Berhenti di akhir fase; jangan lanjut fase berikutnya tanpa instruksi.
- Jangan mengarang URL, header, atau model id yang belum terverifikasi (catat di `TODO.md`).
- `router_enabled` dan `purge_enabled` tetap `0` kecuali fase memintanya.
- Hanya 4 dependensi: `hono`, `wrangler`, `typescript`, `@cloudflare/workers-types`.
- Shell PowerShell 5.1: setiap perintah diawali `. .\scripts\_env.ps1; # cek <tujuan>`.
- Git via `$env:LOCALAPPDATA\Programs\MinGit\cmd\git.exe`; lokal `master` → remote `main`.
- Node >= 22.19.0 (syarat wrangler 4.173.1).

## 4. Daftar berkas kunci

- `README.md` — ringkasan proyek, daftar runbook di bagian atas, langkah CI, setup Node 22.
- `RUNBOOK.md` — 5 skenario (domain/MX mati, akun massal cooling/dormant, kunci bocor,
  purge salah hapus, provider ubah API), masing-masing 5 bagian.
- `ONBOARDING.md` — 11 langkah onboarding provider baru (contoh provider `nimbus`).
- `RESTORE.md` — prosedur restore D1/R2.
- `docs/acceptance/` — bukti mentah tiap fase (`F00.md`–`F23.md`).
- `docs/spec/F24.md` — spec Fase 24 verbatim (belum dikerjakan).
- `docs/HANDOVER.md` — berkas ini.
- `TODO.md` — data yang belum terverifikasi (tidak dikarang).

## 5. Pembersihan registri skill (sesi ini, di luar kode aliasfarm)

- Di-rename menjadi `.disabled`:
  - `%USERPROFILE%\.config\opencode\skills` → `skills.disabled` (direktori kosong).
  - `%USERPROFILE%\.config\opencode\skills-library` → `skills-library.disabled`
    (585 junction: 328 ECC + 257 non-ECC; target asli tidak disentuh).
  - `%USERPROFILE%\.claude\skills` sudah tidak ada (sebelumnya sudah menjadi
    `skills.disabled` berisi `graphify`, `mineru`).
- Tidak ada (tidak perlu rename): `%USERPROFILE%\.dsh\skills`, repo `.opencode\skill`,
  `.claude\skills`, `.agents\skills`.
- Daftar lengkap path + nama skill yang dimatikan: `scripts/skills-disabled.md`.
- Non-ECC yang dibiarkan & dilaporkan: `%USERPROFILE%\.agents\skills` (anatomy, caveman,
  mineru, sculta), `.codex\skills` (24), `.pencil\skills` (10), `.gemini\config\skills`
  (3d-asset-pipeline), `.gemini\antigravity\skills` (sculta).
- `opencode.json` global tidak punya kunci `plugin`/`hooks`/`skill`/`skills` dan tidak
  merujuk `delivery-gate`, `gateguard`, `config-health`; `opencode.json` project tidak ada.
  Tidak ada perubahan kunci lain.
- Repo root tidak punya `AGENTS.md`/`CLAUDE.md`; `~/AGENTS.md` hanya merujuk skill `mineru`
  yang tetap aktif; `~/CLAUDE.md` kosong; `%USERPROFILE%\.claude` tidak disentuh selain
  subdirektori `skills` (yang sudah di-rename sebelum tugas ini).
