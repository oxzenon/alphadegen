/* AlphaDegen admin dashboard client.
 *
 * Auth model matches the rest of app/: cookie session sent with
 * credentials:'include'. The real access gate is server-side
 * (GET /api/admin/stats returns 403 for non-admins); this file just gates the
 * UI for a nicer experience. Polls every 10s so the numbers stay "live".
 */
(function () {
  'use strict';

  const POLL_MS = 10000;
  const $ = (id) => document.getElementById(id);

  const el = {
    denied:      $('admDenied'),
    error:       $('admError'),
    errorMsg:    $('admErrorMsg'),
    content:     $('admContent'),
    updated:     $('admUpdated'),
    totalUsers:  $('admTotalUsers'),
    newUsers:    $('admNewUsers'),
    subscribed:  $('admSubscribed'),
    conversion:  $('admConversion'),
    trialing:    $('admTrialing'),
    mrr:         $('admMrr'),
    arr:         $('admArr'),
    tierBody:    $('admTierBody'),
    growthTotal: $('admGrowthTotal'),
    growthDelta: $('admGrowthDelta'),
    chart:       $('admChart'),
    chartTip:    $('admChartTip'),
  };

  let pollTimer = null;
  let rendered = false;

  const fmtInt = (n) => Number(n || 0).toLocaleString('en-US');
  function fmtMoney(n) {
    const v = Number(n || 0);
    // Whole dollars unless there are cents (annual /12 can be fractional).
    return v % 1 === 0
      ? '$' + v.toLocaleString('en-US')
      : '$' + v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function clearSkeletons() {
    [el.totalUsers, el.subscribed, el.mrr, el.growthTotal].forEach((n) => n && n.classList.remove('sk'));
  }

  // ── Growth chart (inline SVG, no library) ─────────────────────────────────
  const CHART_W = 720, CHART_H = 180, PAD_L = 6, PAD_R = 6, PAD_T = 12, PAD_B = 22;
  let chartPts = [];     // [{x,y,d}] in SVG coords, for hover mapping
  let chartSeries = [];  // raw series, parallel to chartPts

  function drawGrowthChart(series) {
    if (!el.chart) return;
    if (!Array.isArray(series) || series.length < 2) {
      el.chart.innerHTML = '<p class="hint" style="padding:24px 0;text-align:center">Not enough data yet — growth appears once there are a few days of signups.</p>';
      return;
    }
    const vals = series.map((p) => Number(p.total) || 0);
    const max = Math.max(...vals), min = Math.min(...vals);
    const span = max - min || 1;
    const innerW = CHART_W - PAD_L - PAD_R;
    const innerH = CHART_H - PAD_T - PAD_B;

    chartSeries = series;
    chartPts = series.map((p, i) => {
      const x = PAD_L + (i / (series.length - 1)) * innerW;
      const y = PAD_T + innerH - ((Number(p.total) || 0) - min) / span * innerH;
      return { x, y, d: p };
    });

    const linePath = chartPts.map((pt, i) => (i ? 'L' : 'M') + pt.x.toFixed(1) + ' ' + pt.y.toFixed(1)).join(' ');
    const areaPath = linePath + ` L${(PAD_L + innerW).toFixed(1)} ${(PAD_T + innerH).toFixed(1)} L${PAD_L.toFixed(1)} ${(PAD_T + innerH).toFixed(1)} Z`;
    const last = chartPts[chartPts.length - 1];

    // gridlines (3 horizontal) + first/last date labels
    const rows = [0, 0.5, 1].map((f) => {
      const y = (PAD_T + f * innerH).toFixed(1);
      return `<line class="grid" x1="${PAD_L}" y1="${y}" x2="${PAD_L + innerW}" y2="${y}"/>`;
    }).join('');
    const fmtDay = (iso) => { const d = new Date(iso + 'T00:00:00'); return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }); };
    const firstLab = `<text class="xlab" x="${PAD_L}" y="${CHART_H - 6}" text-anchor="start">${fmtDay(series[0].day)}</text>`;
    const lastLab  = `<text class="xlab" x="${PAD_L + innerW}" y="${CHART_H - 6}" text-anchor="end">${fmtDay(series[series.length - 1].day)}</text>`;

    el.chart.innerHTML =
      `<svg viewBox="0 0 ${CHART_W} ${CHART_H}" preserveAspectRatio="none" role="img" aria-label="User growth over the last 30 days">
        <defs>
          <linearGradient id="admGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%"  stop-color="rgba(57,255,136,0.28)"/>
            <stop offset="100%" stop-color="rgba(57,255,136,0)"/>
          </linearGradient>
        </defs>
        ${rows}
        <path class="area" d="${areaPath}"/>
        <path class="line" d="${linePath}"/>
        <line class="hover-line" id="admHoverLine" x1="0" y1="${PAD_T}" x2="0" y2="${PAD_T + innerH}"/>
        <circle class="hover-dot" id="admHoverDot" r="4"/>
        <circle class="end-dot" cx="${last.x.toFixed(1)}" cy="${last.y.toFixed(1)}" r="4"/>
        ${firstLab}${lastLab}
      </svg>`;
  }

  // Hover interaction — bound once; reads chartPts/chartSeries live.
  function bindChartHover() {
    if (!el.chart || el.chart._hoverBound) return;
    el.chart._hoverBound = true;
    const move = (clientX) => {
      if (!chartPts.length) return;
      const rect = el.chart.getBoundingClientRect();
      const svgX = ((clientX - rect.left) / rect.width) * CHART_W;
      // nearest point by x
      let idx = 0, best = Infinity;
      for (let i = 0; i < chartPts.length; i++) { const dd = Math.abs(chartPts[i].x - svgX); if (dd < best) { best = dd; idx = i; } }
      const pt = chartPts[idx], row = chartSeries[idx];
      const dot = document.getElementById('admHoverDot');
      const vline = document.getElementById('admHoverLine');
      if (dot) { dot.setAttribute('cx', pt.x.toFixed(1)); dot.setAttribute('cy', pt.y.toFixed(1)); dot.style.opacity = 1; }
      if (vline) { vline.setAttribute('x1', pt.x.toFixed(1)); vline.setAttribute('x2', pt.x.toFixed(1)); vline.style.opacity = 1; }
      // tooltip in DOM px
      const px = (pt.x / CHART_W) * rect.width;
      const py = (pt.y / CHART_H) * rect.height;
      const d = new Date(row.day + 'T00:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
      el.chartTip.innerHTML = `<span class="tv">${fmtInt(row.total)}</span> users<br><span class="td">${d} · +${fmtInt(row.newUsers)} new</span>`;
      el.chartTip.style.left = px + 'px';
      el.chartTip.style.top = py + 'px';
      el.chartTip.style.opacity = 1;
    };
    el.chart.addEventListener('mousemove', (e) => move(e.clientX));
    el.chart.addEventListener('mouseleave', () => {
      el.chartTip.style.opacity = 0;
      const dot = document.getElementById('admHoverDot');
      const vline = document.getElementById('admHoverLine');
      if (dot) dot.style.opacity = 0;
      if (vline) vline.style.opacity = 0;
    });
  }

  function render(d) {
    el.totalUsers.textContent = fmtInt(d.totalUsers);
    const newN = Number(d.newUsersThisWeek || 0);
    el.newUsers.textContent = (newN > 0 ? '+' : '') + fmtInt(newN);
    el.newUsers.classList.toggle('up', newN > 0);

    el.subscribed.textContent = fmtInt(d.subscribedUsers);
    const pct = d.totalUsers ? (d.subscribedUsers / d.totalUsers) * 100 : 0;
    el.conversion.textContent = (Math.round(pct * 10) / 10) + '%';
    el.trialing.textContent   = fmtInt(d.trialingUsers);

    el.mrr.textContent = '~' + fmtMoney(d.mrr);
    el.arr.textContent = '~' + fmtMoney(d.arr);

    el.tierBody.innerHTML = (d.byTier || []).map((t) => {
      const est = (t.subscribers || 0) * (t.monthlyPrice || 0);
      const subs = t.subscribers ? fmtInt(t.subscribers) : '<span class="muted">0</span>';
      return `<tr data-plan="${t.plan}">
        <td class="tier"><span class="dot"></span>${t.plan}</td>
        <td>${subs}</td>
        <td>$${t.monthlyPrice}</td>
        <td>${est ? '~$' + fmtInt(est) : '<span class="muted">—</span>'}</td>
      </tr>`;
    }).join('');

    const t = d.generatedAt ? new Date(d.generatedAt) : new Date();
    el.updated.innerHTML = '·&nbsp;' + t.toLocaleTimeString('en-US');

    // Growth chart + its header figures
    const series = d.userGrowth || [];
    if (el.growthTotal) el.growthTotal.textContent = fmtInt(d.totalUsers);
    if (el.growthDelta) {
      const gained = series.length ? (series[series.length - 1].total - series[0].total + (series[0].newUsers || 0)) : 0;
      el.growthDelta.textContent = (gained >= 0 ? '▲ +' : '▼ ') + fmtInt(gained) + ' in 30d';
    }
    drawGrowthChart(series);
    bindChartHover();

    clearSkeletons();
    rendered = true;
  }

  async function load() {
    try {
      const r = await fetch('/api/admin/stats', { credentials: 'include' });
      if (r.status === 401) { window.location.href = '/'; return; }
      if (r.status === 403) {
        stopPolling();
        el.content.classList.add('adm-hidden');
        el.denied.classList.remove('adm-hidden');
        return;
      }
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const d = await r.json();
      if (!d || !d.ok) throw new Error((d && d.error) || 'bad_response');
      render(d);
    } catch (err) {
      // Keep showing the last-good content on a transient poll failure;
      // only surface the error screen if we never rendered anything.
      if (!rendered) {
        el.content.classList.add('adm-hidden');
        el.errorMsg.textContent = ' Failed to load stats: ' + (err.message || err);
        el.error.classList.remove('adm-hidden');
      }
    }
  }

  function stopPolling() {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  }

  function startPolling() {
    stopPolling();
    pollTimer = setInterval(load, POLL_MS);
  }

  async function init() {
    // Auth gate (same pattern as app/script.js): bounce to landing if the
    // cookie session is invalid. Non-admin-but-authed users fall through and
    // get the 403 "admins only" screen from load().
    try {
      const r = await fetch('/api/auth/verify', { credentials: 'include' });
      const j = r.ok ? await r.json() : null;
      if (!j || !j.authenticated) { window.location.href = '/'; return; }
    } catch (_) { window.location.href = '/'; return; }

    await load();
    startPolling();
    // Pause polling while the tab is hidden; resume + refresh on return.
    // Never resume once access was denied (denied screen visible).
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) { stopPolling(); return; }
      if (el.denied.classList.contains('adm-hidden')) { load(); startPolling(); }
    });
  }

  init();
})();
