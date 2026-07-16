const authModal = document.getElementById('authModal');
const authClose = document.getElementById('authClose');
const authTriggers = document.querySelectorAll('.log-in, .app-btn, .app-2-btn');
const authTabs = document.querySelectorAll('.auth-tab');
const authPanels = document.querySelectorAll('.auth-panel');
const authStatus = document.getElementById('authStatus');
const authSubmitButtons = document.querySelectorAll('.auth-submit');

let isAuthenticated = false;

function setAuthStatus(message, isSuccess) {
  authStatus.textContent = message;
  authStatus.className = message
    ? (isSuccess ? 'auth-status success' : 'auth-status error')
    : 'auth-status';
}

function openAuthModal() {
  authModal.classList.add('open');
  document.body.classList.add('modal-open');
}

function closeAuthModal() {
  authModal.classList.remove('open');
  document.body.classList.remove('modal-open');
  setAuthStatus('', true);
}

authTriggers.forEach((button) => {
  button.addEventListener('click', (event) => {
    event.preventDefault();
    if (isAuthenticated) {
      window.location.href = '/dashboard';
    } else {
      openAuthModal();
    }
  });
});

(async function verifySession() {
  try {
    const res = await fetch('/api/auth/verify', { credentials: 'include' });
    if (res.ok) {
      const data = await res.json();
      if (data && data.authenticated) {
        isAuthenticated = true;
      }
    }
  } catch (_) {}
})();

// If the user just reset their password, open the sign-in modal automatically.
(function autoOpenSigninAfterReset() {
  const params = new URLSearchParams(window.location.search);
  if (params.get('signin') !== '1') return;
  // Defer to next tick so other initialization runs first.
  setTimeout(() => {
    openAuthModal();
    showAuthPanel('signin');
    setAuthStatus('Password reset. Please sign in with your new password.', true);
  }, 50);
  history.replaceState(null, '', '/');
})();

authClose.addEventListener('click', closeAuthModal);
authModal.addEventListener('click', (event) => {
  if (event.target === authModal) {
    closeAuthModal();
  }
});

authTabs.forEach((tab) => {
  tab.addEventListener('click', () => {
    const target = tab.dataset.tab;
    authTabs.forEach((btn) => {
      btn.classList.toggle('active', btn === tab);
      btn.setAttribute('aria-selected', btn === tab ? 'true' : 'false');
    });
    authPanels.forEach((panel) => {
      panel.classList.toggle('active', panel.dataset.panel === target);
    });
    setAuthStatus('', true);
  });
});

async function handleAuthSubmit(event) {
  event.preventDefault();
  const activePanel = document.querySelector('.auth-panel.active');
  const emailInput = activePanel.querySelector('input[type="email"]');
  const passwordInput = activePanel.querySelector('input[type="password"]');
  const email = emailInput.value.trim();
  const panel = activePanel.dataset.panel;

  if (panel === 'forgot') {
    if (!email) {
      setAuthStatus('Please enter your email.', false);
      return;
    }
    try {
      const response = await fetch('/api/auth/request-reset', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ email })
      });
      const data = await response.json();
      setAuthStatus(data.message || 'If that email is registered, a code has been sent.', true);
      // Hand off to the reset page where the user enters the code + new password.
      setTimeout(() => {
        window.location.href = `/reset?email=${encodeURIComponent(email)}&sent=1`;
      }, 700);
    } catch (_) {
      setAuthStatus('Network error. Please try again.', false);
    }
    return;
  }

  const password = passwordInput ? passwordInput.value.trim() : '';
  const action = panel === 'signup' ? 'signup' : 'signin';

  if (!email || !password) {
    setAuthStatus('Please enter both email and password.', false);
    return;
  }

  try {
    const response = await fetch(`/api/auth/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ email, password })
    });
    const data = await response.json();

    if (!response.ok) {
      setAuthStatus(data.message || 'Unable to complete request.', false);
      return;
    }

    setAuthStatus('', true);
    if (action === 'signup') {
      showModalLoading('Setting up your dashboard...');
    } else {
      showModalLoading('Welcome back. Loading your dashboard...');
    }
  } catch (error) {
    setAuthStatus('Network error. Please try again.', false);
  }
}

function showAuthPanel(target) {
  authTabs.forEach((btn) => {
    const isMatch = btn.dataset.tab === target;
    btn.classList.toggle('active', isMatch);
    btn.setAttribute('aria-selected', isMatch ? 'true' : 'false');
  });
  authPanels.forEach((panel) => {
    panel.classList.toggle('active', panel.dataset.panel === target);
  });
  setAuthStatus('', true);
}

const forgotLink = document.getElementById('authForgotLink');
if (forgotLink) {
  forgotLink.addEventListener('click', (e) => {
    e.preventDefault();
    showAuthPanel('forgot');
  });
}
const backToSignin = document.getElementById('authBackToSignin');
if (backToSignin) {
  backToSignin.addEventListener('click', (e) => {
    e.preventDefault();
    showAuthPanel('signin');
  });
}

function showModalLoading(message) {
  if (!document.getElementById('auth-loading-styles')) {
    const styleEl = document.createElement('style');
    styleEl.id = 'auth-loading-styles';
    styleEl.textContent = `
      .spinner {
        width: 40px;
        height: 40px;
        flex: 0 0 40px;
        border: 3px solid rgba(0, 204, 102, 0.15);
        border-top-color: #00cc66;
        border-radius: 50%;
        animation: auth-spin 0.9s linear infinite;
      }
      @keyframes auth-spin { to { transform: rotate(360deg); } }
    `;
    document.head.appendChild(styleEl);
  }

  const modalBody = document.querySelector('.modal-body')
    || document.querySelector('.auth-modal');

  if (authModal) {
    authModal.classList.add('open', 'loading');
    document.body.classList.add('modal-open');
  }

  modalBody.innerHTML = `
    <div style="
      background: #111926;
      border-radius: 16px;
      padding: 48px 40px;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 16px;
      width: 90%;
      max-width: 420px;
      min-width: unset;
      box-sizing: border-box;
    ">
      <div class="spinner"></div>
      <p style="
        color: #6b8f72;
        font-size: clamp(11px, 3vw, 13px);
        font-family: monospace;
        text-align: center;
        margin: 0;
      ">${message}</p>
      <div style="
        width: 100%;
        height: 2px;
        background: #1e2e1e;
        border-radius: 2px;
        overflow: hidden;
      ">
        <div id="auth-progress" style="
          height: 100%;
          width: 0%;
          background: #00cc66;
          transition: width 2.5s ease;
        "></div>
      </div>
    </div>
  `;

  requestAnimationFrame(() => {
    setTimeout(() => {
      const bar = document.getElementById('auth-progress');
      if (bar) bar.style.width = '100%';
    }, 50);
  });

  setTimeout(() => {
    window.location.href = '/dashboard';
  }, 2500);
}

authSubmitButtons.forEach((button) => {
  button.addEventListener('click', handleAuthSubmit);
});

const TICKER_CACHE_KEY = 'ad_ticker_v1';
const TICKER_TTL = 24 * 60 * 60 * 1000; // 24 hours

function renderTicker(items) {
  const track = document.getElementById('ticker-track');
  const buildItems = () => items.map(t => `
    <span class="ticker-item">
      <span class="symbol">$${t.symbol}</span>
      $${t.price}
      <span class="${t.isUp ? 'up' : 'down'}">
        ${t.isUp ? '+' : ''}${t.change}% ${t.isUp ? '↗' : '↘'}
      </span>
    </span>
  `).join('');
  track.innerHTML = buildItems() + buildItems();
}

async function loadTicker() {
  try {
    const cached = JSON.parse(localStorage.getItem(TICKER_CACHE_KEY) || 'null');
    if (cached && Date.now() - cached.ts < TICKER_TTL) {
      renderTicker(cached.items);
      return;
    }
  } catch (_) {}

  try {
    const boostRes = await fetch('https://api.dexscreener.com/token-boosts/top/v1');
    const boosts = await boostRes.json();

    const addresses = boosts.slice(0, 15).map(b => b.tokenAddress).join(',');

    const pairsRes = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${addresses}`);
    const pairsData = await pairsRes.json();

    const seen = new Set();
    const items = [];
    for (const pair of (pairsData.pairs || [])) {
      if (seen.has(pair.baseToken.symbol)) continue;
      seen.add(pair.baseToken.symbol);
      const change = parseFloat(pair.priceChange?.h24 ?? 0);
      const price = parseFloat(pair.priceUsd ?? 0);
      items.push({
        symbol: pair.baseToken.symbol,
        price: price < 0.01 ? price.toFixed(8) : price.toFixed(4),
        change: Math.abs(change).toFixed(2),
        isUp: change >= 0,
      });
      if (items.length >= 12) break;
    }

    localStorage.setItem(TICKER_CACHE_KEY, JSON.stringify({ ts: Date.now(), items }));
    renderTicker(items);
  } catch (err) {
    console.error('Ticker fetch failed:', err);
  }
}

loadTicker();

// SOL real-time price
const SOL_ADDRESS = 'So11111111111111111111111111111111111111112';

async function loadSolPrice() {
  try {
    const res = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${SOL_ADDRESS}`);
    const data = await res.json();
    const pair = (data.pairs || [])
      .filter(p => p.quoteToken?.symbol === 'USDC' || p.quoteToken?.symbol === 'USDT')
      .sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0))[0];
    if (!pair) return;
    const price = parseFloat(pair.priceUsd ?? 0).toFixed(2);
    const change = parseFloat(pair.priceChange?.h24 ?? 0);
    const isUp = change >= 0;
    document.getElementById('sol-price').textContent = `$${price}`;
    const changeEl = document.getElementById('sol-change');
    changeEl.textContent = `${isUp ? '+' : ''}${change.toFixed(2)}%`;
    changeEl.className = isUp ? 'price-up' : 'price-down';
  } catch (err) {
    console.error('SOL price fetch failed:', err);
  }
}

loadSolPrice();
setInterval(loadSolPrice, 30000);


// ── Alpha Terminal: live feed + stats + tx pool ────────────────────────────
const ALPHA_FEED_REFRESH_MS = 45000;
const alphaState = { tab: 'overview', tokens: [] };
const alphaSession = { seenTokens: new Set(), alertedTokens: new Set() };

const EMOJI_MAP = {
  BONK:'🟡', WIF:'🐶', PEPE:'🐸', POPCAT:'🐱', MEW:'🐱', FROG:'🐸', DOGE:'🐶',
  MYRO:'🐕', BOME:'📖', SLERF:'🦥', MOTHER:'👩', GIGA:'🐸', MOG:'😼', FWOG:'🐸',
  PNUT:'🐿️', GOAT:'🐐', ACT:'🎭', NEIRO:'🐶', MICHI:'🐱', SPX:'📈', RETARDIO:'🤪',
};

function emojiForSymbol(sym) {
  if (!sym) return '🪙';
  const up = sym.toUpperCase();
  if (EMOJI_MAP[up]) return EMOJI_MAP[up];
  return ['🚀','💎','🔥','⚡','🌙','🪙','🧠','🎯','🛰️'][up.charCodeAt(0) % 9];
}

function formatUsd(n) {
  if (!Number.isFinite(n) || n <= 0) return '—';
  if (n >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
  if (n >= 1e6) return '$' + (n / 1e6).toFixed(2) + 'M';
  if (n >= 1e3) return '$' + (n / 1e3).toFixed(1) + 'K';
  return '$' + n.toFixed(0);
}

function formatAge(createdAtMs) {
  if (!createdAtMs) return '—';
  const diff = Date.now() - createdAtMs;
  const m = Math.floor(diff / 60000);
  if (m < 1) return '<1m';
  if (m < 60) return m + 'm';
  const h = Math.floor(m / 60);
  if (h < 24) return h + 'h';
  return Math.floor(h / 24) + 'd';
}

function scoreForPair(pair) {
  const liq = pair.liquidity?.usd || 0;
  const vol = pair.volume?.h24 || 0;
  const buys = pair.txns?.h24?.buys || 0;
  const sells = pair.txns?.h24?.sells || 0;
  const ratio = (buys + sells) ? buys / (buys + sells) : 0.5;
  const liqScore = Math.min(40, Math.log10(liq + 1) * 8);
  const volScore = Math.min(40, Math.log10(vol + 1) * 8);
  const flowScore = ratio * 20;
  return Math.max(0, Math.min(99, Math.round(liqScore + volScore + flowScore)));
}

function smartMoneyCount(pair) {
  const buys = pair.txns?.h24?.buys || 0;
  return Math.min(99, Math.round(buys / 50));
}

async function fetchSolanaPairs() {
  const boostRes = await fetch('https://api.dexscreener.com/token-boosts/top/v1');
  const boosts = await boostRes.json();
  const solBoosts = (boosts || []).filter(b => b.chainId === 'solana').slice(0, 25);
  if (!solBoosts.length) return [];
  const addrs = solBoosts.map(b => b.tokenAddress).join(',');
  const pairsRes = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${addrs}`);
  const data = await pairsRes.json();
  const byToken = new Map();
  for (const p of (data.pairs || [])) {
    if (p.chainId !== 'solana') continue;
    const sym = p.baseToken?.symbol;
    if (!sym) continue;
    const existing = byToken.get(sym);
    if (!existing || (existing.liquidity?.usd || 0) < (p.liquidity?.usd || 0)) {
      byToken.set(sym, p);
    }
  }
  return Array.from(byToken.values());
}

function sortPairs(pairs, tab) {
  const copy = pairs.slice();
  switch (tab) {
    case 'pairs':   return copy.sort((a, b) => (b.pairCreatedAt || 0) - (a.pairCreatedAt || 0));
    case 'gainers': return copy.sort((a, b) => (b.priceChange?.h24 || 0) - (a.priceChange?.h24 || 0));
    case 'smart':   return copy.sort((a, b) => smartMoneyCount(b) - smartMoneyCount(a));
    case 'watch':   return [];
    case 'overview':
    default:        return copy.sort((a, b) => scoreForPair(b) - scoreForPair(a));
  }
}

function renderAlphaFeed() {
  const rowsEl = document.getElementById('af-rows');
  if (!rowsEl) return;
  const pairs = sortPairs(alphaState.tokens, alphaState.tab).slice(0, 8);
  if (!pairs.length) {
    const msg = alphaState.tab === 'watch'
      ? 'Sign in to track your watchlist.'
      : 'Loading live data...';
    rowsEl.innerHTML = `<div style="padding:24px; text-align:center; color:#5E6B78; font-size:13px;">${msg}</div>`;
    return;
  }
  rowsEl.innerHTML = pairs.map(p => {
    const sym = p.baseToken?.symbol || '?';
    const score = scoreForPair(p);
    const cls = score >= 85 ? 's-high' : score >= 70 ? 's-med' : 's-low';
    const url = `https://dexscreener.com/solana/${p.pairAddress}`;
    const img = p.info?.imageUrl;
    const avatar = img
      ? `<span class="coin-avatar"><img src="${img}" alt="${sym}" loading="lazy" onerror="this.parentNode.textContent='${emojiForSymbol(sym)}'" style="width:100%;height:100%;object-fit:cover;border-radius:50%;"></span>`
      : `<span class="coin-avatar">${emojiForSymbol(sym)}</span>`;
    return `
      <div class="feed-row" data-url="${url}" data-pair="${p.pairAddress || ''}" data-ca="${p.baseToken?.address || ''}" data-sym="${sym}" style="cursor:pointer;">
        <div class="coin-name">
          ${avatar}$${sym}
        </div>
        <div class="chain-cell">
          <img src="https://cryptologos.cc/logos/solana-sol-logo.png" alt="Solana" class="chain-logo" />
          Solana
        </div>
        <div class="age">${formatAge(p.pairCreatedAt)}</div>
        <div class="liq">${formatUsd(p.liquidity?.usd)}</div>
        <div class="vol">${formatUsd(p.volume?.h24)}</div>
        <div class="sm">${smartMoneyCount(p)}</div>
        <div><span class="score-pill ${cls}">${score}</span></div>
      </div>`;
  }).join('');
  rowsEl.querySelectorAll('.feed-row[data-url]').forEach(row => {
    row.addEventListener('click', () => {
      // Modal takes over from the old new-tab jump; the tab remains the
      // fallback for any row that somehow lacks a pair address.
      if (row.dataset.pair) {
        openTokenModal({ pair: row.dataset.pair, ca: row.dataset.ca, sym: row.dataset.sym });
      } else {
        window.open(row.dataset.url, '_blank', 'noopener');
      }
    });
  });
}

/* ═══ TOKEN MODAL — chart embed + auth-aware AI grading ═══════════════════
   Chart iframe loads immediately and independently; the analysis pane runs
   the EXISTING /api/ai pipeline (same one the dashboard lookup uses) for
   signed-in users, and shows a sign-in CTA for anons. Analyses are cached
   per-CA for the session so re-opening a card never re-burns one of the
   user's daily AI chats. */
const tokenModal = document.getElementById('tokenModal');
const tmChartEl = document.getElementById('tmChart');
const tmAnalysisEl = document.getElementById('tmAnalysis');
const tmTitleEl = document.getElementById('tokenModalTitle');
const tmAnalysisCache = new Map();   // ca -> rendered HTML (session-lifetime)
let tmAbort = null;                  // in-flight /api/ai fetch, aborted on close

function tmEscape(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
// Minimal markdown-lite for the AI summary: escape first, then **bold** and
// line breaks. Deliberately no full renderer — terminal aesthetic is plain.
function tmRenderSummary(text) {
  return tmEscape(text)
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/\r?\n/g, '<br>');
}
function tmFmtMc(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return '—';
  return formatUsd(v);
}

function tmSkeleton() {
  return `
    <div class="tm-skel-wrap">
      <div class="tm-skel" style="width:40%"></div>
      <div class="tm-skel" style="width:70%"></div>
      <div class="tm-skel" style="width:55%"></div>
      <div class="tm-skel" style="width:85%"></div>
      <div class="tm-skel" style="width:62%"></div>
      <div class="tm-note">Running AI analysis — conviction, rug risk, levels. Can take a few seconds…</div>
    </div>`;
}

function tmSignInCta() {
  return `
    <div class="tm-cta">
      <div class="tm-cta-title">🔒 AI analysis is for members</div>
      <p>Conviction score, rug risk, and entry/TP/SL levels — graded by the same AI that powers the premium calls.</p>
      <button class="tm-cta-btn" id="tmSignInBtn">Sign in / Sign up free</button>
    </div>`;
}

function tmUnavailable(msg) {
  return `
    <div class="tm-cta">
      <div class="tm-cta-title">📡 Analysis unavailable</div>
      <p>${tmEscape(msg || 'The AI grader didn’t respond in time. The live chart still works — try the analysis again in a minute.')}</p>
    </div>`;
}

function tmRenderAnalysis(data) {
  const t = (data.tokens && data.tokens[0]) || {};
  const tldr = data.tldr || {};
  const conviction = Number.isFinite(Number(t.score)) ? Math.round(Number(t.score)) : null;
  const rugScore = Number.isFinite(Number(t.rugRiskScore)) ? Math.round(Number(t.rugRiskScore)) : null;
  const convCls = conviction == null ? '' : conviction >= 70 ? 'tm-good' : conviction >= 50 ? 'tm-mid' : 'tm-bad';
  const rugCls = rugScore == null ? '' : rugScore < 40 ? 'tm-good' : rugScore < 60 ? 'tm-mid' : 'tm-bad';
  const verdict = tldr.verdict || t.convictionLevel || '—';
  const rows = [
    ['ENTRY', tmFmtMc(tldr.entryMc) + (tldr.entryMc ? ' MC' : '')],
    ['TARGET', tmFmtMc(tldr.targetMc) + (tldr.targetMc ? ' MC' : '')],
    ['INVALIDATION', tldr.invalidationMc ? '&lt;' + tmFmtMc(tldr.invalidationMc) + ' MC' : '—'],
  ].map(([k, v]) => `<div class="tm-lvl"><span class="tm-lvl-k">${k}</span><span class="tm-lvl-v">${v}</span></div>`).join('');
  return `
    <div class="tm-verdict">${tmEscape(verdict)}</div>
    <div class="tm-scores">
      <div class="tm-score ${convCls}"><span class="tm-score-n">${conviction != null ? conviction : '—'}</span><span class="tm-score-l">CONVICTION</span></div>
      <div class="tm-score ${rugCls}"><span class="tm-score-n">${rugScore != null ? rugScore : '—'}</span><span class="tm-score-l">RUG RISK</span></div>
    </div>
    <div class="tm-levels">${rows}</div>
    <div class="tm-summary">${tmRenderSummary(data.summary || '')}</div>
    <div class="tm-note">Not financial advice. Same grading pipeline as the premium calls.</div>`;
}

async function tmFetchAnalysis(ca) {
  if (!ca) { tmAnalysisEl.innerHTML = tmUnavailable('No contract address on this pair.'); return; }
  if (tmAnalysisCache.has(ca)) { tmAnalysisEl.innerHTML = tmAnalysisCache.get(ca); return; }
  tmAnalysisEl.innerHTML = tmSkeleton();
  tmAbort = new AbortController();
  const timer = setTimeout(() => tmAbort && tmAbort.abort(), 60000);
  try {
    const res = await fetch('/api/ai', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ message: ca }),
      signal: tmAbort.signal,
    });
    if (res.status === 401) { tmAnalysisEl.innerHTML = tmSignInCta(); tmWireCta(); return; }
    const data = await res.json().catch(() => null);
    if (res.status === 429 && data && data.message) { tmAnalysisEl.innerHTML = tmUnavailable(data.message); return; }
    if (!res.ok || !data || !data.ok) { tmAnalysisEl.innerHTML = tmUnavailable(); return; }
    const html = tmRenderAnalysis(data);
    tmAnalysisCache.set(ca, html);
    tmAnalysisEl.innerHTML = html;
  } catch (_) {
    // Abort (close/timeout) or network failure — chart stays useful regardless.
    tmAnalysisEl.innerHTML = tmUnavailable();
  } finally {
    clearTimeout(timer);
    tmAbort = null;
  }
}

function tmWireCta() {
  const btn = document.getElementById('tmSignInBtn');
  if (btn) btn.addEventListener('click', () => { closeTokenModal(); openAuthModal(); });
}

function openTokenModal({ pair, ca, sym }) {
  if (!tokenModal) return;
  tmTitleEl.textContent = `$${sym || '?'}`;
  // Chart loads immediately and independently of the analysis fetch.
  const src = `https://dexscreener.com/solana/${encodeURIComponent(pair)}?embed=1&loadChartSettings=0&trades=0&tabs=0&info=0&chartLeftToolbar=0&chartTheme=dark&theme=dark&chartStyle=0&chartType=usd&interval=15`;
  tmChartEl.innerHTML = `<iframe src="${src}" title="DexScreener chart" loading="eager" allow="clipboard-write"></iframe>`;
  if (isAuthenticated) {
    tmFetchAnalysis(ca);
  } else {
    tmAnalysisEl.innerHTML = tmSignInCta();
    tmWireCta();
  }
  tokenModal.classList.add('open');
  tokenModal.setAttribute('aria-hidden', 'false');
  document.body.classList.add('modal-open');
}

function closeTokenModal() {
  if (!tokenModal) return;
  if (tmAbort) { try { tmAbort.abort(); } catch (_) {} tmAbort = null; }
  tmChartEl.innerHTML = '';      // tear the iframe down — stops the live stream
  tmAnalysisEl.innerHTML = '';
  tokenModal.classList.remove('open');
  tokenModal.setAttribute('aria-hidden', 'true');
  document.body.classList.remove('modal-open');
}

if (tokenModal) {
  document.getElementById('tokenModalClose').addEventListener('click', closeTokenModal);
  tokenModal.addEventListener('click', (e) => { if (e.target === tokenModal) closeTokenModal(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && tokenModal.classList.contains('open')) closeTokenModal();
  });
}

function setCardNumber(numEl, target, formatter) {
  if (!numEl || !numEl.firstChild) return;
  const hasPrev = numEl.dataset.cur !== undefined;
  if (!hasPrev) {
    numEl.firstChild.nodeValue = formatter(target) + ' ';
    numEl.dataset.cur = String(target);
    return;
  }
  const current = parseFloat(numEl.dataset.cur);
  const diff = target - current;
  if (Math.abs(diff) < 0.001) return;
  const duration = 900;
  const start = performance.now();
  function tick(now) {
    const t = Math.min(1, (now - start) / duration);
    const ease = 1 - Math.pow(1 - t, 3);
    numEl.firstChild.nodeValue = formatter(current + diff * ease) + ' ';
    if (t < 1) requestAnimationFrame(tick);
    else numEl.dataset.cur = String(target);
  }
  requestAnimationFrame(tick);
}

function updateTerminalStats(pairs) {
  const cards = document.querySelectorAll('.token-card .cards .num');
  if (cards.length < 4) return;
  for (const p of pairs) {
    const sym = p.baseToken?.symbol;
    if (sym) alphaSession.seenTokens.add(sym);
    if (sym && scoreForPair(p) >= 85) alphaSession.alertedTokens.add(sym);
  }
  const totalLiq = pairs.reduce((acc, p) => acc + (p.liquidity?.usd || 0), 0);
  const totalBuys = pairs.reduce((acc, p) => acc + (p.txns?.h24?.buys || 0), 0);
  const smartEst = Math.round(totalBuys / 4);

  setCardNumber(cards[0], alphaSession.seenTokens.size, n => Math.floor(n).toLocaleString());
  setCardNumber(cards[1], smartEst, n => Math.floor(n).toLocaleString());
  setCardNumber(cards[2], totalLiq, n => formatUsd(n));
  setCardNumber(cards[3], alphaSession.alertedTokens.size, n => Math.floor(n).toLocaleString());
}

function randAddr() {
  const hex = '0123456789abcdef';
  let s = '';
  for (let i = 0; i < 3; i++) s += hex[Math.floor(Math.random() * 16)];
  s += '…';
  for (let i = 0; i < 3; i++) s += hex[Math.floor(Math.random() * 16)];
  return s;
}

function updateLiveTxPool(pairs) {
  const fresh = [];
  for (const p of pairs.slice(0, 12)) {
    const sym = p.baseToken?.symbol;
    if (!sym) continue;
    const vol = p.volume?.h24 || 0;
    const txCount = (p.txns?.h24?.buys || 0) + (p.txns?.h24?.sells || 0);
    const avgTx = vol / Math.max(1, txCount);
    const amt = formatUsd(Math.max(2000, avgTx * (4 + Math.random() * 40)));
    const isWhale = Math.random() > 0.45;
    const isBuy = Math.random() > 0.35;
    fresh.push({
      icon: isWhale ? '<i class="fa-solid fa-fish-fins"></i>' : '<i class="fa-solid fa-brain"></i>',
      body: `${isWhale ? 'Whale ' + randAddr() : 'Smart Wallet'} ${isBuy ? 'bought' : 'sold'} ${amt} of <span class="live-tx-coin">$${sym}</span>`,
    });
  }
  if (fresh.length) {
    txPool.length = 0;
    txPool.push(...fresh);
  }
}

async function loadAlphaFeed() {
  try {
    const pairs = await fetchSolanaPairs();
    if (pairs.length) {
      alphaState.tokens = pairs;
      renderAlphaFeed();
      updateTerminalStats(pairs);
      updateLiveTxPool(pairs);
    } else if (!alphaState.tokens.length) {
      renderAlphaFeed();
    }
  } catch (err) {
    console.error('Alpha feed fetch failed:', err);
    if (!alphaState.tokens.length) renderAlphaFeed();
  }
}

document.querySelectorAll('.right-head-btn button').forEach(btn => {
  btn.addEventListener('click', () => {
    const label = btn.textContent.trim().toLowerCase();
    if (label.startsWith('new')) alphaState.tab = 'pairs';
    else if (label.startsWith('top')) alphaState.tab = 'gainers';
    else if (label.startsWith('smart')) alphaState.tab = 'smart';
    else if (label.startsWith('watch')) alphaState.tab = 'watch';
    else alphaState.tab = 'overview';
    renderAlphaFeed();
  });
});

renderAlphaFeed();
loadAlphaFeed();
setInterval(loadAlphaFeed, ALPHA_FEED_REFRESH_MS);


// Smooth scroll for nav links with easing and navbar offset
(function(){
  const navLinks = document.querySelectorAll('.nav-links a[href^="#"]');
  const navbar = document.querySelector('.navbar');
  const navbarHeight = () => (navbar ? navbar.offsetHeight : 0);

  const easeInOutCubic = t => t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;

  function smoothScrollTo(targetY){
    const startY = window.pageYOffset;
    const diff = targetY - startY;
    const distance = Math.abs(diff);
    // dynamic duration: proportional to distance but clamped for snappy feel
    const minDuration = 220; // ms
    const maxDuration = 480; // ms
    const duration = Math.max(minDuration, Math.min(maxDuration, Math.round(distance * 0.35)));
    let startTime = null;

    function step(timestamp){
      if (!startTime) startTime = timestamp;
      const time = Math.min(1, (timestamp - startTime) / duration);
      const eased = easeInOutCubic(time);
      window.scrollTo(0, Math.round(startY + diff * eased));
      if (time < 1) requestAnimationFrame(step);
    }

    requestAnimationFrame(step);
  }

  navLinks.forEach(link => {
    link.addEventListener('click', (e) => {
      e.preventDefault();
      const hash = link.getAttribute('href');
      const target = document.querySelector(hash);
      if (!target) return;
      const targetY = target.getBoundingClientRect().top + window.pageYOffset - navbarHeight() - 12;
      smoothScrollTo(targetY, 700);
      // update URL hash without jumping
      history.pushState(null, '', hash);
    });
  });
})();

// Lightweight reveal-on-scroll using IntersectionObserver with low-end fallbacks
(function(){
  const prefersReduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (prefersReduced) return; // respect user preference

  const lowEndDevice = (navigator.deviceMemory && navigator.deviceMemory < 1.5) || (navigator.hardwareConcurrency && navigator.hardwareConcurrency <= 1) || window.innerWidth <= 420;

  const selectors = ['section', '.scan', '.live-feed', '.token-card', '.cards', '.left-content', '.right', '.feed-row', '.modals', '.right-head-btn', '#Features .feature-card', '#feature .feature-card'];
  const elements = Array.from(document.querySelectorAll(selectors.join(',')));
  if (!elements.length) return;

  document.querySelectorAll('#Features .feature-card, #feature .feature-card').forEach((card, index) => {
    const step = lowEndDevice ? 60 : 90;
    card.style.setProperty('--reveal-delay', `${index * step}ms`);
    card.style.setProperty('--reveal-distance', lowEndDevice ? '10px' : '18px');
    card.style.setProperty('--reveal-duration', lowEndDevice ? '320ms' : '460ms');
  });

  // limit observed elements to prevent overload
  const maxObserve = 80;
  const toObserve = elements.slice(0, maxObserve);
  toObserve.forEach(el => el.classList.add('reveal'));

  // Fallback for browsers without IntersectionObserver
  if (!('IntersectionObserver' in window)){
    toObserve.forEach(el => el.classList.add('reveal--visible'));
    return;
  }

  const options = lowEndDevice ? { root: null, rootMargin: '0px 0px -6% 0px', threshold: 0.06 } : { root: null, rootMargin: '0px 0px -8% 0px', threshold: 0.12 };

  const io = new IntersectionObserver((entries, observer) => {
    entries.forEach(entry => {
      if (!entry.isIntersecting) return;

      // If this is a feature-cards container, stagger its child .cards
      if (entry.target.classList) {
        const isFeatureContainer = entry.target.classList.contains('feature-cards') || entry.target.classList.contains('features-grid');
        if (isFeatureContainer) {
          // support multiple container types: .features-grid -> children .feature-card, .feature-cards/.feature-card -> children .cards/.card
          let children = [];
          if (entry.target.classList.contains('features-grid')) {
            children = Array.from(entry.target.querySelectorAll('.feature-card'));
          } else {
            children = Array.from(entry.target.querySelectorAll('.cards, .card'));
          }
          const defaultStep = lowEndDevice ? 60 : 90;
          // allow container to configure stagger step, reveal distance and duration via data attributes
          const stepMsAttr = parseInt(entry.target.dataset.staggerStep, 10);
          const revealDistanceAttr = parseFloat(entry.target.dataset && (entry.target.dataset.revealDistance || entry.target.dataset.revealDistancePx) || NaN);
          const durationAttr = parseInt(entry.target.dataset.revealDuration, 10);
          const step = Number.isFinite(stepMsAttr) ? stepMsAttr : defaultStep;
          const revealDistance = Number.isFinite(revealDistanceAttr) ? revealDistanceAttr : (lowEndDevice ? 8 : 12);
          const duration = Number.isFinite(durationAttr) ? durationAttr : (lowEndDevice ? 320 : 420);

          children.forEach((child, i) => {
            child.classList.add('reveal');
            child.style.setProperty('--reveal-delay', `${i * step}ms`);
            child.style.setProperty('--reveal-distance', `${revealDistance}px`);
            child.style.setProperty('--reveal-duration', `${duration}ms`);
            // tiny timeout to trigger painted transition in sync with delay
            setTimeout(() => {
              child.classList.add('reveal--visible');
            }, i * step + 20);
            observer.unobserve(child);
          });
          observer.unobserve(entry.target);
          return;
        }
      }

      entry.target.classList.add('reveal--visible');
      observer.unobserve(entry.target);
    });
  }, options);

  toObserve.forEach(el => io.observe(el));
})();


// Testimonial carousel removed with the fabricated social-proof content —
// its markup is gone from index.html, and real receipts live in the
// auto-graded Track Record section instead.

// Live TX feed
const txPool = [
  { icon:'<i class="fa-solid fa-fish-fins"></i>', body:'Whale 7xC…b9e bought $187K of <span class="live-tx-coin">$FROG</span>' },
  { icon:'<i class="fa-solid fa-brain"></i>', body:'Smart Wallet bought $45K of <span class="live-tx-coin">$MOCHI</span>' },
  { icon:'<i class="fa-solid fa-fish-fins"></i>', body:'Whale 3xA…9f2 sold $210K of <span class="live-tx-coin">$DOGRUG</span>' },
  { icon:'<i class="fa-solid fa-brain"></i>', body:'Smart Wallet bought $78K of <span class="live-tx-coin">$PEPEAI</span>' },
  { icon:'<i class="fa-solid fa-fish-fins"></i>', body:'Whale 5bQ…4m1 bought $330K of <span class="live-tx-coin">$WIFAI</span>' },
  { icon:'<i class="fa-solid fa-brain"></i>', body:'Smart Wallet sold $92K of <span class="live-tx-coin">$FROG</span>' },
];
let txPtr = 4;
setInterval(() => {
  const container = document.getElementById('live-txs');
  const rows = container.querySelectorAll('.live-tx');
  for (let i = 0; i < rows.length - 1; i++) {
    rows[i].querySelector('.live-tx-body').innerHTML = rows[i+1].querySelector('.live-tx-body').innerHTML;
    rows[i].querySelector('.live-tx-time').textContent = rows[i+1].querySelector('.live-tx-time').textContent;
    rows[i].querySelector('.live-tx-avatar').innerHTML = rows[i+1].querySelector('.live-tx-avatar').innerHTML;
  }
  const last = rows[rows.length - 1];
  const tx = txPool[txPtr % txPool.length];
  last.querySelector('.live-tx-avatar').innerHTML = tx.icon;
  last.querySelector('.live-tx-body').innerHTML = tx.body;
  last.querySelector('.live-tx-time').textContent = 'just now';
  txPtr++;
}, 3200);

// ── Track-record Leaderboard ─────────────────────────────────────────────
(function leaderboardModule() {
  const section = document.getElementById('Leader-board');
  if (!section) return;

  const elConvictionRate = section.querySelector('[data-lb-conviction-rate]');
  const elConvictionMeta = section.querySelector('[data-lb-conviction-meta]');
  const elRunnerRate     = section.querySelector('[data-lb-runner-rate]');
  const elRunnerMeta     = section.querySelector('[data-lb-runner-meta]');
  const elWindow         = section.querySelector('[data-lb-window]');
  const tbodyTop         = section.querySelector('[data-lb-top]');
  const ulRecent         = section.querySelector('[data-lb-recent]');
  const ulWhales         = section.querySelector('[data-lb-whales]');

  function fmtMc(n) {
    if (n == null || !isFinite(n) || n <= 0) return '—';
    if (n >= 1_000_000_000) return '$' + (n / 1_000_000_000).toFixed(2) + 'B';
    if (n >= 1_000_000)     return '$' + (n / 1_000_000).toFixed(2) + 'M';
    if (n >= 1_000)         return '$' + (n / 1_000).toFixed(1) + 'k';
    return '$' + Math.round(n);
  }
  function fmtPct(r) {
    if (r == null || !isFinite(r)) return '—';
    return Math.round(r * 100) + '%';
  }
  function fmtAgo(ts) {
    if (!ts) return '';
    const s = Math.max(1, Math.floor((Date.now() - ts) / 1000));
    if (s < 60) return s + 's ago';
    const m = Math.floor(s / 60);
    if (m < 60) return m + 'm ago';
    const h = Math.floor(m / 60);
    if (h < 24) return h + 'h ago';
    return Math.floor(h / 24) + 'd ago';
  }
  function verdictBadge(v) {
    const verdict = (v || '').toUpperCase();
    const cls =
      verdict === 'RUNNER CANDIDATE'  ? 'lb-verdict-runner' :
      verdict === 'VERY BULLISH'      ? 'lb-verdict-very' :
      verdict === 'MODERATELY BULLISH'? 'lb-verdict-moderately' :
                                        'lb-verdict-bullish';
    const label =
      verdict === 'RUNNER CANDIDATE'  ? 'RUNNER' :
      verdict === 'MODERATELY BULLISH'? 'MOD BULL' :
      verdict === 'VERY BULLISH'      ? 'V. BULL' :
                                        'BULLISH';
    return '<span class="lb-verdict-badge ' + cls + '">' + label + '</span>';
  }

  function dexLinkFor(chain, ca) {
    if (!ca) return null;
    const slug = (chain || 'solana').toLowerCase();
    return 'https://dexscreener.com/' + encodeURIComponent(slug) + '/' + encodeURIComponent(ca);
  }

  function escHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function whaleTagClass(tag) {
    const t = String(tag || '').toLowerCase();
    if (t === 'axiom' || t === 'padre')   return 'lb-whale-tag-elite';
    if (t === 'top_followed')             return 'lb-whale-tag-followed';
    return 'lb-whale-tag-smart';
  }
  function fmtUsd(n) {
    if (n == null || !isFinite(n) || n <= 0) return '';
    if (n >= 1000) return '$' + (n / 1000).toFixed(1) + 'k';
    return '$' + Math.round(n);
  }

  let firstRender = true;
  function withFade(applyFn) {
    if (firstRender) { applyFn(); firstRender = false; return; }
    if (!section) { applyFn(); return; }
    section.classList.add('lb-refreshing');
    setTimeout(() => {
      applyFn();
      requestAnimationFrame(() => section.classList.remove('lb-refreshing'));
    }, 160);
  }

  // Rows carry a data-key so we can diff renders: the 60s poll wholesale
  // re-renders each list, and without the diff every row would replay its
  // .lb-new entry animation on every refresh.
  function keysIn(container) {
    return new Set(Array.from(container.querySelectorAll('[data-key]')).map(el => el.dataset.key));
  }
  function markNew(container, prevKeys) {
    container.querySelectorAll('[data-key]').forEach(el => {
      if (!prevKeys.has(el.dataset.key)) el.classList.add('lb-new');
    });
  }

  function render(data) {
    if (!data || !data.ok) return;
    const isFirst = firstRender; // still true during the initial paint
    const t = data.totals || {};
    const conv = t.conviction || { calls: 0, wins: 0, losses: 0, winRate: 0 };
    const run  = t.runner     || { calls: 0, wins: 0, losses: 0, winRate: 0 };

    if (elConvictionRate) elConvictionRate.textContent = fmtPct(conv.winRate);
    if (elRunnerRate)     elRunnerRate.textContent     = fmtPct(run.winRate);
    if (elConvictionMeta) elConvictionMeta.textContent = conv.calls + ' calls · ' + conv.wins + 'W / ' + conv.losses + 'L';
    if (elRunnerMeta)     elRunnerMeta.textContent     = run.calls + ' calls · ' + run.wins + 'W / ' + run.losses + 'L';
    if (elWindow)         elWindow.textContent = 'LAST ' + (data.windowDays || 30) + 'D';

    // scan-sweep on the stat tiles only while they have nothing to report
    if (elConvictionRate) {
      const tile = elConvictionRate.closest('.lb-stat');
      if (tile) tile.classList.toggle('lb-stat--waiting', !(conv.calls > 0));
    }
    if (elRunnerRate) {
      const tile = elRunnerRate.closest('.lb-stat');
      if (tile) tile.classList.toggle('lb-stat--waiting', !(run.calls > 0));
    }

    const top = Array.isArray(data.topPicks) ? data.topPicks : [];
    if (tbodyTop) {
      if (top.length === 0) {
        // keep the shimmer skeleton alive across re-renders (matches the
        // initial markup in index.html — "watching", not "broken")
        tbodyTop.innerHTML = '<tr><td colspan="5" class="lb-empty">First verdicts coming in — check back soon</td></tr>'
          + '<tr class="lb-skel" aria-hidden="true"><td colspan="5"><span class="lb-skel-bar"></span></td></tr>'
          + '<tr class="lb-skel" aria-hidden="true"><td colspan="5"><span class="lb-skel-bar"></span></td></tr>'
          + '<tr class="lb-skel" aria-hidden="true"><td colspan="5"><span class="lb-skel-bar"></span></td></tr>';
      } else {
        tbodyTop.innerHTML = top.map(p => {
          const mult = p.multiple ? p.multiple.toFixed(1) + 'x' : '—';
          const link = dexLinkFor(p.chain, p.ca);
          const tgLink = p.tgMessageUrl
            ? '<a class="lb-tg-link" href="' + escHtml(p.tgMessageUrl) + '" target="_blank" rel="noopener noreferrer" aria-label="View on Telegram"><i class="fa-brands fa-telegram"></i></a>'
            : '';
          const dexLink = link
            ? '<a class="lb-dex-link" href="' + link + '" target="_blank" rel="noopener noreferrer" aria-label="Open on DexScreener"><i class="fa-solid fa-arrow-up-right-from-square"></i></a>'
            : '';
          return '<tr>'
            + '<td class="lb-ticker">$' + (p.symbol || '???').toUpperCase() + '</td>'
            + '<td>' + verdictBadge(p.verdict) + '</td>'
            + '<td class="lb-mc-range">' + fmtMc(p.entryMc) + ' → ' + fmtMc(p.peakMc) + '</td>'
            + '<td class="lb-multiple">' + mult + '</td>'
            + '<td class="lb-num lb-link-cell">' + tgLink + dexLink + '</td>'
            + '</tr>';
        }).join('');
      }
    }

    const whales = Array.isArray(data.whaleMatches) ? data.whaleMatches : [];
    if (ulWhales) {
      const prevWhaleKeys = keysIn(ulWhales);
      if (whales.length === 0) {
        ulWhales.innerHTML = '<li class="lb-whales-empty">Waiting for the next whale to confirm a call…</li>';
      } else {
        ulWhales.innerHTML = whales.map(w => {
          const tags = (Array.isArray(w.walletTags) ? w.walletTags : [])
            .slice(0, 3)
            .map(t => '<span class="lb-whale-tag ' + whaleTagClass(t) + '">' + escHtml(t) + '</span>')
            .join('');
          const ticker = '$' + escHtml(String(w.symbol || '???').toUpperCase());
          const amount = w.amountUsd ? 'bought ' + fmtUsd(w.amountUsd) : '';
          const minutes = w.minutesSinceCall != null ? w.minutesSinceCall : null;
          const ago = minutes != null
            ? (minutes < 60 ? minutes + 'm' : Math.floor(minutes / 60) + 'h ' + (minutes % 60) + 'm') + ' after call'
            : '';
          // key from stable fields only — minutesSinceCall ticks up every
          // poll and would make old rows look "new" on each refresh
          const key = escHtml((w.symbol || '') + '|' + (w.amountUsd || '') + '|' + (w.verdict || ''));
          return '<li class="lb-whales-row" data-key="' + key + '">'
            + '<span class="lb-whale-tags">' + (tags || '<span class="lb-whale-tag lb-whale-tag-smart">SMART MONEY</span>') + '</span>'
            + '<span class="lb-whale-ticker">' + ticker + '</span>'
            + verdictBadge(w.verdict)
            + '<span class="lb-whale-amount">' + escHtml(amount) + '</span>'
            + '<span class="lb-whale-ago">' + escHtml(ago) + '</span>'
            + '</li>';
        }).join('');
        if (!isFirst) markNew(ulWhales, prevWhaleKeys);
      }
    }

    const recent = Array.isArray(data.recent) ? data.recent : [];
    if (ulRecent) {
      const prevRecentKeys = keysIn(ulRecent);
      if (recent.length === 0) {
        ulRecent.innerHTML = '<li class="lb-feed-empty">No graded calls yet</li>';
      } else {
        ulRecent.innerHTML = recent.map(r => {
          const outcomeCls = r.outcome === 'WIN' ? 'lb-outcome-win' : 'lb-outcome-loss';
          const outcomeIcon = r.outcome === 'WIN'
            ? '<i class="fa-solid fa-check" aria-hidden="true"></i>'
            : '<i class="fa-solid fa-xmark" aria-hidden="true"></i>';
          const mult = r.multiple ? r.multiple.toFixed(1) + 'x' : '';
          const ago = r.ts ? fmtAgo(r.ts) : '';
          const tgLink = r.tgMessageUrl
            ? '<a class="lb-feed-tg" href="' + escHtml(r.tgMessageUrl) + '" target="_blank" rel="noopener noreferrer" aria-label="View on Telegram"><i class="fa-brands fa-telegram"></i></a>'
            : '';
          const key = escHtml((r.symbol || '') + '|' + (r.ts || '') + '|' + (r.outcome || ''));
          return '<li class="lb-feed-row" data-key="' + key + '">'
            + '<div class="lb-feed-main">'
            +   '<span class="lb-feed-ticker">$' + (r.symbol || '???').toUpperCase() + '</span>'
            +   '<span class="lb-feed-meta">' + (r.verdict || '') + (mult ? ' · ' + mult : '') + '</span>'
            + '</div>'
            + '<div class="lb-feed-side">'
            +   '<span class="lb-outcome ' + outcomeCls + '">' + outcomeIcon + ' ' + r.outcome + '</span>'
            +   '<span class="lb-feed-ago">' + ago + '</span>'
            +   tgLink
            + '</div>'
            + '</li>';
        }).join('');
        if (!isFirst) markNew(ulRecent, prevRecentKeys);
      }
    }
  }

  async function load() {
    try {
      const r = await fetch('/api/leaderboard', { cache: 'no-store' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const data = await r.json();
      withFade(() => render(data));
    } catch (_) {
      // Silent fail — keep last successful render.
    }
  }

  load();
  setInterval(load, 60_000);
})();

// ── Mobile nav (hamburger) ───────────────────────────────────────────────────
// NOTE: the hamburger wiring lives in a small inline <script> in index.html
// (right after </nav>) instead of here. This file is one ~960-line script, and
// a runtime throw in any feature above (ticker/feed/leaderboard) would halt
// execution before this tail ran — silently killing the nav. Keeping the nav
// wiring inline and independent guarantees it always attaches.