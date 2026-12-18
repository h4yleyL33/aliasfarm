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
- Payload SQL di R2 **terenkripsi AES-256-GCM** dengan kunci turunan
  **HKDF-SHA256** dari `VAULT_KEY` (salt acak 16 byte di
  `settings.backup_salt`, dibuat sekali; info `aliasfarm-backup-v2`),
  terpisah dari vault key. Format objek v3: `AFB3` (4 byte) + salt 16 byte +
  nonce 12 byte + ciphertext + tag GCM 16 byte. Salt ikut envelope (bukan
  rahasia) sehingga file bisa didekripsi tanpa membaca D1 lebih dulu. Payload
  lama tanpa magic (nonce 12 byte + ciphertext) tetap didukung dengan salt
  tetap lama `aliasfarm-backup-v2`. `sha256` (objek, manifest
  `files[].sha256`, kolom `backups.sha256`, `customMetadata.sha256`, dan header
  `x-checksum` export) selalu dihitung atas **ciphertext**.
- Backward compat v1: file lama tanpa `manifest.crypto` (payload JSON/SQL
  polos) tetap didukung — `backup-check` mengembalikan `encrypted: false` dan
  teks apa adanya (dekripsi dilewati), drill tetap sukses; `POST /api/import`
  menerima payload JSON polos v1 (`encrypted: false`) tanpa dekripsi.
- Manifest JSON tetap plaintext, format `aliasfarm-backup-manifest/v2`, memuat
  `encrypted: true`, `crypto: "aes-256-gcm"`, `nonce_bytes: 12`,
  `files[].sha256` (sha256 ciphertext), `total_bytes`, dan `row_counts` per
  tabel. Baris `backups` di D1 menyimpan
  `(key, size, sha256, created_at, kind, drill_at)`.
- Unduh objek SQL + manifest dari bucket R2 `aliasfarm-backup`, misalnya:

  ```bash
  npx wrangler r2 object get aliasfarm-backup/backup/2026-12-18.sql --file backup.sql
  npx wrangler r2 object get aliasfarm-backup/backup/2026-12-18.sql.manifest.json --file backup.manifest.json
  ```

  `backup.sql` yang terunduh masih ciphertext; dekripsi dulu (langkah 3).
  Di harness acceptance objek dibaca lewat
  `GET /api/internal/backup-check?key=backup%2F2026-12-18.sql` (Bearer `API_KEY`)
  yang mendekripsi payload di server dan mengembalikan `text` = SQL plaintext
  (`bytes`/`sha256` tetap nilai ciphertext; manifest dikembalikan apa adanya),
  lalu `text` ditulis ke `.wrangler/f14-restore.sql`.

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

File `backup.sql` di R2 adalah ciphertext AES-256-GCM; setelah didekripsi
isinya dump **data-only** (berisi `DELETE FROM` + `INSERT` untuk 29 tabel
aplikasi, tanpa `d1_migrations`); karena itu migrasi langkah 2 harus diterapkan
lebih dulu. Verifikasi sha256 ciphertext terhadap manifest/baris `backups`
**sebelum** menulis apa pun; ketidakcocokan berarti file rusak/terubah.

Dekripsi manual (VAULT_KEY sama dengan saat backup):

```bash
node -e "const c=require('crypto'),f=require('fs');const b=f.readFileSync('backup.sql');const v3=b.subarray(0,4).toString()==='AFB3';const salt=v3?b.subarray(4,20):Buffer.from('aliasfarm-backup-v2');const k=Buffer.from(c.hkdfSync('sha256',Buffer.from(process.env.VAULT_KEY),salt,Buffer.from('aliasfarm-backup-v2'),32));const n=v3?20:0;const d=c.createDecipheriv('aes-256-gcm',k,b.subarray(n,n+12));d.setAuthTag(b.subarray(b.length-16));f.writeFileSync('backup.decrypted.sql',Buffer.concat([d.update(b.subarray(n+12,b.length-16)),d.final()]));"
```

Salt acak yang dipakai juga tersimpan di D1:
`wrangler d1 execute aliasfarm --remote --command "SELECT value FROM settings WHERE key='backup_salt'"`.

Jika tag GCM tidak valid (VAULT_KEY salah atau ciphertext terpotong), perintah
di atas gagal `Unsupported state or unable to authenticate data` — jangan
restore.

Lokal (persis yang dijalankan drill; file SQL sementara ditulis ke
`.wrangler/f14-restore.sql` dari `text` hasil `backup-check` yang sudah
didekripsi):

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
`GET /api/export` (body JSON `aliasfarm-export/v2` terenkripsi AES-256-GCM,
header `x-checksum` = SHA-256 ciphertext dan `x-export-encrypted: aes-256-gcm`)
dan kirim body yang sama ke `POST /api/import` dengan header `x-checksum`
tersebut. Import memverifikasi checksum **sebelum** menulis apa pun lalu
mendekripsi payload; checksum salah → `422 CHECKSUM_MISMATCH`, ciphertext/tag
rusak → `422 DECRYPT_FAILED`, keduanya tanpa menulis satu baris pun. Payload
JSON polos v1 (tanpa enkripsi) diimpor dengan `encrypted: false`. Import
idempoten per alias.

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
  -d "{\"key\":\"backup/2026-12-18.sql\",\"sha256\":\"<sha256 ciphertext>\"}"
```

`sha256` opsional: bila disertakan, server memverifikasinya dengan
`backups.sha256` sebelum menandai drill dan menolak `422 CHECKSUM_MISMATCH`
bila berbeda. Respons memuat `drill_at` non-null dan baris `backups` untuk key tersebut
tersimpan `drill_at = datetime('now')`; event `backup.drill` ikut dicatat.

## 6. Bersihkan state drill lokal

```bash
rm -rf .wrangler/f14-restore-state .wrangler/f14-import-state .wrangler/f14-restore.sql
```
