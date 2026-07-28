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
    loading:      $('admLoading'),
    denied:       $('admDenied'),
    error:        $('admError'),
    errorMsg:     $('admErrorMsg'),
    content:      $('admContent'),
    updated:      $('admUpdated'),
    totalUsers:   $('admTotalUsers'),
    freeUsers:    $('admFreeUsers'),
    subscribed:   $('admSubscribed'),
    trialing:     $('admTrialing'),
    mrr:          $('admMrr'),
    arr:          $('admArr'),
    tierBody:     $('admTierBody'),
    estimateNote: $('admEstimateNote'),
  };

  let pollTimer = null;

  function show(node) {
    [el.loading, el.denied, el.error, el.content].forEach((n) => n.classList.add('adm-hidden'));
    node.classList.remove('adm-hidden');
  }

  const fmtInt = (n) => Number(n || 0).toLocaleString('en-US');
  function fmtMoney(n) {
    const v = Number(n || 0);
    // Whole dollars unless there are cents (annual /12 can be fractional).
    return v % 1 === 0
      ? '$' + v.toLocaleString('en-US')
      : '$' + v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function render(d) {
    el.totalUsers.textContent = fmtInt(d.totalUsers);
    el.freeUsers.textContent  = fmtInt(d.freeUsers) + ' on free plan';

    el.subscribed.textContent = fmtInt(d.subscribedUsers);
    el.trialing.textContent   = fmtInt(d.trialingUsers) + ' on trial';

    el.mrr.textContent = '~' + fmtMoney(d.mrr) + '/mo';
    el.arr.textContent = '~' + fmtMoney(d.arr) + '/yr projected';

    el.tierBody.innerHTML = (d.byTier || []).map((t) =>
      `<tr><td>${t.plan}</td><td>${fmtInt(t.subscribers)}</td><td>$${t.monthlyPrice}</td></tr>`
    ).join('');

    if (d.revenueIsEstimate) {
      el.estimateNote.textContent =
        'Revenue is an estimate (subscribers × tier price) — there is no payment system wired up yet, so this reflects subscription records, not collected funds.';
    }

    const t = d.generatedAt ? new Date(d.generatedAt) : new Date();
    el.updated.textContent = 'Updated ' + t.toLocaleTimeString('en-US');
    show(el.content);
  }

  async function load() {
    try {
      const r = await fetch('/api/admin/stats', { credentials: 'include' });
      if (r.status === 401) { window.location.href = '/'; return; }
      if (r.status === 403) { stopPolling(); show(el.denied); return; }
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const d = await r.json();
      if (!d || !d.ok) throw new Error((d && d.error) || 'bad_response');
      render(d);
    } catch (err) {
      // Keep showing the last-good content on a transient poll failure;
      // only surface the error screen if we never rendered anything.
      if (el.content.classList.contains('adm-hidden')) {
        el.errorMsg.textContent = 'Failed to load stats: ' + (err.message || err);
        show(el.error);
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
