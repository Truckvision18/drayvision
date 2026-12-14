/**
 * GET /advertiser — the advertiser-facing dashboard page (Phase 12). Static: it calls
 * GET /advertiser/dashboard and shows exactly what that returns — the advertiser's own totals per
 * listing and day, with what each number means. No external scripts, fonts or trackers.
 *
 * Dev: the page asks for the advertiser id and sends it as x-advertiser-id (dev auth). Pilot /
 * prod: advertiser sign-in isn't built, so the API answers 501 and the page says so.
 */
export const ADVERTISER_DASHBOARD_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>DrayVision Advertiser Dashboard</title>
<style>
  :root { --bg: #f6f7f9; --card: #fff; --ink: #1d2733; --muted: #5d6b7a; --line: #dde3ea; --accent: #8e7cc3; }
  @media (prefers-color-scheme: dark) { :root { --bg: #11161c; --card: #1a2129; --ink: #e8edf2; --muted: #9aa8b6; --line: #2c3743; } }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--ink); font: 15px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; }
  main { max-width: 1100px; margin: 0 auto; padding: 16px; }
  h1 { font-size: 20px; margin: 8px 0 4px; }
  .muted { color: var(--muted); }
  form, .card { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 12px; margin: 12px 0; }
  form { display: flex; flex-wrap: wrap; gap: 8px; align-items: end; }
  label { display: flex; flex-direction: column; font-size: 13px; color: var(--muted); gap: 4px; }
  input, button { font: inherit; padding: 6px 8px; border-radius: 6px; border: 1px solid var(--line); background: var(--card); color: var(--ink); }
  button { background: var(--accent); color: #fff; border: 0; cursor: pointer; }
  .totals { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 8px; }
  .stat { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 10px; }
  .stat b { display: block; font-size: 22px; font-variant-numeric: tabular-nums; }
  .table-wrap { overflow-x: auto; }
  table { border-collapse: collapse; width: 100%; font-variant-numeric: tabular-nums; }
  th, td { text-align: right; padding: 6px 8px; border-bottom: 1px solid var(--line); white-space: nowrap; }
  th:first-child, td:first-child { text-align: left; }
  .error { color: #b3261e; }
  ul { padding-left: 18px; }
</style>
</head>
<body>
<main>
  <h1>Advertiser dashboard</h1>
  <p class="muted">Your listings’ totals as DrayVision measured them. No driver, phone, route or location data — totals only.</p>
  <form id="f">
    <label>Advertiser id (dev sign-in)<input id="adv" autocomplete="off" required></label>
    <label>From<input id="from" type="date"></label>
    <label>To<input id="to" type="date"></label>
    <button type="submit">Show</button>
  </form>
  <p id="status" class="muted" role="status"></p>
  <section id="out"></section>
</main>
<script>
(function () {
  var f = document.getElementById('f'), out = document.getElementById('out'), status = document.getElementById('status');
  function el(tag, text, cls) { var e = document.createElement(tag); if (text !== undefined) e.textContent = String(text); if (cls) e.className = cls; return e; }
  function stat(label, n) { var d = el('div', undefined, 'stat'); d.appendChild(el('b', n)); d.appendChild(el('span', label, 'muted')); return d; }
  function render(d) {
    out.textContent = '';
    var h = el('p', d.advertiser.name + ' · ' + d.from + ' to ' + d.to + ' (UTC) · measured since ' + d.measured_since.slice(0, 10), 'muted');
    out.appendChild(h);
    var t = el('div', undefined, 'totals');
    t.appendChild(stat('Impressions', d.totals.impressions)); t.appendChild(stat('Detail views', d.totals.detail_views));
    t.appendChild(stat('Calls', d.totals.calls)); t.appendChild(stat('Directions', d.totals.directions));
    out.appendChild(t);
    d.listings.forEach(function (l) {
      var c = el('div', undefined, 'card');
      c.appendChild(el('strong', l.business_name)); c.appendChild(el('span', ' · ' + l.category + ' · ' + l.state, 'muted'));
      var w = el('div', undefined, 'table-wrap'), tb = el('table'), hr = el('tr');
      ['Day', 'Impressions', 'Detail views', 'Calls', 'Directions'].forEach(function (x) { hr.appendChild(el('th', x)); });
      tb.appendChild(hr);
      l.by_day.forEach(function (r) {
        if (!r.impressions && !r.detail_views && !r.calls && !r.directions) return;
        var tr = el('tr'); [r.day, r.impressions, r.detail_views, r.calls, r.directions].forEach(function (x) { tr.appendChild(el('td', x)); }); tb.appendChild(tr);
      });
      var tr = el('tr'); ['Total', l.totals.impressions, l.totals.detail_views, l.totals.calls, l.totals.directions].forEach(function (x) { tr.appendChild(el('th', x)); }); tb.appendChild(tr);
      w.appendChild(tb); c.appendChild(w); out.appendChild(c);
    });
    var n = el('div', undefined, 'card'), ul = el('ul');
    n.appendChild(el('strong', 'What these numbers mean'));
    d.notes.forEach(function (x) { ul.appendChild(el('li', x)); });
    n.appendChild(ul); out.appendChild(n);
  }
  f.addEventListener('submit', function (e) {
    e.preventDefault();
    var q = [], from = document.getElementById('from').value, to = document.getElementById('to').value;
    if (from) q.push('from=' + encodeURIComponent(from)); if (to) q.push('to=' + encodeURIComponent(to));
    status.textContent = 'Loading…'; status.className = 'muted';
    fetch('/advertiser/dashboard' + (q.length ? '?' + q.join('&') : ''), { headers: { 'x-advertiser-id': document.getElementById('adv').value.trim() } })
      .then(function (r) { return r.json().then(function (b) { return { ok: r.ok, body: b }; }); })
      .then(function (r) { if (!r.ok) throw new Error(r.body.message || 'Request failed'); status.textContent = ''; render(r.body); })
      .catch(function (err) { out.textContent = ''; status.textContent = err.message; status.className = 'error'; });
  });
})();
</script>
</body>
</html>
`;
