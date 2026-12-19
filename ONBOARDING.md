# ONBOARDING — Menambah Provider Baru di aliasfarm (M22)

Panduan ini menambahkan satu provider baru bernama **`nimbus`** dari nol sampai
layak dipakai `POST /api/alias` dan gateway. Urutannya:

1. buat provider (`status="probe"`, `trial_kind="unknown"`),
2. buat akun pertama + **probe manual**,
3. isi **parser** (regex 1 capture group + priority field),
4. isi **adapter**,
5. tes adapter (wajib 2xx),
6. aktifkan adapter,
7. tambah model_map,
8. probe ulang,
9. isi `trial_kind` + **score** (+ `reviewed_at`),
10. naikkan `status` dari `probe` ke `active`,
11. verifikasi end-to-end.

Semua perintah PowerShell 5.1 di bawah bisa ditempel apa adanya. Prasyarat:

- Worker berjalan di `http://127.0.0.1:8787` (`npx wrangler dev --local`) dan
  `.dev.vars` memuat `API_KEY=dev_api_key_replace_me`.
- Mock upstream repo berjalan di `http://127.0.0.1:8788`
  (`node scripts/mock-provider.mjs`). Endpoint `GET /health` mock menjawab 200;
  `POST /v1/chat/completions` mock menjawab 200 hanya bila header
  `x-mock-ua: mock/1` dikirim.
- Tersedia satu domain sehat untuk pembuatan alias. Blok prasyarat di bawah
  membuat `gmail.com` sebagai `primary` bila belum ada lalu menyegarkan status
  MX-nya.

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
$doms = (Invoke-RestMethod -Method Get -Uri "$AF/api/domains" -Headers $H).domains
if (-not ($doms | Where-Object { $_.domain -eq "gmail.com" })) { Invoke-AF POST "/api/domains" '{"domain":"gmail.com","role":"primary"}' }
Invoke-AF POST "/api/domains/gmail.com/check"
```

---

## 1. Buat provider `nimbus` (status `probe`)

`POST /api/providers` membutuhkan `slug` dan `name`. `health_url` dipakai probe
akun; `trial_kind` awal `unknown`, `status` awal `probe`, `score` awal `0`.

```powershell
Invoke-AF POST "/api/providers" '{"slug":"nimbus","name":"Nimbus","signup_url":"http://127.0.0.1:8788/signup","health_url":"http://127.0.0.1:8788/health","trial_kind":"unknown","status":"probe","score":0,"card_required":false,"phone_required":false,"totp_required":false}'
```

Respons `HTTP 201` dengan `provider.slug="nimbus"`, `provider.status="probe"`.

## 2. Buat akun pertama + probe manual

Akun harus berstatus selain `created` agar bisa di-probe (`created` →
`ILLEGAL_TRANSITION`). Karena adapter belum ada, probe pertama akan
`outcome="skipped"` — itu normal; probe diulang di langkah 8 setelah adapter
aktif.

```powershell
$acc = Invoke-RestMethod -Method Post -Uri "$AF/api/accounts" -Headers $H -ContentType "application/json" -Body '{"alias":"nimbus-1@example.com","provider_slug":"nimbus","email":"nimbus1@nimbus.test","state":"verified"}'
$accId = $acc.account.id
Write-Output ("account_id=" + $accId + " alias=" + $acc.account.alias)
Invoke-AF POST "/api/accounts/$accId/probe"
```

Respons pembuatan `HTTP 201` berisi `account` dan `secrets` (password/TOTP/
backup codes hanya muncul sekali di sini). Probe pertama menjawab
`{"status":null,"ms":0,"outcome":"skipped"}` selama adapter belum enabled.

## 3. Isi parser (regex 1 capture group)

`POST /api/parsers` menyimpan regex OTP per provider. Syarat: `regex` 1–200
karakter dan **tepat satu capture group**; `priority_field` salah satu dari
`subject`, `body`, `any` (default `any`). Slug parser = `provider_slug`
(`nimbus`), jadi cukup satu parser per provider.

```powershell
Invoke-AF POST "/api/parsers" '{"provider_slug":"nimbus","regex":"kode verifikasi (\\d{6})","priority_field":"subject","enabled":true}'
```

Respons `HTTP 201` dengan `parser.provider_slug="nimbus"` dan regex tersimpan
`kode verifikasi (\d{6})` (satu capture group untuk 6 digit OTP).

## 4. Isi adapter

`POST /api/adapters` wajib memuat `provider_slug`, `base_url`, `auth_style`,
dan `timeout_ms` (1000–300000). `base_url` http hanya diizinkan untuk loopback
(`127.0.0.1`). Header tambahan untuk mock upstream (`x-mock-ua: mock/1`)
dikirim lewat `extra_headers` (maksimal 20 pasangan string). Adapter baru
selalu `enabled=false`.

```powershell
Invoke-AF POST "/api/adapters" '{"provider_slug":"nimbus","base_url":"http://127.0.0.1:8788","auth_style":"none","extra_headers":{"x-mock-ua":"mock/1"},"timeout_ms":5000}'
```

## 5. Tes adapter (wajib 2xx)

`POST /api/adapters/nimbus/test` mengirim `POST /v1/chat/completions` minimal
(`max_tokens:1`) ke `base_url` dan **selalu** menjawab `HTTP 200`; hasil
sebenarnya ada di body (`result.status`). Nilai `result.status` juga disimpan
sebagai `last_test_status` yang menjadi syarat `enabled=true`.

```powershell
Invoke-AF POST "/api/adapters/nimbus/test"
Invoke-AF GET "/api/adapters/nimbus"
```

Kriteria lolos: `result.status=200` (2xx) dan `adapter.last_test_status=200`.

## 6. Aktifkan adapter

`PATCH /api/adapters/nimbus {"enabled":true}` ditolak `409 NEED_TEST` bila
`last_test_status` belum 2xx. Bila `base_url`, `auth_style`, `auth_name`, atau
`extra_headers` diubah setelah tes, `last_test_status` direset `NULL` sehingga
tes (langkah 5) harus diulang sebelum enable.

```powershell
Invoke-AF PATCH "/api/adapters/nimbus" '{"enabled":true}'
```

## 7. Tambah model_map

`POST /api/model_map` memetakan alias model publik ke `provider_slug` +
`upstream_model`. Bentuk alias wajib `{provider}/{nama}` dan segmen provider
harus sama dengan `provider_slug` (jadi `nimbus/chat`). `tier` default
`standard`, `cache_ttl` 0–86400 detik.

```powershell
Invoke-AF POST "/api/model_map" '{"alias":"nimbus/chat","provider_slug":"nimbus","upstream_model":"nimbus-1","tier":"standard","cache_ttl":0}'
```

## 8. Probe manual ulang (health check)

Sekarang provider punya `health_url` dan adapter `enabled=true`, sehingga probe
memanggil `GET http://127.0.0.1:8788/health`.

```powershell
Invoke-AF POST "/api/accounts/$accId/probe"
```

Kriteria lolos: respons memuat `"status":200` dan `"outcome":"ok"` (bukan
`"skipped"`/`"failed"`).

## 9. Isi `trial_kind` + score

`PATCH /api/providers/nimbus` mengisi klasifikasi trial, **score** 0–100, dan
`reviewed_at` (format `YYYY-MM-DD HH:MM:SS`). `score` menentukan apakah provider
lolos ambang `settings.min_score` (default 60) saat `POST /api/alias`; nilai di
bawah ambang → `409 PROVIDER_LOW_SCORE`.

```powershell
Invoke-AF PATCH "/api/providers/nimbus" '{"trial_kind":"durable","score":78,"confidence":80,"reviewed_at":"2026-12-19 00:00:00"}'
```

Respons `HTTP 200` dengan `provider.trial_kind="durable"`, `provider.score=78`,
`provider.confidence=80`, `provider.reviewed_at="2026-12-19 00:00:00"`.

## 10. Naikkan status `probe` → `active`

Status provider: `active`, `probe`, `skip`, `dead`. `skip` membuat
`POST /api/alias` menolak `409 PROVIDER_SKIP`. Setelah probe, parser, adapter,
model_map, `trial_kind`, dan score terisi, naikkan status ke `active`.

```powershell
Invoke-AF PATCH "/api/providers/nimbus" '{"status":"active"}'
```

## 11. Verifikasi end-to-end

```powershell
Invoke-AF GET "/api/providers/nimbus"
Invoke-AF GET "/api/parsers"
Invoke-AF GET "/api/adapters/nimbus"
Invoke-AF GET "/api/model_map"
Invoke-AF POST "/api/alias" '{"provider":"nimbus"}'
```

Kriteria selesai:

- `provider.status="active"`, `trial_kind="durable"`, `score=78`, ada
  `reviewed_at`;
- `parsers` memuat entri `nimbus` (`regex` dengan tepat satu capture group,
  `priority_field="subject"`);
- `adapter` `nimbus` `enabled=true` dan `last_test_status=200`;
- `model_map` memuat pasangan alias `nimbus/chat` → `nimbus`/`nimbus-1`;
- `POST /api/alias {"provider":"nimbus"}` mengembalikan `HTTP 201` dengan
  `alias`, `email`, `recovery_alias`, `recovery_depth`, `degraded`, dan
  `expires_at`.

## Rollback onboarding

Bila provider baru dibatalkan sebelum dipakai, urutan aman: turunkan status ke
`skip` dulu (mencegah `POST /api/alias` memilihnya), lalu hapus adapter/parser/
model_map lewat rute `DELETE` yang tersedia (`DELETE /api/adapters/nimbus`;
parser dan model_map tidak punya rute hapus sehingga dinonaktifkan lewat
`PATCH`), dan akhiri dengan `"status":"dead"` bila provider tidak dipakai lagi.

```powershell
Invoke-AF PATCH "/api/providers/nimbus" '{"status":"skip"}'
Invoke-AF PATCH "/api/parsers/nimbus" '{"enabled":false}'
Invoke-AF PATCH "/api/model_map/nimbus/chat" '{"enabled":false}'
Invoke-AF DELETE "/api/adapters/nimbus"
Invoke-AF PATCH "/api/providers/nimbus" '{"status":"dead"}'
```
