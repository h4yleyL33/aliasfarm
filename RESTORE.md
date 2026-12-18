# RESTORE — Prosedur Pemulihan aliasfarm (M18)

Dokumen ini adalah langkah pemulihan resmi dari backup M18. Langkah lokal di
bawah ini **persis** yang dijalankan drill Fase 14 (lihat `docs/acceptance/F14.md`);
versi produksi hanya mengganti `--local` menjadi `--remote` (atau memakai
`wrangler ... --remote`).

## 0. Sumber backup

- Cron tiap jam (`0 * * * *`) menulis `inc/YYYY-MM-DDTHH.sql` + manifest
  `inc/YYYY-MM-DDTHH.sql.manifest.json` (retensi 7 hari).
- Cron harian (`0 4 * * *`) menulis `backup/YYYY-MM-DD.sql` + manifest
  `backup/YYYY-MM-DD.sql.manifest.json` (retensi 30 hari).
- Setiap manifest JSON memuat `files[].sha256` (sha256 file SQL), `total_bytes`,
  dan `row_counts` per tabel. Baris `backups` di D1 menyimpan
  `(key, size, sha256, created_at, kind, drill_at)`.
- Unduh objek SQL + manifest dari bucket R2 `aliasfarm-backup`, misalnya:

  ```bash
  npx wrangler r2 object get aliasfarm-backup/backup/2026-12-18.sql --file backup.sql
  npx wrangler r2 object get aliasfarm-backup/backup/2026-12-18.sql.manifest.json --file backup.manifest.json
  ```

  Di harness acceptance objek dibaca lewat
  `GET /api/internal/backup-check?key=backup%2F2026-12-18.sql` (Bearer `API_KEY`)
  lalu ditulis ke `.wrangler/f14-restore.sql`. Isinya identik.

## 1. Buat database D1 baru

Produksi (Cloudflare):

```bash
npx wrangler d1 create aliasfarm-restore
```

Salin `database_id` hasil perintah ke binding `DB` di `wrangler.jsonc` (atau
siapkan environment terpisah). Untuk drill lokal, database baru cukup berupa
direktori state kosong:

```bash
rm -rf .wrangler/f14-restore-state
mkdir -p .wrangler/f14-restore-state
```

## 2. Terapkan migrasi ke DB kosong

Ini yang dijalankan drill (semua migrasi `001`–`012`, termasuk tabel `backups`,
`tombstones`, dan `login_failures`):

```bash
npx wrangler d1 migrations apply aliasfarm --local --persist-to .wrangler/f14-restore-state
```

Produksi:

```bash
npx wrangler d1 migrations apply aliasfarm --remote
```

Pastikan output berakhir dengan semua migrasi `✅`, tanpa error.

## 3. Pulihkan data dari file backup

File `backup.sql` adalah dump **data-only** (berisi `DELETE FROM` + `INSERT`
untuk 29 tabel aplikasi, tanpa `d1_migrations`); karena itu migrasi langkah 2
harus diterapkan lebih dulu.

Lokal (persis yang dijalankan drill; file SQL sementara ditulis ke
`.wrangler/f14-restore.sql`):

```bash
npx wrangler d1 execute aliasfarm --local --persist-to .wrangler/f14-restore-state --file .wrangler/f14-restore.sql
```

Produksi:

```bash
npx wrangler d1 execute aliasfarm --remote --file backup.sql
```

Ciphertext vault (`password_ct`, `totp_secret_ct`, `backup_codes_ct`, beserta
`*_iv`) ikut tersalin apa adanya; tidak ada dekripsi saat backup/restore, dan
`VAULT_KEY`/`VAULT_KEYS` di Worker tetap sama sehingga reveal menghasilkan nilai
yang sama.

Alternatif jalur JSON (tanpa file SQL): jalankan Worker, lalu
`GET /api/export` (header respons `x-checksum` = SHA-256 body) dan kirim body
yang sama ke `POST /api/import` dengan header `x-checksum` tersebut. Import
idempoten per alias dan menolak checksum salah dengan `422 CHECKSUM_MISMATCH`
tanpa menulis satu baris pun.

## 4. Verifikasi

1. **Jumlah baris per tabel** — bandingkan `row_counts` di manifest dengan hasil
   DB. Di drill, harness menghitung langsung lewat SQLite lokal
   (`.wrangler/f14-restore-state`) dan membandingkan seluruh **29 tabel** dengan
   `manifest.row_counts`; selisih harus 0. Contoh query manual:

   ```bash
   npx wrangler d1 execute aliasfarm --local --persist-to .wrangler/f14-restore-state \
     --command "SELECT 'accounts' AS t, COUNT(*) AS n FROM accounts UNION ALL SELECT 'aliases', COUNT(*) FROM aliases"
   ```

2. **Satu reveal** — jalankan Worker yang menunjuk DB hasil restore lalu panggil
   reveal akun (Bearer `API_KEY`); password harus sama dengan sebelum backup:

   ```bash
   npx wrangler dev --local --port 8791 --inspector-port 9091 --ip 127.0.0.1 \
     --persist-to .wrangler/f14-restore-state --test-scheduled
   curl.exe -X POST "http://127.0.0.1:8791/api/accounts/<ACCOUNT_ID>/reveal?field=password" ^
     -H "Authorization: Bearer <API_KEY>" -H "Content-Type: application/json" -d "{}"
   ```

   Respons `{"password":"..."}` harus identik dengan password sebelum backup
   (drill membuktikan `reveal_sama=true`).

3. **Checksum objek** — `GET /api/internal/backup-check?key=<key>` harus
   melaporkan `sha256` objek = `metadata_sha256` = `backups.sha256` di DB, dan
   manifest JSON `files[0].sha256` sama dengan nilai itu.

## 5. Tandai drill selesai

Setelah verifikasi langkah 4 lolos, isi `backups.drill_at`:

```bash
curl.exe -X POST "http://127.0.0.1:8787/api/internal/backup-drill" ^
  -H "Authorization: Bearer <API_KEY>" -H "Content-Type: application/json" ^
  -d "{\"key\":\"backup/2026-12-18.sql\"}"
```

Respons memuat `drill_at` non-null dan baris `backups` untuk key tersebut
tersimpan `drill_at = datetime('now')`; event `backup.drill` ikut dicatat.

## 6. Bersihkan state drill lokal

```bash
rm -rf .wrangler/f14-restore-state .wrangler/f14-import-state .wrangler/f14-restore.sql
```
