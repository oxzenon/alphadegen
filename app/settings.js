(function () {
  let _settingsData = null;

  function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;'); }
  let _creditsData  = null;
  let _subData      = null;

  // ── Auth gate ───────────────────────────────────────────────────────────────
  (async function authGate() {
    async function checkCookie() {
      try {
        const r = await fetch('/api/auth/verify', { credentials: 'include' });
        if (!r.ok) return null;
        const j = await r.json();
        return (j && j.authenticated) ? { email: j.email } : null;
      } catch { return null; }
    }
    const user = await checkCookie();
    if (!user) { window.location.href = '/'; return; }
    await loadAll();
    wireLogout();
  })();

  // ── Sign-out (desktop nav link + mobile top-bar button) ────────────────────
  function wireLogout() {
    document.querySelectorAll('[data-logout]').forEach(btn => {
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
          await fetch('/api/auth/signout', { method: 'POST', credentials: 'include' });
        } catch (_) { /* ignore — we'll redirect either way */ }
        try { localStorage.removeItem('google:user'); } catch (_) {}
        if (window.AlphaAuth && typeof window.AlphaAuth.logout === 'function') {
          try { await window.AlphaAuth.logout(); } catch (_) {}
        }
        window.location.href = '/';
      });
    });
  }

  // ── Data loading ────────────────────────────────────────────────────────────
  async function loadAll() {
    try {
      const [s, c, sub] = await Promise.all([
        fetch('/api/settings',     { credentials: 'same-origin' }).then(r => r.json()),
        fetch('/api/credits',      { credentials: 'same-origin' }).then(r => r.json()),
        fetch('/api/subscription', { credentials: 'same-origin' }).then(r => r.json()),
      ]);
      _settingsData = s;
      _creditsData  = c;
      _subData      = sub;
    } catch {
      toast('Failed to load settings', 'error');
      return;
    }
    renderProfile();
    renderBilling();
    renderCredits();
    renderJobber();
    renderPreferences();
    initNav();
  }

  // ── Section nav ─────────────────────────────────────────────────────────────
  function initNav() {
    document.querySelectorAll('.settings-nav-link, .settings-tab').forEach(el => {
      el.addEventListener('click', e => {
        e.preventDefault();
        switchSection(el.dataset.section);
      });
    });
    const hash = location.hash.replace('#', '');
    if (hash) switchSection(hash);
  }

  function switchSection(name) {
    document.querySelectorAll('.settings-section').forEach(s =>
      s.classList.toggle('active', s.id === 'section-' + name));
    document.querySelectorAll('.settings-nav-link').forEach(l =>
      l.classList.toggle('active', l.dataset.section === name));
    document.querySelectorAll('.settings-tab').forEach(t =>
      t.classList.toggle('active', t.dataset.section === name));
    history.replaceState(null, '', '#' + name);
  }

  // ── Toast ───────────────────────────────────────────────────────────────────
  let _toastTimer = null;
  function toast(msg, type) {
    const el = document.getElementById('sToast');
    if (!el) return;
    el.textContent = msg;
    el.className = 's-toast s-toast-' + (type || 'info') + ' show';
    clearTimeout(_toastTimer);
    _toastTimer = setTimeout(() => el.classList.remove('show'), 3000);
  }
  window._sToast = toast;

  // ── Section renderers ───────────────────────────────────────────────────────
  function renderProfile() {
    const s   = _settingsData || {};
    const sub = _subData || {};

    const initials = (s.username || s.email || '?').slice(0, 2).toUpperCase();
    const isEarly  = !!sub.isEarlyAdopter;
    const earlyNum = sub.earlyAdopterNumber;

    document.getElementById('profileBody').innerHTML = `
      <div class="s-card">
        <div class="s-row" style="margin-bottom:20px">
          <div class="s-avatar">${esc(initials)}</div>
          <div>
            <div style="font-weight:600;font-size:16px">${esc(s.email || '')}</div>
            ${isEarly ? `<span class="s-badge-early">Early Adopter #${earlyNum}</span>` : ''}
          </div>
        </div>
        <div class="s-field">
          <label class="s-label" for="pUsername">Username</label>
          <input class="s-input" id="pUsername" type="text" value="${esc(s.username || '')}" placeholder="Pick a username" />
        </div>
        <div class="s-field">
          <label class="s-label" for="pEmail">Email</label>
          <input class="s-input" id="pEmail" type="email" value="${esc(s.email || '')}" ${s.googleUserId ? 'disabled title="Managed by Google sign-in"' : ''} />
        </div>
        <button class="s-btn s-btn-primary" id="pSaveBtn">Save Profile</button>
      </div>

      <div class="s-card">
        <h3 style="font-size:15px;font-weight:600;margin-bottom:16px">Change Password</h3>
        ${s.googleUserId ? `<p style="color:var(--text-muted);font-size:14px">Password is managed by Google sign-in.</p>` : `
        <div class="s-field">
          <label class="s-label" for="pCurPw">Current Password</label>
          <input class="s-input" id="pCurPw" type="password" placeholder="••••••••" />
        </div>
        <div class="s-field">
          <label class="s-label" for="pNewPw">New Password</label>
          <input class="s-input" id="pNewPw" type="password" placeholder="Min 8 characters" />
        </div>
        <div class="s-field">
          <label class="s-label" for="pConfPw">Confirm New Password</label>
          <input class="s-input" id="pConfPw" type="password" placeholder="Repeat new password" />
        </div>
        <button class="s-btn s-btn-secondary" id="pPwBtn">Update Password</button>
        `}
      </div>
    `;

    document.getElementById('pSaveBtn').addEventListener('click', async () => {
      const btn = document.getElementById('pSaveBtn');
      btn.disabled = true;
      try {
        const r = await fetch('/api/settings/profile', {
          method: 'POST', credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            username: document.getElementById('pUsername').value.trim(),
            email:    document.getElementById('pEmail').value.trim(),
          }),
        });
        const d = await r.json();
        if (!r.ok) throw new Error(d.error || 'Failed to save');
        _settingsData = { ..._settingsData, ...d };
        toast('Profile saved', 'success');
      } catch (e) { toast(e.message, 'error'); }
      btn.disabled = false;
    });

    if (!s.googleUserId) {
      document.getElementById('pPwBtn').addEventListener('click', async () => {
        const btn  = document.getElementById('pPwBtn');
        const cur  = document.getElementById('pCurPw').value;
        const nw   = document.getElementById('pNewPw').value;
        const conf = document.getElementById('pConfPw').value;
        if (!cur || !nw)   return toast('Fill in all password fields', 'error');
        if (nw.length < 8) return toast('New password must be at least 8 characters', 'error');
        if (nw !== conf)   return toast('Passwords do not match', 'error');
        btn.disabled = true;
        try {
          const r = await fetch('/api/settings/password', {
            method: 'POST', credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ currentPassword: cur, newPassword: nw }),
          });
          const d = await r.json();
          if (!r.ok) throw new Error(d.error || d.message || 'Failed');
          document.getElementById('pCurPw').value  = '';
          document.getElementById('pNewPw').value  = '';
          document.getElementById('pConfPw').value = '';
          toast('Password updated', 'success');
        } catch (e) { toast(e.message, 'error'); }
        btn.disabled = false;
      });
    }
  }
  function renderBilling() {
    const sub = _subData || {};
    const tier   = sub.tier   || 'free';
    const status = sub.status || 'active';
    const isAnnual = !!sub.annualPlan;
    let annual = isAnnual;

    const plans = [
      { id: 'free',    label: 'Free',    price: 0,  annualPrice: 0,   features: ['10 AI chats/day', 'Basic token feed', 'Pump.fun + DexScreener'] },
      { id: 'starter', label: 'Starter', price: 9,  annualPrice: 75,  features: ['20 AI chats/day', 'All data sources', 'Job Scanner'] },
      { id: 'pro',     label: 'Pro',     price: 19, annualPrice: 158, features: ['30 AI chats/day', 'Everything in Starter', 'Priority support'] },
      { id: 'alpha',   label: 'Alpha',   price: 29, annualPrice: 241, features: ['50 AI chats/day', 'Early-adopter lock', 'All future features'] },
      { id: 'whale',   label: 'Whale',   price: 49, annualPrice: 406, features: ['Unlimited AI chats', 'Everything in Alpha', 'Priority queue'] },
    ];

    function trialBadge() {
      if (status !== 'trial' || !sub.trialEndsAt) return '';
      const days = Math.max(0, Math.ceil((new Date(sub.trialEndsAt) - Date.now()) / 86400000));
      return `<div class="s-trial-badge"><i class="fa-solid fa-clock"></i> Pro trial — ${days} day${days !== 1 ? 's' : ''} left</div>`;
    }

    function renderCards() {
      return plans.map(p => {
        const isCurrent = p.id === tier;
        const priceLabel = p.price === 0 ? 'Free' : annual ? `$${p.annualPrice}/yr` : `$${p.price}/mo`;
        return `
          <div class="s-plan-card ${isCurrent ? 'current' : ''} ${p.id === 'pro' ? 'featured' : ''}">
            ${p.id === 'pro' ? '<div class="s-plan-popular">Most Popular</div>' : ''}
            <div class="s-plan-name">${p.label}</div>
            <div class="s-plan-price">${priceLabel}</div>
            <ul class="s-plan-features">
              ${p.features.map(f => `<li><i class="fa-solid fa-check"></i> ${esc(f)}</li>`).join('')}
            </ul>
            ${isCurrent
              ? `<button class="s-btn s-btn-secondary" disabled>Current Plan</button>`
              : p.id === 'free'
              ? `<button class="s-btn s-btn-secondary" disabled>Downgrade</button>`
              : `<button class="s-btn s-btn-primary s-upgrade-btn" data-tier="${p.id}">Upgrade</button>`
            }
          </div>
        `;
      }).join('');
    }

    document.getElementById('billingBody').innerHTML = `
      ${trialBadge()}
      <div class="s-card">
        <div class="s-row" style="justify-content:space-between;margin-bottom:20px;flex-wrap:wrap;gap:12px">
          <div>
            <div class="s-label">Current Plan</div>
            <div style="font-size:20px;font-weight:700;text-transform:capitalize">${esc(tier)}</div>
            ${sub.isEarlyAdopter ? '<div style="font-size:12px;color:var(--purple);margin-top:2px">Price locked — early adopter</div>' : ''}
          </div>
          <div class="s-annual-toggle">
            <span class="s-toggle-label">Monthly</span>
            <label class="s-switch">
              <input type="checkbox" id="annualToggle" ${isAnnual ? 'checked' : ''} />
              <span class="s-switch-track"></span>
            </label>
            <span class="s-toggle-label">Annual <span class="s-save-pill">2 months free</span></span>
          </div>
        </div>
        <div class="s-plans-grid" id="plansGrid">${renderCards()}</div>
      </div>
      <p style="color:var(--text-muted);font-size:12px;margin-top:8px">
        <i class="fa-solid fa-lock" style="margin-right:4px"></i>Payment integration coming soon.
      </p>
    `;

    document.getElementById('annualToggle').addEventListener('change', e => {
      annual = e.target.checked;
      document.getElementById('plansGrid').innerHTML = renderCards();
      bindUpgrade();
    });

    bindUpgrade();

    function bindUpgrade() {
      document.querySelectorAll('.s-upgrade-btn').forEach(btn => {
        btn.addEventListener('click', async () => {
          const t = btn.dataset.tier;
          btn.disabled = true;
          try {
            const r = await fetch('/api/subscription/upgrade', {
              method: 'POST', credentials: 'same-origin',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ tier: t, annual }),
            });
            const d = await r.json();
            toast(d.message || 'Payment coming soon', 'info');
          } catch { toast('Payment coming soon', 'info'); }
          btn.disabled = false;
        });
      });
    }
  }
  function renderCredits() {
    const c   = _creditsData  || {};
    const balance   = c.balance   ?? 0;
    const purchased = c.purchased ?? 0;
    const total     = balance + purchased;
    const resetDate = c.resetDate
      ? new Date(c.resetDate).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
      : '—';

    const history = (_settingsData && _settingsData.creditHistory) || [];

    const packs = [
      { credits: 5,  price: 5  },
      { credits: 15, price: 12 },
      { credits: 50, price: 35 },
    ];

    document.getElementById('creditsBody').innerHTML = `
      <div class="s-card s-credits-hero">
        <div class="s-credits-balance">${total}</div>
        <div class="s-credits-label">credits remaining</div>
        <div class="s-credits-meta">
          <span>${balance} monthly &nbsp;+&nbsp; ${purchased} purchased</span>
          <span>Resets <strong>${resetDate}</strong></span>
        </div>
      </div>

      <div class="s-card">
        <h3 style="font-size:14px;font-weight:600;margin-bottom:14px">Buy Credit Packs</h3>
        <div class="s-packs-grid">
          ${packs.map(p => `
            <div class="s-pack-card">
              <div class="s-pack-credits">${p.credits}</div>
              <div class="s-pack-label">credits</div>
              <div class="s-pack-price">$${p.price}</div>
              <button class="s-btn s-btn-primary s-pack-btn" data-pack="${p.credits}">Buy</button>
            </div>
          `).join('')}
        </div>
        <p style="color:var(--text-muted);font-size:12px;margin-top:12px">
          <i class="fa-solid fa-lock" style="margin-right:4px"></i>Payment integration coming soon. Purchased credits never expire.
        </p>
      </div>

      <div class="s-card">
        <h3 style="font-size:14px;font-weight:600;margin-bottom:14px">Credit History</h3>
        ${history.length === 0
          ? `<p style="color:var(--text-muted);font-size:14px">No credit usage yet.</p>`
          : `<table class="s-history-table">
              <thead><tr><th>Date</th><th>Project</th><th>Action</th></tr></thead>
              <tbody>
                ${history.slice(0, 10).map(h => `
                  <tr>
                    <td>${new Date(h.ts).toLocaleDateString()}</td>
                    <td>@${esc(h.projectHandle)}</td>
                    <td><span class="s-history-tag">${esc(h.action)}</span></td>
                  </tr>
                `).join('')}
              </tbody>
            </table>`
        }
      </div>
    `;

    document.querySelectorAll('.s-pack-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const pack = btn.dataset.pack;
        btn.disabled = true;
        try {
          const r = await fetch('/api/credits/purchase', {
            method: 'POST', credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ pack }),
          });
          const d = await r.json();
          toast(d.message || 'Payment coming soon', 'info');
        } catch { toast('Payment coming soon', 'info'); }
        btn.disabled = false;
      });
    });
  }
  function renderJobber() {
    const s = _settingsData || {};
    const active = new Set(s.jobberSkills || []);

    const skills = [
      { id: 'community_manager', label: 'Community Manager', icon: 'fa-people-group' },
      { id: 'shiller',           label: 'Shiller',           icon: 'fa-bullhorn' },
      { id: 'meme_creator',      label: 'Meme Creator',      icon: 'fa-image' },
      { id: 'moderator',         label: 'Moderator',         icon: 'fa-shield-halved' },
    ];

    document.getElementById('jobberBody').innerHTML = `
      <div class="s-card">
        <p style="color:var(--text-secondary);font-size:14px;margin-bottom:20px">
          Select the roles you're available for in Job Scanner projects.
        </p>
        <div class="s-skills-grid" id="skillsGrid">
          ${skills.map(sk => `
            <button class="s-skill-chip ${active.has(sk.id) ? 'active' : ''}" data-skill="${sk.id}">
              <i class="fa-solid ${sk.icon}"></i> ${sk.label}
            </button>
          `).join('')}
        </div>
        <hr class="s-divider" />
        <button class="s-btn s-btn-primary" id="jobberSaveBtn">Save Skills</button>
      </div>
    `;

    document.querySelectorAll('.s-skill-chip').forEach(chip => {
      chip.addEventListener('click', () => chip.classList.toggle('active'));
    });

    document.getElementById('jobberSaveBtn').addEventListener('click', async () => {
      const btn = document.getElementById('jobberSaveBtn');
      const selected = [...document.querySelectorAll('.s-skill-chip.active')].map(c => c.dataset.skill);
      btn.disabled = true;
      try {
        const r = await fetch('/api/settings/jobber-skills', {
          method: 'POST', credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ skills: selected }),
        });
        const d = await r.json();
        if (!r.ok) throw new Error(d.error || 'Failed');
        _settingsData = { ..._settingsData, jobberSkills: selected };
        toast('Skills saved', 'success');
      } catch (e) { toast(e.message, 'error'); }
      btn.disabled = false;
    });
  }
  function renderPreferences() {
    const s = _settingsData || {};
    const source = s.defaultDataSource || 'pump';
    const notifs = s.notificationPrefs || {};

    const sources = [
      { id: 'pump',   label: 'Pump.fun',      icon: 'fa-solid fa-fire' },
      { id: 'dex',    label: 'DexScreener',   icon: 'fa-solid fa-chart-line' },
      { id: 'x_jobs', label: 'Job Scanner', icon: 'fa-solid fa-briefcase' },
    ];

    document.getElementById('preferencesBody').innerHTML = `
      <div class="s-card">
        <div class="s-field">
          <label class="s-label">Default Data Source</label>
          <p style="color:var(--text-muted);font-size:13px;margin-bottom:14px">
            Which feed opens by default when you load the dashboard.
          </p>
          <div class="s-source-group">
            ${sources.map(src => `
              <label class="s-source-option ${source === src.id ? 'active' : ''}">
                <input type="radio" name="dataSource" value="${src.id}" ${source === src.id ? 'checked' : ''} />
                <i class="${src.icon}"></i> ${src.label}
              </label>
            `).join('')}
          </div>
        </div>

        <hr class="s-divider" />

        <div class="s-field">
          <label class="s-label">Notifications</label>
          <div class="s-notif-row">
            <div>
              <div style="font-size:14px;font-weight:500">New token alerts</div>
              <div style="font-size:12px;color:var(--text-muted)">Get notified when high-score tokens appear</div>
            </div>
            <label class="s-switch">
              <input type="checkbox" id="notifTokens" ${notifs.newTokens ? 'checked' : ''} />
              <span class="s-switch-track"></span>
            </label>
          </div>
          <p style="color:var(--text-muted);font-size:12px;margin-top:8px">
            <i class="fa-solid fa-bell-slash" style="margin-right:4px"></i>Push notifications coming soon.
          </p>
        </div>

        <hr class="s-divider" />
        <button class="s-btn s-btn-primary" id="prefSaveBtn">Save Preferences</button>
      </div>
    `;

    document.querySelectorAll('.s-source-option').forEach(opt => {
      opt.addEventListener('click', () => {
        document.querySelectorAll('.s-source-option').forEach(o => o.classList.remove('active'));
        opt.classList.add('active');
      });
    });

    document.getElementById('prefSaveBtn').addEventListener('click', async () => {
      const btn = document.getElementById('prefSaveBtn');
      const selectedSource = document.querySelector('input[name="dataSource"]:checked')?.value || 'pump';
      const newTokens = document.getElementById('notifTokens').checked;
      btn.disabled = true;
      try {
        const r = await fetch('/api/settings/preferences', {
          method: 'POST', credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ defaultDataSource: selectedSource, notificationPrefs: { newTokens } }),
        });
        const d = await r.json();
        if (!r.ok) throw new Error(d.error || 'Failed');
        _settingsData = { ..._settingsData, defaultDataSource: selectedSource, notificationPrefs: { newTokens } };
        toast('Preferences saved', 'success');
      } catch (e) { toast(e.message, 'error'); }
      btn.disabled = false;
    });
  }
})();
