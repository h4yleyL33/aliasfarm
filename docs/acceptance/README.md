# Indeks acceptance F00–F27

Satu baris per fase; tiap berkas memuat output mentah `npm run verify` (atau
`npm run check` untuk fase awal) dan checklist acceptance fase tersebut.

- [F00](F00.md) — Fondasi
- [F01](F01.md) — Skema, migrasi, seed
- [F02](F02.md) — Vault crypto (M5)
- [F03](F03.md) — Modul admin referensi: personas, providers, domains
- [F04](F04.md) — M3 pembuatan alias + M4 email handler / OTP
- [F05](F05.md) — M8 lifecycle & warmup
- [F06](F06.md) — M12 adapter & model map
- [F07](F07.md) — M9 probing & anomali
- [F08](F08.md) — M13 router inti (+ perbaikan lanjutan F7)
- [F09](F09.md) — M14 circuit breaker & M15 cache
- [F10](F10.md) — M19 rotasi kunci vault & router, error handling, body guard
- [F11](F11.md) — M14 client key & pagar
- [F12](F12.md) — M15 dashboard
- [F13](F13.md) — M11 purge & arsip
- [F14](F14.md) — M18 Backup & DR
- [F15](F15.md) — M2 Domain Pool + Policy Backup/DR
- [F16](F16.md) — Follow-up Fase 15 + M16 Alert & Insiden
- [F17](F17.md) — M17 metrik & laporan (+ follow-up Fase 16)
- [F18](F18.md) — M6 kartu & telepon (+ perbaikan Fase 17)
- [F19](F19.md) — M7 ledger kredit (+ penutupan Fase 18)
- [F20](F20.md) — M10 rescue queue (+ penutupan Fase 19)
- [F21](F21.md) — M20 webhook & DLQ (+ penutupan Fase 20)
- [F22](F22.md) — M21 CI, migrasi, seed (+ penutupan Fase 21)
- [F23](F23.md) — M22 Runbook, Onboarding (+ penutupan Fase 21)
- [F24](F24.md) — hardening (§33, rate limit admin, redaksi log, events cap)
- [F25](F25.md) — serah terima (legacy dihapus, LIMITS.md, README final, tag v1.0.0)
- [F26](F26.md) — deploy produksi (cron ≤5, D1 remote, R2 bucket, secret, tail)
- [F27](F27.md) — Kiro `/v1/responses` + farming produksi (`kiro/auto`)
- [F28](F28.md) — pool multi-provider durable (TokenRouter + Griphub) & 8 sub-agen paralel
- [F29](F29.md) — 5 akun × 2 konkurensi = 10 slot + model abliterated/uncensored
- [F30](F30.md) — provider gratis uncensored/abliterated: Abliterated.cc + Mancer
- [F31](F31.md) — fix Mancer tools via `extra_body`, nama akun normal, batas trial Abliterated
- [F32](F32.md) — auto-refill akun Abliterated.cc + status 402 failover + observasi metrik failover
- [F33](F33.md) — distribusi kandidat router + cooldown TokenRouter 3 menit
- [F34](F34.md) - tambah akun TokenRouter otomatis dari dashboard (antrean `signup_jobs` + agen lokal Playwright)
- [F35](F35.md) - soft-disable Mancer & Griphub di D1 produksi + bersihkan OpenCode
- [F36](F36.md) - perbaikan 503 `NO_ACCOUNT all_throttled`: failover 10 akun + pemulihan `inflight` basi
- [F37](F37.md) - error router jelas untuk `circuit_open` / upstream 503 (status, kode, dan pesan upstream terakhir)
- [F38](F38.md) - failover otomatis 403 IP allowlist TokenRouter (cooldown akun + event `account.ip_denied`)
- [F39](F39.md) - optimasi CPU jalur router (Error 1102 Cloudflare Free: query settings/rute digabung, batch D1 tulis sukses, tabel rute statis)
- [F40](F40.md) - optimasi CPU router tahap 2 (Error 1102 Free: timingSafeEqual murni JS, 1 batch D1 pra-upstream + klaim atomik, batch penalti/log, body arrayBuffer)

Catatan: `F24-pra.md` adalah bukti pemeriksaan global sebelum Fase 24 dimulai
(bukan fase terpisah).
