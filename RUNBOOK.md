# RUNBOOK — Insiden Operasional aliasfarm (M22)

Runbook ini memuat **5 skenario insiden** yang masing-masing terdiri dari 5 bagian
wajib: **Gejala**, **Cek cepat**, **Langkah berurutan**, **Verifikasi pemulihan**,
dan **Rollback**.

Semua perintah ditulis dalam **PowerShell 5.1** dan bisa ditempel apa adanya
(copy-paste) tanpa mengubah nilai. Prasyarat:

- Worker berjalan lokal di `http://127.0.0.1:8787` (`npx wrangler dev --local`) dan
  `.dev.vars` memuat `API_KEY=dev_api_key_replace_me` dan `VAULT_KEY` tunggal
  (nilai default `.dev.vars.example`).
- Resource yang disebut sudah ada: domain `gmail.com` sebagai `primary` dan minimal
  satu akun. Skenario (e) memakai mock upstream repo di `http://127.0.0.1:8788`
  (jalankan `node scripts/mock-provider.mjs`) dan memastikan adapter `kiro` ada.
  Untuk produksi, ganti blok pengubahan `.dev.vars` + restart dengan
  `"nilai" | npx wrangler secret put <NAMA>` seperti ditunjukkan di skenario (c);
  perintah API-nya identik.
- Setiap skenario mengulang blok persiapan yang sama (`$AF`, `$API_KEY`, `$H`,
  fungsi `Invoke-AF`) sehingga satu skenario bisa dijalankan sendiri-sendiri.
  `Invoke-AF` mencetak `HTTP <status>` lalu body JSON mentah, termasuk saat
  respons 4xx/5xx.

---

## Skenario (a) — Domain primary mati / record MX hilang

### 1. Gejala

- `POST /api/alias` gagal `503 NO_DOMAIN` (`no healthy domain available`).
- `GET /api/domains` menunjukkan `primary_mx_ok=false`, `primary` berstatus
  `health="down"`, dan `summary.degraded=true`.
- Cek MX manual ke DNS-over-HTTPS gagal atau record MX domain kosong.

### 2. Cek cepat

```powershell
$AF = "http://127.0.0.1:8787"
$API_KEY = "dev_api_key_replace_me"
$H = @{ "x-api-key" = $API_KEY }
function Invoke-AF {
  param([string]$Method, [string]$Path, [string]$Json = "", [hashtable]$Headers = @{})
  if ($Headers.Count -eq 0) { $Headers = $H }
  $p = @{ Method = $Method; Uri = "$AF$Path"; Headers = $Headers; UseBasicParsing = $true }
  if ($Json -ne "") { $p.ContentType = "application/json"; $p.Body = $Json }
  try {
    $r = Invoke-WebRequest @p
    Write-Output ("HTTP " + [int]$r.StatusCode)
    Write-Output $r.Content
  } catch {
    $resp = $_.Exception.Response
    if ($null -eq $resp) { throw }
    $sr = New-Object System.IO.StreamReader($resp.GetResponseStream())
    Write-Output ("HTTP " + [int]$resp.StatusCode)
    Write-Output $sr.ReadToEnd()
  }
}
Invoke-AF GET "/api/domains"
Invoke-AF POST "/api/domains/gmail.com/check"
```

Interpretasi: `POST /api/domains/gmail.com/check` menjalankan resolusi MX via
DNS-over-HTTPS (Cloudflare lalu Google) dan **menyimpan** `mx_ok`, `health`,
`last_ok` ke D1. `GET /api/domains` saja tidak memperbarui status.

### 3. Langkah berurutan

1. Perbaiki record MX domain primary di penyedia DNS. Untuk latihan lokal, simulasi
   MX hilang bisa dilakukan dengan perintah berikut (produksi tidak perlu):

```powershell
npx wrangler d1 execute aliasfarm --local --command "UPDATE domains SET mx_ok = 0, health = 'down' WHERE domain = 'gmail.com'"
```

2. Buktikan kegagalan pembuatan alias saat domain turun (harapan `503 NO_DOMAIN`):

```powershell
Invoke-AF POST "/api/alias" '{"provider":"kiro"}'
```

3. Setelah record MX diperbaiki, segarkan status domain:

```powershell
Invoke-AF POST "/api/domains/gmail.com/check"
```

4. Jika domain primary tetap turun, siapkan domain `standby` (`googlemail.com`)
   dan cek kesehatannya. Perintah pertama membuat standby hanya bila belum ada:

```powershell
$doms = (Invoke-RestMethod -Method Get -Uri "$AF/api/domains" -Headers $H).domains
if (-not ($doms | Where-Object { $_.domain -eq "googlemail.com" })) { Invoke-AF POST "/api/domains" '{"domain":"googlemail.com","role":"standby"}' }
Invoke-AF POST "/api/domains/googlemail.com/check"
```

5. Pindahkan peran `primary` ke standby: pensiunkan domain lama lebih dulu
   (`retired_at`), lalu naikkan standby menjadi `primary` (satu role aktif hanya
   boleh dipakai satu domain):

```powershell
Invoke-AF PATCH "/api/domains/gmail.com" '{"retired_at":"2026-12-19 00:00:00"}'
Invoke-AF PATCH "/api/domains/googlemail.com" '{"role":"primary"}'
```

6. Setelah MX primary pulih, aktifkan kembali domain primary dan pensiunkan
   standby:

```powershell
Invoke-AF PATCH "/api/domains/googlemail.com" '{"retired_at":"2026-12-19 00:00:00"}'
Invoke-AF PATCH "/api/domains/gmail.com" '{"role":"primary","retired_at":null}'
Invoke-AF POST "/api/domains/gmail.com/check"
```

### 4. Verifikasi pemulihan

```powershell
Invoke-AF GET "/api/domains"
Invoke-AF POST "/api/domains/gmail.com/check"
Invoke-AF POST "/api/alias" '{"provider":"kiro"}'
```

Kriteria pulih: respons `check` memuat `"mx_ok":true` dan `"health":"ok"`;
`GET /api/domains` pada `summary` memuat `"primary_mx_ok":true` dan
`"degraded":false` (bila standby sehat); `POST /api/alias` mengembalikan
`HTTP 201` dengan `email` berakhiran `@gmail.com`.

### 5. Rollback

- Jika promosi standby justru membuat domain baru terpakai padahal MX primary
  sudah pulih, kembalikan peran seperti di langkah 6 (retire standby lebih dulu,
  lalu `role:"primary", retired_at:null` untuk `gmail.com`).
- Jika `POST /api/alias` masih `503 NO_DOMAIN` setelah rollback, ulangi
  `POST /api/domains/gmail.com/check`; status `health` hanya berubah lewat jalur
  ini. Tidak ada perubahan data alias yang perlu dibatalkan karena alias gagal
  tidak ditulis.

---

## Skenario (b) — Banyak akun cooling / dormant

### 1. Gejala

- `GET /api/accounts/eligible?provider=kiro` kosong atau jumlahnya turun drastis.
- `GET /api/accounts` menunjukkan banyak akun provider `kiro` dengan
  `state="cooling"` atau `state="dormant"` dan `health="cooling"`/`fail_count > 0`.
- `GET /api/rescue?state=pending` menumpuk; `GET /api/circuits` menunjukkan
  circuit provider `open`; `GET /api/report/low` menandai provider bermasalah.
- Gateway `POST /v1/chat/completions` mengembalikan `503 NO_ACCOUNT`.

### 2. Cek cepat

```powershell
$AF = "http://127.0.0.1:8787"
$API_KEY = "dev_api_key_replace_me"
$H = @{ "x-api-key" = $API_KEY }
function Invoke-AF {
  param([string]$Method, [string]$Path, [string]$Json = "", [hashtable]$Headers = @{})
  if ($Headers.Count -eq 0) { $Headers = $H }
  $p = @{ Method = $Method; Uri = "$AF$Path"; Headers = $Headers; UseBasicParsing = $true }
  if ($Json -ne "") { $p.ContentType = "application/json"; $p.Body = $Json }
  try {
    $r = Invoke-WebRequest @p
    Write-Output ("HTTP " + [int]$r.StatusCode)
    Write-Output $r.Content
  } catch {
    $resp = $_.Exception.Response
    if ($null -eq $resp) { throw }
    $sr = New-Object System.IO.StreamReader($resp.GetResponseStream())
    Write-Output ("HTTP " + [int]$resp.StatusCode)
    Write-Output $sr.ReadToEnd()
  }
}
Invoke-AF GET "/api/accounts"
Invoke-AF GET "/api/accounts/eligible?provider=kiro"
Invoke-AF GET "/api/rescue?state=pending"
Invoke-AF GET "/api/circuits"
Invoke-AF GET "/api/report/low"
```

`GET /api/accounts` mengembalikan semua akun; filter provider dilakukan di
PowerShell pada langkah berikut (`Where-Object { $_.provider_slug -eq "kiro" }`).

### 3. Langkah berurutan

1. Buka circuit provider yang `open` agar trafik bisa diuji lagi:

```powershell
Invoke-AF POST "/api/circuits/kiro/reset"
```

2. Nolkan kuota harian (`used_today`) semua akun bila penyebabnya kehabisan kuota:

```powershell
Invoke-AF POST "/api/dev/reset-quota"
```

3. Probe manual semua akun `cooling`/`dormant` milik provider (probe hanya jalan
   bila provider punya `health_url` dan adapter `enabled`; jika tidak, hasilnya
   `outcome="skipped"`):

```powershell
(Invoke-RestMethod -Method Get -Uri "$AF/api/accounts" -Headers $H).accounts | Where-Object { $_.provider_slug -eq "kiro" -and $_.state -in @("cooling", "dormant") } | ForEach-Object { Invoke-AF POST "/api/accounts/$($_.id)/probe" }
```

4. Selesaikan item rescue yang masih `pending`: tandai `working` lalu `done`.
   `done` mengembalikan akun ke `active`, `fail_count=0`, `health="ok"`.

```powershell
$items = (Invoke-RestMethod -Method Get -Uri "$AF/api/rescue?state=pending" -Headers $H).items
$items | ForEach-Object { Invoke-AF PATCH "/api/rescue/$($_.id)" '{"state":"working"}' }
$items | ForEach-Object { Invoke-AF PATCH "/api/rescue/$($_.id)" '{"state":"done"}' }
```

5. Untuk akun yang probe-nya masih `failed`/`skipped`, pulihkan manual lewat
   transisi legal (`cooling→active` dan `dormant→active` diizinkan). Ambil satu
   akun target lebih dulu agar ID-nya pasti:

```powershell
$target = ((Invoke-RestMethod -Method Get -Uri "$AF/api/accounts" -Headers $H).accounts | Where-Object { $_.provider_slug -eq "kiro" -and $_.state -in @("cooling", "dormant") } | Select-Object -First 1).id
Invoke-AF POST "/api/accounts/$target/transition" '{"to":"active","reason":"operator.recover"}'
```

6. Bila kapasitas harian kurang, naikkan `daily_cap` provider:

```powershell
Invoke-AF PATCH "/api/providers/kiro" '{"daily_cap":1000}'
```

### 4. Verifikasi pemulihan

```powershell
Invoke-AF GET "/api/accounts/eligible?provider=kiro"
Invoke-AF GET "/api/circuits"
Invoke-AF GET "/api/rescue?state=pending"
Invoke-AF GET "/api/report/low"
Invoke-AF POST "/api/alias" '{"provider":"kiro"}'
```

Kriteria pulih: `accounts/eligible` berisi minimal satu akun `state="active"`/
`state="warm"`; `circuits` tidak ada yang `open`; `rescue?state=pending`
`count=0`; `POST /api/alias` mengembalikan `HTTP 201`.

### 5. Rollback

- Jika akun `$target` ternyata masih gagal saat dipakai, kembalikan ke `cooling`
  (transisi `active→cooling` legal) dan biarkan probe/circuit membukanya kembali:

```powershell
Invoke-AF POST "/api/accounts/$target/transition" '{"to":"cooling","reason":"operator.rollback"}'
```

- Kembalikan `daily_cap` ke kondisi tanpa batas (`null`) bila kenaikan tidak
  diperlukan (nilai `0` berarti cap nol, bukan tanpa batas):

```powershell
Invoke-AF PATCH "/api/providers/kiro" '{"daily_cap":null}'
```

- Reset circuit tidak punya rute "buka paksa"; circuit akan terbuka lagi otomatis
  pada kegagalan beruntun berikutnya. Item rescue yang sudah `done` tidak bisa
  dibuka ulang (`PATCH` pada item `closed` → `422 VALIDATION`).

---

## Skenario (c) — Kebocoran kunci (`API_KEY`, `ROUTER_KEY`, `VAULT_KEY`)

### 1. Gejala

- `API_KEY` bocor: pemanggil tak dikenal bisa mengakses `/api/*`.
- `ROUTER_KEY` bocor: pemanggil tak dikenal bisa memakai `/v1/*` (`Bearer`).
- `VAULT_KEY` bocor: ciphertext rahasia akun di D1 bisa didekripsi pihak lain.

### 2. Cek cepat

```powershell
$AF = "http://127.0.0.1:8787"
$API_KEY = "dev_api_key_replace_me"
$H = @{ "x-api-key" = $API_KEY }
function Invoke-AF {
  param([string]$Method, [string]$Path, [string]$Json = "", [hashtable]$Headers = @{})
  if ($Headers.Count -eq 0) { $Headers = $H }
  $p = @{ Method = $Method; Uri = "$AF$Path"; Headers = $Headers; UseBasicParsing = $true }
  if ($Json -ne "") { $p.ContentType = "application/json"; $p.Body = $Json }
  try {
    $r = Invoke-WebRequest @p
    Write-Output ("HTTP " + [int]$r.StatusCode)
    Write-Output $r.Content
  } catch {
    $resp = $_.Exception.Response
    if ($null -eq $resp) { throw }
    $sr = New-Object System.IO.StreamReader($resp.GetResponseStream())
    Write-Output ("HTTP " + [int]$resp.StatusCode)
    Write-Output $sr.ReadToEnd()
  }
}
Invoke-AF GET "/api/health"
Invoke-AF GET "/api/keys/rotate-router"
Invoke-AF GET "/api/vault/rotate"
Invoke-AF GET "/api/accounts"
```

### 3. Langkah berurutan

**C1. Rotasi `API_KEY` (lokal: ubah `.dev.vars` + restart).** Kunci baru dibuat
otomatis; kunci lama langsung tidak berlaku setelah Worker restart.

```powershell
$NEW_API_KEY = "af_api_" + [guid]::NewGuid().ToString("N")
(Get-Content .dev.vars) -replace '^API_KEY=.*', "API_KEY=$NEW_API_KEY" | Set-Content .dev.vars -Encoding ASCII
$pids = @(Get-NetTCPConnection -LocalPort 8787 -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique)
$pids += @(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like "*wrangler*dev*" } | Select-Object -ExpandProperty ProcessId)
$pids | Sort-Object -Unique | ForEach-Object { Stop-Process -Id $_ -Force -ErrorAction SilentlyContinue }
Start-Process -FilePath "npx.cmd" -ArgumentList "wrangler", "dev", "--local" -WorkingDirectory (Get-Location)
Start-Sleep -Seconds 10
Invoke-AF GET "/api/health"
```

Produksi: simpan kunci yang sama dengan
`$NEW_API_KEY | npx wrangler secret put API_KEY` (tanpa restart manual; Worker
memuat secret baru pada deploy/secret update). Verifikasi kunci lama vs baru:

```powershell
Invoke-AF GET "/api/domains" -Headers @{ "x-api-key" = "dev_api_key_replace_me" }
Invoke-AF GET "/api/domains" -Headers @{ "x-api-key" = $NEW_API_KEY }
```

Setelah rotasi, pakai kunci baru untuk semua perintah berikut:

```powershell
$API_KEY = $NEW_API_KEY
$H = @{ "x-api-key" = $API_KEY }
```

**C2. Rotasi `ROUTER_KEY`.** Rute rotasi mengembalikan kunci baru satu kali dan
memberi masa tenggang 24 jam untuk kunci lama.

```powershell
$OLD_ROUTER_KEY = "dev_router_key_replace_me"
$rot = Invoke-RestMethod -Method Post -Uri "$AF/api/keys/rotate-router" -Headers $H
$NEW_ROUTER_KEY = $rot.router_key
Write-Output ("router_key_baru=" + $NEW_ROUTER_KEY)
Write-Output ("kunci_lama_valid_sampai=" + $rot.previous_expires_at + " grace_jam=" + $rot.grace_hours)
```

Produksi: `$NEW_ROUTER_KEY | npx wrangler secret put ROUTER_KEY`. Uji gateway
dengan kunci lama dan baru:

```powershell
Invoke-AF GET "/v1/models" -Headers @{ "Authorization" = "Bearer $OLD_ROUTER_KEY" }
Invoke-AF GET "/v1/models" -Headers @{ "Authorization" = "Bearer $NEW_ROUTER_KEY" }
```

**C3. Rotasi `VAULT_KEY` (ring dua versi + re-seal).** Kunci lama tetap di
ring sebagai versi `1`; kunci baru versi `2`. Penyegelan baru selalu memakai
versi tertinggi; baris lama dimigrasikan bertahap (maks 100 baris per panggilan
`POST /api/vault/rotate`).

```powershell
$OLD_VAULT_KEY = ((Get-Content .dev.vars | Where-Object { $_ -match '^VAULT_KEY=' }) -replace '^VAULT_KEY=', '')
$NEW_VAULT_KEY = -join ((1..32) | ForEach-Object { '{0:x2}' -f (Get-Random -Minimum 0 -Maximum 256) })
$RING = '{"1":"' + $OLD_VAULT_KEY + '","2":"' + $NEW_VAULT_KEY + '"}'
(Get-Content .dev.vars | Where-Object { $_ -notmatch '^(VAULT_KEY|VAULT_KEYS)=' }) + "VAULT_KEYS=$RING" | Set-Content .dev.vars -Encoding ASCII
$pids = @(Get-NetTCPConnection -LocalPort 8787 -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique)
$pids += @(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like "*wrangler*dev*" } | Select-Object -ExpandProperty ProcessId)
$pids | Sort-Object -Unique | ForEach-Object { Stop-Process -Id $_ -Force -ErrorAction SilentlyContinue }
Start-Process -FilePath "npx.cmd" -ArgumentList "wrangler", "dev", "--local" -WorkingDirectory (Get-Location)
Start-Sleep -Seconds 10
Invoke-AF GET "/api/health"
```

Produksi: `$RING | npx wrangler secret put VAULT_KEYS` (secret `VAULT_KEY` lama
boleh tetap ada; ring `VAULT_KEYS` yang dipakai). Cek status lalu jalankan
migrasi sampai `remaining=0`:

```powershell
Invoke-AF GET "/api/vault/rotate"
do {
  $vr = Invoke-RestMethod -Method Post -Uri "$AF/api/vault/rotate" -Headers $H
  Write-Output ("remaining=" + $vr.remaining + " version=" + $vr.version)
} while ($vr.remaining -gt 0)
```

Verifikasi satu akun masih bisa didekripsi (pakai `id` akun pertama):

```powershell
$accId = (Invoke-RestMethod -Method Get -Uri "$AF/api/accounts" -Headers $H).accounts[0].id
Invoke-AF POST "/api/accounts/$accId/reveal?field=password"
```

Setelah `remaining=0` dan reveal berhasil, kunci lama boleh dihapus dari ring
dengan hanya menyisakan versi `2`:

```powershell
$RING_FINAL = '{"2":"' + $NEW_VAULT_KEY + '"}'
(Get-Content .dev.vars | Where-Object { $_ -notmatch '^VAULT_KEYS=' }) + "VAULT_KEYS=$RING_FINAL" | Set-Content .dev.vars -Encoding ASCII
```

Produksi: `$RING_FINAL | npx wrangler secret put VAULT_KEYS`.

### 4. Verifikasi pemulihan

```powershell
Invoke-AF GET "/api/domains" -Headers @{ "x-api-key" = "dev_api_key_replace_me" }
Invoke-AF GET "/api/domains" -Headers @{ "x-api-key" = $NEW_API_KEY }
Invoke-AF GET "/api/keys/rotate-router"
Invoke-AF GET "/v1/models" -Headers @{ "Authorization" = "Bearer $NEW_ROUTER_KEY" }
Invoke-AF GET "/api/vault/rotate"
Invoke-AF POST "/api/accounts/$accId/reveal?field=password"
```

Kriteria pulih:

- `API_KEY` lama → `HTTP 401` (`UNAUTHORIZED`), kunci baru → `HTTP 200`.
- `GET /api/keys/rotate-router` → `active=true`; `/v1/models` dengan
  `$NEW_ROUTER_KEY` → `HTTP 200` (kunci lama masih `200` sampai
  `previous_expires_at`, lalu `401`).
- `GET /api/vault/rotate` → `remaining=0`, `version=2`; reveal akun → `HTTP 200`
  dan password sama seperti sebelumnya.

### 5. Rollback

- **`API_KEY`**: tidak ada masa tenggang. Bila kunci baru bermasalah, tulis ulang
  kunci lama ke `.dev.vars` (atau `dev_api_key_replace_me | npx wrangler secret put API_KEY`),
  restart, lalu `Invoke-AF GET "/api/domains" -Headers @{ "x-api-key" = "dev_api_key_replace_me" }`
  harus `200`. Ini hanya aman jika kunci lama belum benar-benar bocor; jika sudah
  bocor, rotasi ulang dengan `$NEW_API_KEY` baru.
- **`ROUTER_KEY`**: kunci lama tetap diterima selama 24 jam. Rollback cepat =
  kembali memakai `$OLD_ROUTER_KEY` di klien (tidak perlu mengubah secret). Jika
  masa tenggang habis, jalankan lagi `POST /api/keys/rotate-router` untuk
  mendapatkan kunci baru berikutnya dan simpan ke secret `ROUTER_KEY`.
- **`VAULT_KEY`** (sebelum `remaining=0`): hapus versi `2` dari ring dengan
  perintah berikut, restart, lalu `POST /api/vault/rotate` harus `503 KEY_MISSING`
  sementara baris lama tetap terbaca dengan kunci versi `1`:

```powershell
$RING_LAMA = '{"1":"' + $OLD_VAULT_KEY + '"}'
(Get-Content .dev.vars | Where-Object { $_ -notmatch '^VAULT_KEYS=' }) + "VAULT_KEYS=$RING_LAMA" | Set-Content .dev.vars -Encoding ASCII
```

  Setelah `remaining=0` (semua baris versi `2`), **jangan** hapus versi `2` dari
  ring sebelum yakin kunci baru aman; rollback = pertahankan kedua kunci di ring
  sampai verifikasi selesai.

---

## Skenario (d) — Penghapusan purge tidak sengaja

### 1. Gejala

- Akun/alias yang masih diharapkan hilang dari `GET /api/accounts` atau gagal
  dibuat ulang (`409 ALIAS_TOMBSTONED` / `409 CONFLICT`).
- `POST /api/purge` (dry-run) menunjukkan kandidat yang tidak diinginkan, atau
  `POST /api/purge?apply=1` sudah terlanjur dijalankan (mis. cron `03:30` dengan
  `purge_enabled=1`).
- Baris `tombstones` bertambah dengan `reason="account_dormant_90d"` atau
  `"alias_expired"`.

### 2. Cek cepat

```powershell
$AF = "http://127.0.0.1:8787"
$API_KEY = "dev_api_key_replace_me"
$H = @{ "x-api-key" = $API_KEY }
function Invoke-AF {
  param([string]$Method, [string]$Path, [string]$Json = "", [hashtable]$Headers = @{})
  if ($Headers.Count -eq 0) { $Headers = $H }
  $p = @{ Method = $Method; Uri = "$AF$Path"; Headers = $Headers; UseBasicParsing = $true }
  if ($Json -ne "") { $p.ContentType = "application/json"; $p.Body = $Json }
  try {
    $r = Invoke-WebRequest @p
    Write-Output ("HTTP " + [int]$r.StatusCode)
    Write-Output $r.Content
  } catch {
    $resp = $_.Exception.Response
    if ($null -eq $resp) { throw }
    $sr = New-Object System.IO.StreamReader($resp.GetResponseStream())
    Write-Output ("HTTP " + [int]$resp.StatusCode)
    Write-Output $sr.ReadToEnd()
  }
}
Invoke-AF POST "/api/purge"
Invoke-AF GET "/api/accounts"
npx wrangler d1 execute aliasfarm --local --command "SELECT id, alias, provider_slug, reason, archive_key, deleted_at FROM tombstones ORDER BY deleted_at DESC, id DESC LIMIT 10"
npx wrangler d1 execute aliasfarm --local --command "SELECT key, value FROM settings WHERE key IN ('purge_enabled', 'purge_once')"
```

Dry-run `POST /api/purge` hanya membaca; `?apply=1` yang menulis arsip R2 +
tombstone + menghapus baris.

### 3. Langkah berurutan

1. Hentikan apply otomatis sementara agar cron berikutnya tidak menghapus lagi:

```powershell
npx wrangler d1 execute aliasfarm --local --command "UPDATE settings SET value = '0' WHERE key = 'purge_enabled'"
```

2. Ambil tombstone akun (yang punya `archive_key`) dan tombstone alias (yang
   `archive_key`-nya `NULL`) terbaru. JSON dari wrangler di-parse langsung oleh
   PowerShell; bila tidak ada baris, variabelnya `$null`:

```powershell
$t = ((npx wrangler d1 execute aliasfarm --local --json --command "SELECT alias, provider_slug, reason, archive_key FROM tombstones WHERE archive_key IS NOT NULL ORDER BY deleted_at DESC, id DESC LIMIT 1" 2>$null | Out-String) | ConvertFrom-Json)[0].results[0]
$ta = ((npx wrangler d1 execute aliasfarm --local --json --command "SELECT alias, provider_slug, reason FROM tombstones WHERE archive_key IS NULL ORDER BY deleted_at DESC, id DESC LIMIT 1" 2>$null | Out-String) | ConvertFrom-Json)[0].results[0]
Write-Output ("tombstone_akun=" + $t.alias + " tombstone_alias=" + $ta.alias)
```

**Jalur A — akun dormant yang dipurge (`$t` terisi, `archive_key` tidak kosong).**

3. Baca arsip R2 lewat rute support. Respons memuat `row` = baris akun lengkap
   (ciphertext rahasia tetap utuh):

```powershell
$arch = Invoke-RestMethod -Method Get -Uri "$AF/api/internal/r2-check?key=$([uri]::EscapeDataString($t.archive_key))" -Headers $H
Write-Output ("exists=" + $arch.exists + " bytes=" + $arch.bytes + " sha256_cocok=" + ($arch.sha256 -eq $arch.metadata_sha256))
$arch.row | ConvertTo-Json -Depth 8
```

4. Kembalikan baris akun dari arsip memakai jalur impor JSON polos (v1) —
   `POST /api/import` menerima payload `{tables:{accounts:[...]}}` selama header
   `x-checksum` sama dengan SHA-256 byte body:

```powershell
$payload = '{"tables":{"accounts":[' + ($arch.row | ConvertTo-Json -Depth 8 -Compress) + ']}}'
$bodyBytes = [Text.Encoding]::UTF8.GetBytes($payload)
$sha = ([Security.Cryptography.SHA256]::Create().ComputeHash($bodyBytes) | ForEach-Object { $_.ToString("x2") }) -join ""
$imp = Invoke-WebRequest -Method Post -Uri "$AF/api/import" -Headers @{ "x-api-key" = $API_KEY; "x-checksum" = $sha } -ContentType "application/json" -Body $bodyBytes -UseBasicParsing
Write-Output ("HTTP " + [int]$imp.StatusCode)
Write-Output $imp.Content
```

5. Bersihkan tombstone alias akun yang sudah dipulihkan supaya nama tersebut
   tidak terkunci 30 hari:

```powershell
npx wrangler d1 execute aliasfarm --local --command "DELETE FROM tombstones WHERE alias = '$($t.alias)'"
```

**Jalur B — alias kedaluwarsa yang dipurge (`$t` kosong, `$ta` terisi).** Alias
tidak punya arsip akun. Hapus tombstone-nya agar tidak terkunci 30 hari, lalu
buat ulang alias dengan nama yang sama:

```powershell
npx wrangler d1 execute aliasfarm --local --command "DELETE FROM tombstones WHERE alias = '$($ta.alias)' AND archive_key IS NULL"
Invoke-AF POST "/api/alias" ('{"provider":"' + $ta.provider_slug + '","alias":"' + $ta.alias + '"}')
```

### 4. Verifikasi pemulihan

Jalur A (akun):

```powershell
Invoke-AF GET "/api/accounts"
Invoke-AF GET "/api/accounts/$($arch.row.id)"
Invoke-AF POST "/api/accounts/$($arch.row.id)/reveal?field=password"
npx wrangler d1 execute aliasfarm --local --command "SELECT COUNT(*) AS sisa FROM tombstones WHERE alias = '$($t.alias)'"
```

Jalur B (alias):

```powershell
Invoke-AF GET "/api/accounts"
npx wrangler d1 execute aliasfarm --local --command "SELECT COUNT(*) AS sisa FROM tombstones WHERE alias = '$($ta.alias)'"
```

Kriteria pulih: jalur A — akun target muncul lagi di `GET /api/accounts` dengan
`id` sama, `reveal` mengembalikan `HTTP 200` (ciphertext dari arsip bisa
didekripsi dengan kunci vault yang sama), dan `sisa=0` untuk tombstone alias
target; jalur B — `POST /api/alias` mengembalikan `HTTP 201` dengan `email` sama
dengan `$ta.alias` dan `sisa=0`.

### 5. Rollback

- Jika baris akun hasil impor ternyata salah/duplikat, hapus lagi akun tersebut
  dan biarkan tombstone menjadi sumber pemulihan berikutnya:

```powershell
npx wrangler d1 execute aliasfarm --local --command "DELETE FROM accounts WHERE id = $($arch.row.id)"
```

- Jika alias hasil jalur B salah buat, hapus alias itu dan pulihkan tombstone
  30 harinya:

```powershell
npx wrangler d1 execute aliasfarm --local --command "DELETE FROM aliases WHERE alias = '$($ta.alias)'"
npx wrangler d1 execute aliasfarm --local --command "INSERT INTO tombstones (alias, provider_slug, reason, archive_key) VALUES ('$($ta.alias)', '$($ta.provider_slug)', 'alias_expired', NULL)"
```

- Aktifkan kembali purge otomatis hanya setelah pemulihan terverifikasi:

```powershell
npx wrangler d1 execute aliasfarm --local --command "UPDATE settings SET value = '1' WHERE key = 'purge_enabled'"
```

---

## Skenario (e) — Provider mengubah API (adapter tiba-tiba 4xx)

### 1. Gejala

- Gateway `POST /v1/chat/completions` gagal untuk model provider terkait
  (`ALL_FAILED` / `502`) dan `GET /api/circuits` menunjukkan circuit provider
  `open`.
- `GET /api/adapters/kiro` menunjukkan `last_test_status` 4xx (mis. `404`) dan
  `GET /api/alerts` mencatat alert kegagalan provider.
- Akun `fail_count` naik; setelah 3 kegagalan beruntun akun masuk `cooling`.

### 2. Cek cepat

```powershell
$AF = "http://127.0.0.1:8787"
$API_KEY = "dev_api_key_replace_me"
$H = @{ "x-api-key" = $API_KEY }
function Invoke-AF {
  param([string]$Method, [string]$Path, [string]$Json = "", [hashtable]$Headers = @{})
  if ($Headers.Count -eq 0) { $Headers = $H }
  $p = @{ Method = $Method; Uri = "$AF$Path"; Headers = $Headers; UseBasicParsing = $true }
  if ($Json -ne "") { $p.ContentType = "application/json"; $p.Body = $Json }
  try {
    $r = Invoke-WebRequest @p
    Write-Output ("HTTP " + [int]$r.StatusCode)
    Write-Output $r.Content
  } catch {
    $resp = $_.Exception.Response
    if ($null -eq $resp) { throw }
    $sr = New-Object System.IO.StreamReader($resp.GetResponseStream())
    Write-Output ("HTTP " + [int]$resp.StatusCode)
    Write-Output $sr.ReadToEnd()
  }
}
Invoke-AF GET "/api/adapters/kiro"
Invoke-AF POST "/api/adapters/kiro/test"
Invoke-AF GET "/api/circuits"
Invoke-AF GET "/api/providers/kiro"
Invoke-AF GET "/api/alerts"
```

`POST /api/adapters/kiro/test` selalu menjawab `HTTP 200` dengan hasil tes di
body (`status`, `ms`, `snippet`); `status` upstream 4xx itulah yang menjadi
bukti. `last_test_status` diperbarui ke status upstream tersebut.

### 3. Langkah berurutan

1. Pastikan adapter `kiro` ada (buat bila belum), lalu nonaktifkan sementara
   agar trafik tidak diarahkan ke endpoint yang sudah berubah:

```powershell
$ad = (Invoke-RestMethod -Method Get -Uri "$AF/api/adapters" -Headers $H).adapters | Where-Object { $_.provider_slug -eq "kiro" }
if (-not $ad) { Invoke-AF POST "/api/adapters" '{"provider_slug":"kiro","base_url":"http://127.0.0.1:8788","auth_style":"none","extra_headers":{"x-mock-ua":"mock/1"}}' }
Invoke-AF PATCH "/api/adapters/kiro" '{"enabled":false}'
```

2. Perbarui endpoint/kredensial adapter sesuai API baru provider. Contoh konkret
   di bawah memakai mock upstream repo (`http://127.0.0.1:8788`, header
   `x-mock-ua: mock/1`). Setiap perubahan `base_url`, `auth_style`, `auth_name`,
   atau `extra_headers` mengosongkan `last_test_status` sehingga adapter wajib
   dites ulang:

```powershell
Invoke-AF PATCH "/api/adapters/kiro" '{"base_url":"http://127.0.0.1:8788","auth_style":"none","auth_name":null,"extra_headers":{"x-mock-ua":"mock/1"}}'
Invoke-AF GET "/api/adapters/kiro"
```

3. Uji adapter ke endpoint baru (harus `status` 2xx):

```powershell
Invoke-AF POST "/api/adapters/kiro/test"
```

4. Aktifkan kembali adapter. Jika tes belum 2xx, rute ini menolak dengan
   `409 NEED_TEST`:

```powershell
Invoke-AF PATCH "/api/adapters/kiro" '{"enabled":true}'
```

5. Buka circuit provider agar trafik mencoba lagi:

```powershell
Invoke-AF POST "/api/circuits/kiro/reset"
```

6. Pulihkan akun yang terlanjur `cooling` (probe manual, lalu transisi manual
   bila probe tidak tersedia):

```powershell
(Invoke-RestMethod -Method Get -Uri "$AF/api/accounts" -Headers $H).accounts | Where-Object { $_.provider_slug -eq "kiro" -and $_.state -eq "cooling" } | ForEach-Object { Invoke-AF POST "/api/accounts/$($_.id)/probe" }
```

### 4. Verifikasi pemulihan

```powershell
Invoke-AF GET "/api/adapters/kiro"
Invoke-AF POST "/api/adapters/kiro/test"
Invoke-AF GET "/api/circuits"
Invoke-AF GET "/api/accounts/eligible?provider=kiro"
Invoke-AF POST "/api/alias" '{"provider":"kiro"}'
```

Kriteria pulih: `GET /api/adapters/kiro` menunjukkan `enabled=true`,
`last_test_status=200`; `POST /api/adapters/kiro/test` mengembalikan `status=200`;
`GET /api/circuits` tidak ada yang `open`; `accounts/eligible` berisi akun sehat;
`POST /api/alias` mengembalikan `HTTP 201`.

### 5. Rollback

- Jika endpoint baru ternyata lebih buruk, kembalikan adapter ke konfigurasi
  mock upstream yang sudah terbukti sehat (`http://127.0.0.1:8788`,
  `auth_style:"none"`, header `x-mock-ua: mock/1`) lewat `PATCH` berikut:

```powershell
Invoke-AF PATCH "/api/adapters/kiro" '{"base_url":"http://127.0.0.1:8788","auth_style":"none","auth_name":null,"extra_headers":{"x-mock-ua":"mock/1"},"enabled":false}'
Invoke-AF POST "/api/adapters/kiro/test"
Invoke-AF PATCH "/api/adapters/kiro" '{"enabled":true}'
```

- Rollback selalu mengosongkan `last_test_status` (karena kredensial/endpoint
  berubah), jadi urutannya wajib: `PATCH` → `POST .../test` → `PATCH enabled:true`.
  Jika tes mengembalikan 4xx, biarkan adapter `enabled=false` dan set provider
  `skip` agar alias baru tidak diarahkan ke provider rusak:

```powershell
Invoke-AF PATCH "/api/providers/kiro" '{"status":"skip"}'
```

- Circuit yang sudah di-reset tidak bisa ditutup manual; ia akan terbuka lagi
  otomatis bila kegagalan beruntun berlanjut.
