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
- Acceptance Fase 24 lengkap: 11 item (a)–(k) di `docs/spec/F24.md`:
  (a) akar masalah [148] terminated, bukan retry; (b) 50 request paralel ke 3 akun, 0 5xx,
  inflight 0, tepat 50 baris requests; (c) p95 overhead router < 150 ms dari 20 sampel;
  (d) p95 /monitor < 500 ms dari 20 sampel; (e) metode salah pada rute ada -> 405;
  (f) sapu envelope, tidak ada stack di body; (g) XSS provider name/notes;
  (h) provider_slug `' OR 1=1 --` dan alias berkutip; (i) semua timestamp UTC;
  (j) grep tidak ada secret nyata; (k) events cap 100.000 dengan event ringkasan.
- **Keputusan pemilik repo (dijawab 2026-12-20):**
  - Visibilitas repo: **PRIVATE** (tetap privat).
  - Branch protection: **tidak diaktifkan** — akun GitHub Free tidak mendukung branch
    protection untuk repo privat.
  - Gantinya: `.githooks/pre-push` menjalankan `npm run verify` (di Windows/MinGit
    lewat `npm.cmd`, di POSIX lewat `npm`), dan `git config core.hooksPath` diset ke
    `.githooks`; keduanya di-commit.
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
- Repo PRIVATE; tidak ada branch protection GitHub (Free tidak mendukung untuk repo privat) —
  penggantinya hook lokal: `core.hooksPath` = `.githooks`, `.githooks/pre-push` menjalankan
  `npm run verify` (`npm.cmd` di Windows/MinGit, `npm` di POSIX). Clone baru:
  `git config core.hooksPath .githooks`.

## 4. Daftar berkas kunci

- `README.md` — ringkasan proyek, daftar runbook di bagian atas, langkah CI, setup Node 22.
- `RUNBOOK.md` — 5 skenario (domain/MX mati, akun massal cooling/dormant, kunci bocor,
  purge salah hapus, provider ubah API), masing-masing 5 bagian.
- `ONBOARDING.md` — 11 langkah onboarding provider baru (contoh provider `nimbus`).
- `RESTORE.md` — prosedur restore D1/R2.
- `docs/acceptance/` — bukti mentah tiap fase (`F00.md`–`F23.md`).
- `docs/spec/F24.md` — spec Fase 24 verbatim (belum dikerjakan).
- `docs/HANDOVER.md` — berkas ini.
- `.githooks/pre-push` — hook lokal: `npm run verify || exit 1` sebelum push
  (`core.hooksPath` = `.githooks`).
- `TODO.md` — data yang belum terverifikasi (tidak dikarang).

## 5. Pembersihan registri skill (sesi ini, di luar kode aliasfarm)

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
