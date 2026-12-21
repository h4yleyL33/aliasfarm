/**
 * Halaman dashboard M15 (Fase 12): HTML + CSS + JS inline, tanpa framework
 * dan tanpa CDN. Semua permintaan data memakai cookie sesi (API_KEY turunan);
 * mutasi menambahkan header `x-csrf` dari cookie `af_csrf`.
 */

export function loginPageHtml(): string {
  return `<!doctype html>
<html lang="id">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>aliasfarm — login</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; font: 15px/1.5 system-ui, sans-serif; background: #0f172a; color: #e2e8f0; }
  form { width: min(360px, 90vw); background: #1e293b; padding: 28px; border-radius: 14px; box-shadow: 0 12px 40px #0008; }
  h1 { margin: 0 0 16px; font-size: 20px; }
  label { display: block; margin-bottom: 6px; color: #94a3b8; font-size: 13px; }
  input { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: inherit; font: inherit; }
  button { margin-top: 14px; width: 100%; padding: 10px; border: 0; border-radius: 8px; background: #38bdf8; color: #082f49; font-weight: 700; cursor: pointer; }
  button:disabled { opacity: .6; }
  #err { margin-top: 10px; color: #f87171; min-height: 20px; font-size: 13px; }
</style>
</head>
<body>
<form id="login-form">
  <h1>aliasfarm</h1>
  <label for="key">API key</label>
  <input id="key" name="key" type="password" autocomplete="current-password" required autofocus>
  <button id="submit" type="submit">Masuk</button>
  <div id="err"></div>
</form>
<script>
(function () {
  var form = document.getElementById('login-form');
  var input = document.getElementById('key');
  var err = document.getElementById('err');
  var button = document.getElementById('submit');
  form.addEventListener('submit', function (ev) {
    ev.preventDefault();
    err.textContent = '';
    button.disabled = true;
    fetch('/api/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: input.value })
    }).then(function (res) {
      if (res.ok) { window.location.href = '/monitor'; return null; }
      return res.text().then(function (txt) { throw new Error(res.status + ' ' + txt.slice(0, 160)); });
    }).catch(function (e) {
      err.textContent = 'Login gagal: ' + e.message;
      button.disabled = false;
    });
  });
})();
</script>
</body>
</html>`;
}

export function monitorPageHtml(): string {
  return `<!doctype html>
<html lang="id">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>aliasfarm — monitor</title>
<style>
  :root { color-scheme: dark; --bg:#0b1220; --panel:#111c30; --line:#243249; --muted:#8ea0bb; --text:#e6eefc; --accent:#38bdf8; --bad:#f87171; --good:#34d399; --warn:#fbbf24; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 20px; background: var(--bg); color: var(--text); font: 14px/1.45 system-ui, sans-serif; }
  h1 { margin: 0; font-size: 20px; }
  h2 { margin: 0 0 10px; font-size: 15px; }
  header { display: flex; flex-wrap: wrap; gap: 14px; align-items: center; justify-content: space-between; margin-bottom: 14px; }
  .flags { display: flex; flex-wrap: wrap; gap: 12px; }
  .flag { display: flex; gap: 6px; align-items: center; background: var(--panel); border: 1px solid var(--line); padding: 6px 10px; border-radius: 9px; }
  .banner { margin-bottom: 14px; padding: 10px 14px; border-radius: 10px; background: #3b1d1d; border: 1px solid var(--bad); }
  .banner:empty { display: none; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(230px, 1fr)); gap: 12px; margin-bottom: 16px; }
  section { background: var(--panel); border: 1px solid var(--line); border-radius: 12px; padding: 14px; margin-bottom: 16px; overflow-x: auto; }
  .card { background: var(--panel); border: 1px solid var(--line); border-radius: 12px; padding: 14px; }
  .card .num { font-size: 22px; font-weight: 700; }
  .card .row { display: flex; justify-content: space-between; gap: 8px; color: var(--muted); font-size: 12px; margin-top: 4px; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--line); vertical-align: middle; }
  th { color: var(--muted); font-weight: 600; }
  input, select { background: #0b1220; color: var(--text); border: 1px solid var(--line); border-radius: 6px; padding: 5px 7px; font: inherit; }
  button { background: var(--accent); color: #06263a; border: 0; border-radius: 6px; padding: 5px 10px; font-weight: 700; cursor: pointer; }
  button.ghost { background: #22314a; color: var(--text); }
  .bar { position: relative; height: 12px; min-width: 110px; background: #1b2a41; border-radius: 6px; overflow: hidden; }
  .bar > i { display: block; height: 100%; background: var(--accent); width: 0; }
  .chart { display: flex; align-items: flex-end; gap: 2px; height: 120px; padding-top: 6px; }
  .chart .day { flex: 1; min-width: 4px; background: var(--accent); opacity: .75; border-radius: 2px 2px 0 0; }
  .muted { color: var(--muted); }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; }
  #live { max-height: 260px; overflow-y: auto; }
  #live .ev { padding: 3px 0; border-bottom: 1px dashed var(--line); }
  .pill { display: inline-block; padding: 1px 7px; border-radius: 999px; background: #1b2a41; font-size: 12px; }
  .ok { color: var(--good); } .err { color: var(--bad); }
  .row-actions { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
</style>
</head>
<body>
<header>
  <div>
    <h1>aliasfarm monitor</h1>
    <div class="muted" id="generated">memuat…</div>
  </div>
  <div class="flags">
    <label class="flag"><input type="checkbox" id="flag-router_enabled"> router_enabled</label>
    <label class="flag"><input type="checkbox" id="flag-purge_enabled"> purge_enabled</label>
    <label class="flag"><input type="checkbox" id="flag-maintenance"> maintenance</label>
  </div>
</header>

<div id="incident-banner" class="banner"></div>

<section>
  <h2>Kartu provider (1 jam)</h2>
  <div class="grid" id="providers"></div>
</section>

<section>
  <h2>Antrean rescue</h2>
  <table>
    <thead><tr><th>ID</th><th>Akun</th><th>Alasan</th><th>State</th><th>Checklist</th><th>Aksi</th></tr></thead>
    <tbody id="rescue"></tbody>
  </table>
</section>

<section>
  <h2>Kuota &amp; cooldown per akun</h2>
  <table>
    <thead><tr><th>ID</th><th>Alias</th><th>Provider</th><th>State</th><th>Kuota</th><th>Cooldown</th><th>Rahasia</th></tr></thead>
    <tbody id="accounts"></tbody>
  </table>
</section>

<section>
  <h2>Tambah akun TokenRouter (otomatis)</h2>
  <form id="signup-form" class="row-actions" style="margin-bottom:10px">
    <label class="muted" for="signup-count">Jumlah akun</label>
    <input id="signup-count" type="number" min="1" max="10" value="1" style="width:80px">
    <button type="submit" id="signup-submit">Daftar Otomatis</button>
    <span class="muted" id="signup-note">Agen lokal harus aktif (npm run signup:agent); set TR_PROXY bila IP kena limit pendaftaran. Proses 1 akun per waktu.</span>
  </form>
  <table>
    <thead><tr><th>ID</th><th>Alias</th><th>Status</th><th>Tahap</th><th>Akun</th><th>Error</th><th>Aksi</th></tr></thead>
    <tbody id="signup-jobs"></tbody>
  </table>
</section>

<section>
  <h2>Matriks failover (hari ini)</h2>
  <table>
    <thead><tr><th>Asal</th><th>Tujuan</th><th>Jumlah</th></tr></thead>
    <tbody id="failover"></tbody>
  </table>
</section>

<section>
  <h2>Token per hari (30 hari)</h2>
  <div class="chart" id="token-chart"></div>
  <div class="muted mono" id="token-note"></div>
</section>

<section>
  <h2>Editor model_map</h2>
  <form id="mm-form" class="row-actions" style="margin-bottom:10px">
    <input id="mm-alias" placeholder="provider/alias" required>
    <input id="mm-provider" placeholder="provider_slug" required>
    <input id="mm-upstream" placeholder="upstream_model" required>
    <select id="mm-tier"><option>cheap</option><option selected>standard</option><option>expensive</option></select>
    <input id="mm-ttl" type="number" min="0" value="0" style="width:80px" title="cache_ttl">
    <button type="submit">Tambah</button>
  </form>
  <table>
    <thead><tr><th>Alias</th><th>Provider</th><th>Upstream</th><th>Tier</th><th>TTL</th><th>Enabled</th><th>Aksi</th></tr></thead>
    <tbody id="model-map"></tbody>
  </table>
</section>

<section>
  <h2>Editor adapter</h2>
  <form id="ad-form" class="row-actions" style="margin-bottom:10px">
    <input id="ad-provider" placeholder="provider_slug" required>
    <input id="ad-base" placeholder="base_url" required>
    <select id="ad-auth"><option>none</option><option>bearer</option><option>header</option><option>query</option></select>
    <input id="ad-authname" placeholder="auth_name (header/query)">
    <button type="submit">Tambah</button>
  </form>
  <table>
    <thead><tr><th>Provider</th><th>Base URL</th><th>Auth</th><th>Enabled</th><th>Test terakhir</th><th>Aksi</th></tr></thead>
    <tbody id="adapters"></tbody>
  </table>
</section>

<section>
  <h2>Request live (SSE)</h2>
  <div id="live" class="mono"></div>
</section>

<script>
(function () {
  function csrf() {
    var m = document.cookie.match(/(?:^|; )af_csrf=([^;]+)/);
    return m ? decodeURIComponent(m[1]) : '';
  }
  function api(path, opts) {
    opts = opts || {};
    var method = opts.method || 'GET';
    var headers = opts.headers || {};
    if (method !== 'GET' && method !== 'HEAD') headers['x-csrf'] = csrf();
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    return fetch(path, { method: method, headers: headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined })
      .then(function (res) {
        return res.text().then(function (txt) {
          var data = null;
          try { data = JSON.parse(txt); } catch (e) {}
          if (!res.ok) throw new Error(res.status + ' ' + (data && data.code ? data.code : txt.slice(0, 120)));
          return data;
        });
      });
  }
  function el(tag, attrs, text) {
    var node = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) { node.setAttribute(k, attrs[k]); });
    if (text !== undefined) node.textContent = text;
    return node;
  }
  function fmtMs(v) { return v === null || v === undefined ? '—' : v + ' ms'; }
  function fmtPct(v) { return (Math.round(v * 10000) / 100) + '%'; }

  var state = { overview: null, accounts: [], rescue: [], models: [], adapters: [], signupJobs: [], cooldownTimer: null, reveal: {} };

  function renderFlags(flags) {
    ['router_enabled', 'purge_enabled', 'maintenance'].forEach(function (key) {
      var box = document.getElementById('flag-' + key);
      if (box && document.activeElement !== box) box.checked = !!flags[key];
    });
  }
  function setFlag(key, value) {
    var body = {}; body[key] = value;
    api('/api/dashboard/flags', { method: 'PATCH', body: body }).then(function (data) {
      renderFlags(data.flags); return refresh();
    }).catch(function (e) { alert('Gagal ubah flag: ' + e.message); refresh(); });
  }
  ['router_enabled', 'purge_enabled', 'maintenance'].forEach(function (key) {
    document.getElementById('flag-' + key).addEventListener('change', function (ev) { setFlag(key, ev.target.checked); });
  });

  function renderOverview(ov) {
    state.overview = ov;
    document.getElementById('generated').textContent = 'Diperbarui ' + ov.generated_at;
    renderFlags(ov.flags);
    var banner = document.getElementById('incident-banner');
    banner.textContent = '';
    (ov.incidents || []).forEach(function (inc) {
      banner.appendChild(el('div', null, '[' + inc.severity + '] ' + inc.title + ' — ' + inc.opened_at));
    });

    var wrap = document.getElementById('providers');
    wrap.textContent = '';
    (ov.providers || []).forEach(function (p) {
      var card = el('div', { class: 'card' });
      card.appendChild(el('div', { class: 'mono' }, p.provider_slug));
      card.appendChild(el('div', { class: 'num' }, p.p50_ms === null ? '—' : p.p50_ms + ' / ' + p.p95_ms + ' ms'));
      card.appendChild(el('div', { class: 'row' }, ''));
      card.querySelector('.row').appendChild(el('span', null, 'p50/p95 1h'));
      card.appendChild(el('div', { class: 'row' }, ''));
      card.querySelectorAll('.row')[1].appendChild(el('span', null, 'error rate'));
      card.querySelectorAll('.row')[1].appendChild(el('span', { class: p.error_rate > 0 ? 'err' : 'ok' }, fmtPct(p.error_rate) + ' (' + p.errors_1h + '/' + p.requests_1h + ')'));
      card.appendChild(el('div', { class: 'row' }, ''));
      card.querySelectorAll('.row')[2].appendChild(el('span', null, 'cooling / sisa kuota'));
      card.querySelectorAll('.row')[2].appendChild(el('span', null, p.cooling + ' / ' + p.quota_remaining + ' (total ' + p.quota_total + ')'));
      wrap.appendChild(card);
    });

    var fbody = document.getElementById('failover');
    fbody.textContent = '';
    if (!ov.failover.length) {
      var tr = el('tr'); var td = el('td', { colspan: '3', class: 'muted' }, 'Belum ada failover hari ini'); tr.appendChild(td); fbody.appendChild(tr);
    }
    ov.failover.forEach(function (f) {
      var tr = el('tr');
      tr.appendChild(el('td', { class: 'mono' }, f.from));
      tr.appendChild(el('td', { class: 'mono' }, f.to));
      tr.appendChild(el('td', null, String(f.count)));
      fbody.appendChild(tr);
    });

    var chart = document.getElementById('token-chart');
    chart.textContent = '';
    var max = 1;
    ov.tokens_daily.forEach(function (d) { if (d.tokens > max) max = d.tokens; });
    ov.tokens_daily.forEach(function (d) {
      var bar = el('div', { class: 'day', title: d.date + ': ' + d.tokens + ' token / ' + d.requests + ' req' });
      bar.style.height = Math.max(2, Math.round((d.tokens / max) * 114)) + 'px';
      chart.appendChild(bar);
    });
    var total = ov.tokens_daily.reduce(function (acc, d) { return acc + d.tokens; }, 0);
    document.getElementById('token-note').textContent = ov.tokens_daily[0].date + ' s/d ' + ov.tokens_daily[ov.tokens_daily.length - 1].date + ' — total ' + total + ' token';
  }

  function formatCountdown(until) {
    if (!until) return '—';
    var end = Date.parse(until.replace(' ', 'T') + 'Z');
    if (!isFinite(end)) return until;
    var diff = Math.max(0, Math.ceil((end - Date.now()) / 1000));
    if (diff === 0) return 'selesai';
    var h = Math.floor(diff / 3600), m = Math.floor((diff % 3600) / 60), s = diff % 60;
    return (h ? h + 'j ' : '') + (m ? m + 'm ' : '') + s + 'd';
  }
  function tickCountdowns() {
    state.accounts.forEach(function (a) {
      var node = document.getElementById('cd-' + a.id);
      if (node) node.textContent = formatCountdown(a.cooldown_until);
    });
  }
  function renderAccounts() {
    var body = document.getElementById('accounts');
    body.textContent = '';
    state.accounts.forEach(function (a) {
      var tr = el('tr');
      tr.appendChild(el('td', null, String(a.id)));
      tr.appendChild(el('td', { class: 'mono' }, a.alias));
      tr.appendChild(el('td', { class: 'mono' }, a.provider_slug));
      tr.appendChild(el('td', null, a.state + '/' + a.health));
      var tdQ = el('td');
      var pct = a.daily_quota > 0 ? Math.min(100, Math.round((a.used_today / a.daily_quota) * 100)) : 0;
      var bar = el('div', { class: 'bar'}); var fill = el('i'); fill.style.width = pct + '%'; bar.appendChild(fill);
      tdQ.appendChild(bar);
      tdQ.appendChild(el('span', { class: 'muted mono' }, a.used_today + ' / ' + a.daily_quota));
      tr.appendChild(tdQ);
      tr.appendChild(el('td', { id: 'cd-' + a.id, class: 'mono' }, formatCountdown(a.cooldown_until)));
      var tdS = el('td');
      var wrap = el('div', { class: 'row-actions' });
      var btn = el('button', { type: 'button', class: 'ghost' }, 'Reveal');
      var out = el('span', { class: 'mono', id: 'reveal-' + a.id }, '');
      btn.addEventListener('click', function () {
        api('/api/dashboard/accounts/' + a.id + '/reveal?field=password', { method: 'POST' }).then(function (data) {
          out.textContent = data.password || '(kosong)';
        }).catch(function (e) { out.textContent = 'gagal: ' + e.message; });
      });
      wrap.appendChild(btn); wrap.appendChild(out);
      tdS.appendChild(wrap);
      tr.appendChild(tdS);
      body.appendChild(tr);
    });
  }

  function renderRescue() {
    var body = document.getElementById('rescue');
    if (!body) return;
    body.textContent = '';
    if (!state.rescue.length) {
      var empty = el('tr');
      empty.appendChild(el('td', { colspan: '6', class: 'muted' }, 'Tidak ada antrean rescue'));
      body.appendChild(empty);
      return;
    }
    state.rescue.forEach(function (r) {
      var tr = el('tr');
      tr.appendChild(el('td', null, String(r.id)));
      tr.appendChild(el('td', { class: 'mono' }, (r.alias || ('#' + r.account_id)) + (r.provider_slug ? ' / ' + r.provider_slug : '')));
      tr.appendChild(el('td', null, r.reason));
      tr.appendChild(el('td', null, r.state));
      tr.appendChild(el('td', { class: 'mono' }, (r.checklist || []).join(' | ')));
      var tdA = el('td'); var wrap = el('div', { class: 'row-actions' });
      if (r.state === 'pending') {
        var ambil = el('button', { type: 'button', class: 'ghost' }, 'Ambil');
        ambil.addEventListener('click', function () {
          api('/api/dashboard/rescue/' + r.id, { method: 'PATCH', body: { state: 'working' } })
            .then(refresh).catch(function (e) { alert('Gagal ambil rescue: ' + e.message); });
        });
        wrap.appendChild(ambil);
      }
      if (r.state === 'pending' || r.state === 'working') {
        var selesai = el('button', { type: 'button' }, 'Selesai');
        selesai.addEventListener('click', function () {
          api('/api/dashboard/rescue/' + r.id, { method: 'PATCH', body: { state: 'done' } })
            .then(refresh).catch(function (e) { alert('Gagal selesai rescue: ' + e.message); });
        });
        wrap.appendChild(selesai);
      }
      tdA.appendChild(wrap); tr.appendChild(tdA);
      body.appendChild(tr);
    });
  }

  function renderSignupJobs() {
    var body = document.getElementById('signup-jobs');
    if (!body) return;
    body.textContent = '';
    if (!state.signupJobs.length) {
      var empty = el('tr');
      empty.appendChild(el('td', { colspan: '7', class: 'muted' }, 'Belum ada antrean pendaftaran'));
      body.appendChild(empty);
      return;
    }
    state.signupJobs.forEach(function (j) {
      var tr = el('tr');
      tr.appendChild(el('td', null, String(j.id)));
      tr.appendChild(el('td', { class: 'mono' }, j.alias));
      tr.appendChild(el('td', { class: j.status === 'failed' ? 'err' : (j.status === 'done' ? 'ok' : '') }, j.status + (j.attempts ? ' (' + j.attempts + 'x)' : '')));
      tr.appendChild(el('td', null, j.stage));
      tr.appendChild(el('td', { class: 'mono' }, j.account_id ? ('#' + j.account_id) : '—'));
      tr.appendChild(el('td', { class: 'err' }, j.error || ''));
      var tdA = el('td');
      var wrap = el('div', { class: 'row-actions' });
      if (j.status === 'failed') {
        var retry = el('button', { type: 'button', class: 'ghost' }, 'Coba Lagi');
        retry.addEventListener('click', function () {
          retry.disabled = true;
          api('/api/dashboard/signup-jobs/' + j.id + '/retry', { method: 'POST', body: {} })
            .then(refresh).catch(function (e) { alert('Gagal ulang signup: ' + e.message); retry.disabled = false; });
        });
        wrap.appendChild(retry);
      }
      tdA.appendChild(wrap);
      tr.appendChild(tdA);
      body.appendChild(tr);
    });
  }

  function refreshSignupJobs() {
    return api('/api/dashboard/signup-jobs?limit=20').then(function (data) {
      state.signupJobs = data.jobs || [];
      renderSignupJobs();
    });
  }

  function renderModels() {
    var body = document.getElementById('model-map');
    body.textContent = '';
    state.models.forEach(function (m) {
      var tr = el('tr');
      tr.appendChild(el('td', { class: 'mono' }, m.alias));
      tr.appendChild(el('td', { class: 'mono' }, m.provider_slug));
      tr.appendChild(el('td', { class: 'mono' }, m.upstream_model || '—'));
      tr.appendChild(el('td', null, m.tier));
      tr.appendChild(el('td', null, String(m.cache_ttl)));
      tr.appendChild(el('td', null, m.enabled ? 'ya' : 'tidak'));
      var tdA = el('td'); var wrap = el('div', { class: 'row-actions' });
      var toggle = el('button', { type: 'button', class: 'ghost' }, m.enabled ? 'Disable' : 'Enable');
      toggle.addEventListener('click', function () {
        var parts = m.alias.split('/');
        api('/api/dashboard/model_map/' + encodeURIComponent(m.provider_slug) + '/' + encodeURIComponent(parts[1] || ''), { method: 'PATCH', body: { enabled: !m.enabled } })
          .then(refresh).catch(function (e) { alert('Gagal ubah model: ' + e.message); });
      });
      wrap.appendChild(toggle); tdA.appendChild(wrap); tr.appendChild(tdA);
      body.appendChild(tr);
    });
  }

  function renderAdapters() {
    var body = document.getElementById('adapters');
    body.textContent = '';
    state.adapters.forEach(function (a) {
      var tr = el('tr');
      tr.appendChild(el('td', { class: 'mono' }, a.provider_slug));
      var tdBase = el('td'); var baseInput = el('input', { value: a.base_url || '', style: 'min-width:220px' }); tdBase.appendChild(baseInput); tr.appendChild(tdBase);
      tr.appendChild(el('td', null, a.auth_style));
      tr.appendChild(el('td', null, a.enabled ? 'ya' : 'tidak'));
      tr.appendChild(el('td', { class: 'mono' }, a.last_test_at ? (a.last_test_at + ' -> ' + (a.last_test_status === null ? '—' : a.last_test_status)) : '—'));
      var tdA = el('td'); var wrap = el('div', { class: 'row-actions' });
      var save = el('button', { type: 'button', class: 'ghost' }, 'Simpan');
      save.addEventListener('click', function () {
        api('/api/dashboard/adapters/' + encodeURIComponent(a.provider_slug), { method: 'PATCH', body: { base_url: baseInput.value } })
          .then(refresh).catch(function (e) { alert('Gagal simpan adapter: ' + e.message); });
      });
      var test = el('button', { type: 'button' }, 'Test');
      test.addEventListener('click', function () {
        test.disabled = true;
        api('/api/dashboard/adapters/' + encodeURIComponent(a.provider_slug) + '/test', { method: 'POST' })
          .then(function (data) { alert('Test ' + a.provider_slug + ': status=' + data.status + ' ms=' + data.ms); return refresh(); })
          .catch(function (e) { alert('Gagal test: ' + e.message); test.disabled = false; });
      });
      var toggle = el('button', { type: 'button', class: 'ghost' }, a.enabled ? 'Disable' : 'Enable');
      toggle.addEventListener('click', function () {
        api('/api/dashboard/adapters/' + encodeURIComponent(a.provider_slug), { method: 'PATCH', body: { enabled: !a.enabled } })
          .then(refresh).catch(function (e) { alert('Gagal ubah adapter: ' + e.message); });
      });
      wrap.appendChild(save); wrap.appendChild(test); wrap.appendChild(toggle); tdA.appendChild(wrap); tr.appendChild(tdA);
      body.appendChild(tr);
    });
  }

  function refresh() {
    return Promise.all([
      api('/api/dashboard/overview'),
      api('/api/dashboard/accounts'),
      api('/api/dashboard/model_map'),
      api('/api/dashboard/adapters'),
      api('/api/dashboard/rescue'),
      api('/api/dashboard/signup-jobs?limit=20')
    ]).then(function (res) {
      renderOverview(res[0]);
      state.accounts = res[1].accounts || [];
      state.models = res[2].models || [];
      state.adapters = res[3].adapters || [];
      state.rescue = res[4].items || [];
      state.signupJobs = res[5].jobs || [];
      renderAccounts(); renderRescue(); renderSignupJobs(); renderModels(); renderAdapters(); tickCountdowns();
    }).catch(function (e) {
      if (String(e.message).indexOf('401') === 0) window.location.href = '/login';
    });
  }

  document.getElementById('signup-form').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var countInput = document.getElementById('signup-count');
    var count = Math.floor(Number(countInput.value || 1));
    if (!isFinite(count) || count < 1 || count > 10) { alert('Jumlah akun harus 1-10'); return; }
    var btn = document.getElementById('signup-submit');
    btn.disabled = true;
    api('/api/dashboard/signup-jobs', { method: 'POST', body: { count: count } }).then(function (data) {
      countInput.value = 1;
      btn.disabled = false;
      document.getElementById('signup-note').textContent = (data.count || 0) + ' job masuk antrean; menunggu agen lokal.';
      return refresh();
    }).catch(function (e) { btn.disabled = false; alert('Gagal tambah antrean signup: ' + e.message); });
  });

  document.getElementById('mm-form').addEventListener('submit', function (ev) {
    ev.preventDefault();
    api('/api/dashboard/model_map', { method: 'POST', body: {
      alias: document.getElementById('mm-alias').value.trim(),
      provider_slug: document.getElementById('mm-provider').value.trim(),
      upstream_model: document.getElementById('mm-upstream').value.trim(),
      tier: document.getElementById('mm-tier').value,
      cache_ttl: Number(document.getElementById('mm-ttl').value || 0)
    } }).then(function () { ev.target.reset(); return refresh(); })
      .catch(function (e) { alert('Gagal tambah model: ' + e.message); });
  });
  document.getElementById('ad-form').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var style = document.getElementById('ad-auth').value;
    var body = {
      provider_slug: document.getElementById('ad-provider').value.trim(),
      base_url: document.getElementById('ad-base').value.trim(),
      auth_style: style
    };
    var name = document.getElementById('ad-authname').value.trim();
    if (name) body.auth_name = name;
    api('/api/dashboard/adapters', { method: 'POST', body: body }).then(function () { ev.target.reset(); return refresh(); })
      .catch(function (e) { alert('Gagal tambah adapter: ' + e.message); });
  });

  var live = document.getElementById('live');
  function appendLive(ev) {
    var row = el('div', { class: 'ev' });
    var status = ev.status === null || ev.status === undefined ? 'ERR' : String(ev.status);
    row.textContent = ev.ts + ' #' + ev.rid + ' ' + ev.model_alias + ' -> ' + ev.provider_slug + ' (attempt ' + ev.attempt + ', ' + status + ', ' + ev.latency_ms + 'ms)';
    if (ev.status === null || ev.status >= 400) row.appendChild(document.createTextNode(' [error]'));
    live.insertBefore(row, live.firstChild);
    while (live.children.length > 100) live.removeChild(live.lastChild);
  }
  var source = new EventSource('/api/stream');
  source.addEventListener('request', function (e) {
    try { appendLive(JSON.parse(e.data)); } catch (err) {}
  });
  source.addEventListener('replaced', function () { source.close(); });
  source.onerror = function () { /* EventSource menyambung ulang otomatis */ };

  refresh();
  state.cooldownTimer = setInterval(tickCountdowns, 1000);
  setInterval(function () { refreshSignupJobs().catch(function () {}); }, 5000);
})();
</script>
</body>
</html>`;
}
