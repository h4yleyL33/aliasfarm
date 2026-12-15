# mailfarm

Alias email sekali pakai untuk satu orang, jalan di Cloudflare Workers + D1 + Email Routing.

Semua email yang masuk ke `<apa-saja>@hayleee.site` disimpan ke D1 lalu diforward ke Gmail pemilik.
Email ke alias yang tidak terdaftar atau sudah kedaluwarsa ditolak.

## Prasyarat

- Node.js 18+
- Akun Cloudflare dengan domain `hayleee.site` aktif di zona yang sama
- Gmail tujuan sudah diverifikasi di Cloudflare Email Routing

## Setup

```bash
npm install
npx wrangler login