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
    const res = await fetch('/api/auth/verify', { credentials: 'same-origin' });
    if (res.ok) {
      const data = await res.json();
      if (data && data.authenticated) {
        isAuthenticated = true;
      }
    }
  } catch (_) {}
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
  const password = passwordInput.value.trim();
  const action = activePanel.dataset.panel === 'signup' ? 'signup' : 'signin';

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


const feedData = [
  { name:'$FROG',   emoji:'🐸', chain:'Solana', age:'2m', liq:'$120K', vol:'$1.4M',  sm:12, score:92, cls:'s-high' },
  { name:'$DOGRUG', emoji:'🐶', chain:'Solana', age:'5m', liq:'$98K',  vol:'$780K',  sm:8,  score:88, cls:'s-high' },
  { name:'$WIFAI',  emoji:'🤖', chain:'Solana', age:'4m', liq:'$112K', vol:'$920K',  sm:10, score:80, cls:'s-med'  },
  { name:'$BONK',   emoji:'🟡', chain:'Solana', age:'6m', liq:'$340K', vol:'$4.2M',  sm:34, score:91, cls:'s-high' },
  { name:'$MYRO',   emoji:'🐕', chain:'Solana', age:'3m', liq:'$88K',  vol:'$670K',  sm:7,  score:78, cls:'s-med'  },
];


document.getElementById('af-rows').innerHTML = feedData.map(t => `
  <div class="feed-row">
    <div class="coin-name">
      <span class="coin-avatar">${t.emoji}</span>${t.name}
    </div>
    <div class="chain-cell">
      <img src="https://cryptologos.cc/logos/solana-sol-logo.png" alt="Solana" class="chain-logo" />
      ${t.chain}
    </div>
    <div class="age">${t.age}</div>
    <div class="liq">${t.liq}</div>
    <div class="vol">${t.vol}</div>
    <div class="sm">${t.sm}</div>
    <div><span class="score-pill ${t.cls}">${t.score}</span></div>
  </div>
`).join('');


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


const quotes = [
  { q: '"Caught two 20x plays before CT started talking about them."', h: '@cryptoviking' },
  { q: '"Alpha Degen spotted $FROG 12 minutes before it 30x\'d. Insane."', h: '@moonbagger99' },
  { q: '"Best smart money tracker I\'ve ever used. Changed my trading."', h: '@degengod' },
];
let qIdx = 0;
function goQuote(i) {
  qIdx = i;
  document.getElementById('test-quote').textContent = quotes[i].q;
  document.getElementById('test-handle').textContent = quotes[i].h;
  document.querySelectorAll('.test-dot').forEach((d, idx) => d.classList.toggle('active', idx === i));
}
setInterval(() => goQuote((qIdx + 1) % quotes.length), 4500);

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