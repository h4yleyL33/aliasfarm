# TODO — data yang tidak dikarang

Aturan PRD §33: dilarang mengarang URL, header, atau model id. Semua yang belum
terverifikasi ada di sini sampai ada bukti.

## 1. Provider (M12, Fase 8) — `signup_url`, `refresh_url`, `health_url` = `NULL`

| Provider | Yang belum diketahui | Bukti yang dibutuhkan |
|---|---|---|
| `kiro` | URL API chat/completions, skema auth (bearer? header khusus?), daftar model upstream | request nyata dari akun aktif, atau dokumentasi resmi |
| `codebuddy` | sama | sama |
| `muse` | sama; juga belum jelas apakah ada HTTP API atau IDE-only | sama |
| `harbor` | sama | sama |
| `yeta` | sama | sama |

Konsekuensi: seed Fase 1 menulis `NULL` untuk ketiga kolom itu dan
`adapters.enabled = 0`. Adapter tidak boleh `enabled` sebelum `POST /api/adapters/:slug/test`
mengembalikan 200 (PRD §19).

Fase 7 (M9): probe memakai `providers.health_url`; bila `NULL` akun tidak
ikut cron `*/15` dan `POST /api/accounts/:id/probe` menjawab 200
`{status:null, ms:0, outcome:"skipped"}` tanpa update DB/event (sebelumnya 422
`{field:"provider"}`; diubah pada perbaikan putaran kedua, lihat `F08.md`).
Refresh 401 memakai `providers.refresh_url` (POST `{refresh_token}`); bila
`NULL`, tidak ada percobaan refresh dan 401 langsung dihitung gagal
(`fail_count++`, `probe_streak=0`). Smoke memakai mock `/health` + `/refresh`
(counter `refresh_calls`) sebagai bukti alur.

Fase 8 (M13): router memakai `upstream_model` dari `model_map`; alias
`enabled=1` dengan `upstream_model` NULL ditolak 404 `MODEL_NOT_FOUND` (tidak
mengarang model id). `refresh_url` seed masih `NULL`; refresh 401 di router
memakai mekanisme yang sama dengan probe (POST `{refresh_token}`), smoke mengisi
`refresh_url` ke mock `/refresh?code=200&token=...` agar alur sukses dan gagal
(500) terbukti. Model id upstream nyata tetap menunggu bukti (TODO §2).

## 2. Model id upstream (M12 `model_map`)

Belum ada satu pun model id yang bisa dipertanggungjawabkan. `model_map` dibiarkan
kosong di seed; `/v1/models` karena itu kosong sampai operator mengisi baris nyata.

## 3. Format OTP per provider (M4, Fase 5)

Parser generik `\b(\d{4,8})\b` sudah cukup untuk fallback, tapi `parsers` per provider
harus diisi dari email nyata. Belum ada email nyata yang lewat Worker `aliasfarm`.

## 4. IDE-only atau HTTP API? (PRD §34)

Belum dikonfirmasi apakah kiro/codebuddy/muse/harbor/yeta punya HTTP API publik.
Kalau ternyata IDE-only, adapter harus meniru header CLI — header itu belum diketahui
dan tidak boleh ditebak.

## 5. Batas D1 untuk `requests` (M17)

Estimasi volume 30 hari belum diukur. Kalau melewati kuota tulis harian D1,
opsinya: sampling `requests`, atau pindah detail request ke R2 dan sisakan agregat
di D1. Keputusan diambil di Fase 16 setelah ada angka.

## 6. Domain kedua (mode degradasi Fase 4 — tinjau ulang 2027-01-16)

`MAIL_DOMAINS` di repo ini masih `["example.com","example.net"]`. Domain produksi
kedua belum terdaftar, jadi Fase 4 diterima dalam mode degradasi lebih dulu:
alias baru lahir `degraded = 1`, `recovery_depth = 1`, `recovery_alias` di domain
yang sama dengan local-part berbeda, dan event `alias.degraded` tercatat.
Endpoint `POST /api/alias/backfill-recovery` wajib ada sejak sekarang (idempoten,
hanya menyentuh `degraded = 1`, butuh ≥ 2 domain sehat, 409 `NEED_SECOND_DOMAIN`
bila belum ada). Fase 4 ditutup setelah run degradasi hijau + run backfill
(2 domain sehat) hijau. Tinjau ulang tanggal **2027-01-16**: bila domain kedua
belum juga terdaftar, putuskan apakah tetap degradasi atau daftar domain baru.

## 7. Parameter TOTP & kebijakan password per provider (M5, Fase 2 → 5)

Vault memakai default RFC 6238: HMAC-SHA1, periode 30 detik, 6 digit, jendela ±1.
`providers.totp_required` hanya boolean — belum ada kolom untuk `digits`, `period`,
atau `algorithm`. Kalau ada provider yang memakai 8 digit / SHA-256 / periode lain,
kolom itu harus ditambah lewat migrasi baru, bukan ditebak di kode.

Hal serupa untuk password: generator memakai 24 karakter dari charset tanpa huruf
ambigu (`I`, `O`, `l`, `o`, `0`, `1`) dan selalu menyertakan simbol `!@#$%^&*-_=+`.
Kebijakan password tiap provider belum diverifikasi; kalau ada yang menolak simbol
atau membatasi panjang, aturan itu masuk ke `providers.notes` + parameter generator
per provider. Tidak ada nilai yang dikarang sekarang.

## 8. Satu `primary` + satu `standby` (M3, Fase 3 → 4)

Aturan "satu primary dan satu standby aktif" ditegakkan di `modules/domains.ts`.
Domain yang sudah tidak dipakai harus di-`PATCH retired_at` dulu. Belum ada kolom
`role_history`; kalau Fase 4 butuh jejak rotasi domain, itu migrasi baru.

## 9. Yang sudah terverifikasi (bukan TODO)

- Checksum MinGit 2.56.1.2 (SHA-256) cocok dengan halaman release git-for-windows:
  `e9a9cad9be796c049d2bf709aadb728d85615011675b8e0c67548bda66f30d28`.
- D1 `aliasfarm` sudah dibuat di akun Cloudflare (region APAC),
  `database_id = da531f1e-db4d-4a92-b632-e7c75687ca4e`.
- R2 `aliasfarm-backup` dan `aliasfarm-archive`: **belum dibuat** (nama bucket sudah
  dipakai di `wrangler.jsonc`, pembuatan nyata dilakukan di Fase 14 saat backup dipakai).
  `wrangler dev --local` mensimulasikan keduanya, jadi Fase 0 tidak terpengaruh.
- DNS-over-HTTPS dipakai untuk MX: `https://cloudflare-dns.com/dns-query?name=…&type=MX`
  (header `accept: application/dns-json`) dengan fallback `https://dns.google/resolve`.
  Diuji Fase 3: `gmail.com` → 5 record MX; domain NXDOMAIN → `Status:3`.
