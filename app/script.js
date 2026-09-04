let fetchedTokens = [];
// Track when each token id was first seen, to compute arrival rate (Ø/MIN)
const tokensFirstSeen = new Map();

// ── Nav search state ───────────────────────────────────────────────────────
let searchQuery = '';            // lowercased, trimmed
let searchResultToken = null;    // single token fetched via /api/token-lookup
let searchLookupState = 'idle';  // 'idle' | 'looking-up' | 'not-found'
let searchInFlight = null;       // AbortController for the latest lookup
let searchDebounceTimer = null;  // setTimeout handle

// Detect a contract address (Solana base58 32-44, EVM 0x40, TON EQ/UQ/raw 0:)
function looksLikeContractAddress(q) {
    if (!q) return null;
    const eth = q.match(/\b(0x[a-fA-F0-9]{40})\b/);
    if (eth) return eth[1];
    const tonF = q.match(/\b([EU]Q[A-Za-z0-9_-]{46})\b/);
    if (tonF) return tonF[1];
    const tonR = q.match(/\b(0:[a-fA-F0-9]{64})\b/);
    if (tonR) return tonR[1];
    const sol = q.match(/\b([1-9A-HJ-NP-Za-km-z]{32,44})\b/);
    if (sol) return sol[1];
    return null;
}

function applySearchFilter(items) {
    if (!searchQuery) return items;
    const q = searchQuery;
    return items.filter(it => {
        if (!it) return false;
        const fields = [it.name, it.symbol, it.baseSymbol, it.baseTokenAddress, it.pairAddress];
        return fields.some(f => f && String(f).toLowerCase().includes(q));
    });
}

// ── Auth gate: verify session, surface user, wire logout ─────────────────────
// Both auth flows (email/password and Google OAuth) end up with the same
// session cookie, so a single /api/auth/verify check is all we need here.
const GOOGLE_USER_KEY = 'google:user';

(async function authGate() {
    // Three outcomes, deliberately distinct:
    //   { email }  — signed in
    //   null       — definitely NOT signed in (401) → bounce to landing
    //   'unknown'  — couldn't check (503 / network) → do NOT bounce. A dropped
    //                DB connection used to answer 401-ish here and eject a
    //                signed-in user mid-session; retrying once is enough to ride
    //                out a pooled-connection reap.
    async function checkCookieSession(retry = true) {
        try {
            const r = await fetch('/api/auth/verify', { credentials: 'include' });
            if (r.status === 401) return null;
            if (!r.ok) {
                if (retry) {
                    await new Promise(res => setTimeout(res, 1200));
                    return checkCookieSession(false);
                }
                return 'unknown';
            }
            const j = await r.json();
            if (!j || !j.authenticated) return null;
            return { email: j.email || '' };
        } catch {
            if (retry) {
                await new Promise(res => setTimeout(res, 1200));
                return checkCookieSession(false);
            }
            return 'unknown';
        }
    }

    const user = await checkCookieSession();
    if (user === null) { window.location.href = '/'; return; }
    if (user === 'unknown') {
        // Stay put and let the page load. If the session really is dead, the
        // first authed API call will 401 and the user can sign in again — far
        // better than a redirect loop while the backend is briefly unreachable.
        console.warn('[auth] could not verify session — continuing without redirect');
        return;
    }

    const pill = document.getElementById('userPill');
    const emailEl = document.getElementById('userPillEmail');
    if (pill && emailEl) {
        emailEl.textContent = user.email;
        pill.hidden = false;
    }
})();

document.getElementById('logoutBtn')?.addEventListener('click', async () => {
    try {
        await fetch('/api/auth/signout', { method: 'POST', credentials: 'include' });
    } catch (_) {}
    try { localStorage.removeItem(GOOGLE_USER_KEY); } catch (_) {}
    window.location.href = '/';
});

// ── User pill popup menu ──────────────────────────────────────────────────────
(function () {
    const pill    = document.getElementById('userPill');
    const trigger = document.getElementById('userPillTrigger');
    const menu    = document.getElementById('userPillMenu');
    if (!trigger || !menu || !pill) return;

    function openMenu()  { menu.hidden = false; pill.classList.add('open'); }
    function closeMenu() { menu.hidden = true;  pill.classList.remove('open'); }

    trigger.addEventListener('click', e => {
        e.stopPropagation();
        menu.hidden ? openMenu() : closeMenu();
    });

    document.addEventListener('click', e => {
        if (!pill.contains(e.target)) closeMenu();
    });
})();

const toggleTwitter = document.getElementById('toggleTwitter');
const toggleTelegram = document.getElementById('toggleTelegram');
const toggleWebsite = document.getElementById('toggleWebsite');
const toggleNew = document.getElementById('toggleNew');
const toggleHideSpam = document.getElementById('toggleHideSpam');

function getSidebarFilters() {
    return {
        requireTwitter: toggleTwitter?.checked === true,
        requireTelegram: toggleTelegram?.checked === true,
        requireWebsite: toggleWebsite?.checked === true,
        onlyNew: toggleNew?.checked === true,
        hideSpam: toggleHideSpam?.checked === true,
    };
}

function applySidebarFilters(items) {
    if (!Array.isArray(items)) return [];
    const filters = getSidebarFilters();

    return items.filter(item => {
        if (!item || typeof item !== 'object') return false;
        if (filters.requireTwitter && !item.twitter) return false;
        if (filters.requireTelegram && !item.telegram) return false;
        if (filters.requireWebsite && !item.website) return false;
        if (filters.onlyNew && (item.ageMinutes == null || item.ageMinutes > 5)) return false;
        if (filters.hideSpam && (item.rugRisk === 'EXTREME' || (typeof item.score === 'number' && item.score < 30))) return false;
        return true;
    });
}

function tokenKey(item) {
    return item?.id || item?.contract || item?.pairAddress || item?.baseTokenAddress || item?.symbol || null;
}

function recordTokenArrivals(items) {
    if (!Array.isArray(items)) return;
    const now = Date.now();
    items.forEach(it => {
        const k = tokenKey(it);
        if (k && !tokensFirstSeen.has(k)) tokensFirstSeen.set(k, now);
    });
    // Trim entries older than 10 minutes so the map doesn't grow forever
    const cutoff = now - 10 * 60 * 1000;
    for (const [k, ts] of tokensFirstSeen) {
        if (ts < cutoff) tokensFirstSeen.delete(k);
    }
}

function updateSidebarStats(visibleItems) {
    const items = Array.isArray(visibleItems) ? visibleItems : [];
    const totalEls  = document.querySelectorAll('[data-stat="total"]');
    const highEls   = document.querySelectorAll('[data-stat="high"]');
    const perMinEls = document.querySelectorAll('[data-stat="per-min"]');
    const setText = (els, v) => els.forEach(el => el.textContent = v);

    setText(totalEls, items.length);

    const high = items.filter(t => {
        const lvl = String(t.convictionLevel || '').toUpperCase();
        const score = Number(t.score || 0);
        return lvl === 'HIGH' || lvl === 'ULTRA HIGH' || lvl === 'STRONG' || score >= 65;
    }).length;
    setText(highEls, high);

    // arrivals seen in the last 5 minutes / 5 = per-minute rate
    const windowMs = 5 * 60 * 1000;
    const cutoff = Date.now() - windowMs;
    let arrivals = 0;
    for (const ts of tokensFirstSeen.values()) {
        if (ts >= cutoff) arrivals++;
    }
    const perMin = arrivals / 5;
    setText(perMinEls, perMin >= 10 ? Math.round(perMin) : perMin.toFixed(1).replace(/\.0$/, ''));
}

function applyFiltersAndRender() {
    // Search result from /api/token-lookup takes precedence — single card
    if (searchResultToken) {
        renderTokens([searchResultToken]);
        updateSidebarStats([searchResultToken]);
        return;
    }

    // Looking up a remote CA — show a placeholder card
    if (searchLookupState === 'looking-up') {
        renderSearchStatus('Looking up on DexScreener…');
        updateSidebarStats([]);
        return;
    }

    // Remote CA lookup returned no pairs
    if (searchLookupState === 'not-found') {
        renderSearchStatus(`No pairs found for "${searchQuery}".`);
        updateSidebarStats([]);
        return;
    }

    const sidebarFiltered = applySidebarFilters(fetchedTokens);
    const searchFiltered = applySearchFilter(sidebarFiltered);

    if (searchQuery && searchFiltered.length === 0) {
        renderSearchStatus(`No tokens match "${searchQuery}" in current view.`);
        updateSidebarStats([]);
        return;
    }

    // Bump JUST_ACTIVATED tokens to the top — these are the actual fresh-signal
    // events worth seeing first. Stable for everything else.
    const sorted = [...searchFiltered].sort((a, b) => (b.justActivated ? 1 : 0) - (a.justActivated ? 1 : 0));

    renderTokens(sorted);
    updateSidebarStats(sorted);
}

function renderSearchStatus(message) {
    const main = document.querySelector('.main-content');
    if (!main) return;
    main.innerHTML = `
        <div class="search-status">
            <div class="search-status-inner">${message}</div>
        </div>
    `;
}

function bindSidebarFilters() {
    [toggleTwitter, toggleTelegram, toggleWebsite, toggleNew, toggleHideSpam].forEach(input => {
        if (!input) return;
        input.addEventListener('change', () => {
            applyFiltersAndRender();
        });
    });
}

// SIDEBAR TOGGLE SCRIPT

const menuBtn = document.getElementById("menuBtn");
const sidebar = document.getElementById("sidebar");
const sidebarOverlay = document.getElementById("sidebarOverlay");

function openSidebar() {
    sidebar.classList.add("active");
    if (sidebarOverlay) sidebarOverlay.classList.add("active");
}

function closeSidebar() {
    sidebar.classList.remove("active");
    if (sidebarOverlay) sidebarOverlay.classList.remove("active");
}

menuBtn.addEventListener("click", () => {
    if (sidebar.classList.contains("active")) {
        closeSidebar();
    } else {
        openSidebar();
    }
});

// Close sidebar when clicking on overlay
if (sidebarOverlay) {
    sidebarOverlay.addEventListener("click", closeSidebar);
}

// MOBILE NAVBAR SEARCH TOGGLE (YouTube-style)
const navbarEl = document.getElementById("navbar");
const navSearchBtn = document.getElementById("navMobileSearchBtn");
const navSearchBack = document.getElementById("navMobileBack");
const navSearchInput = document.getElementById("navSearchInput");

function openNavSearch() {
    if (!navbarEl) return;
    navbarEl.classList.add("search-active");
    // wait for the 200ms opacity/transform transition to start, then focus
    setTimeout(() => navSearchInput && navSearchInput.focus(), 60);
}

function closeNavSearch() {
    if (!navbarEl) return;
    navbarEl.classList.remove("search-active");
    if (navSearchInput) navSearchInput.blur();
}

if (navSearchBtn)  navSearchBtn.addEventListener("click", openNavSearch);
if (navSearchBack) navSearchBack.addEventListener("click", closeNavSearch);
document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && navbarEl && navbarEl.classList.contains("search-active")) {
        closeNavSearch();
    }
});

// ── Search bar: live filter + CA lookup ─────────────────────────────────────
function clearSearchState() {
    searchQuery = '';
    searchResultToken = null;
    searchLookupState = 'idle';
    if (searchInFlight) { try { searchInFlight.abort(); } catch (_) {} searchInFlight = null; }
}

function runRemoteCaLookup(address) {
    if (searchInFlight) { try { searchInFlight.abort(); } catch (_) {} }
    const ac = new AbortController();
    searchInFlight = ac;
    searchLookupState = 'looking-up';
    applyFiltersAndRender();

    fetch(`/api/token-lookup?ca=${encodeURIComponent(address)}`, { signal: ac.signal })
        .then(r => r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status)))
        .then(j => {
            if (ac.signal.aborted) return;
            if (j && j.ok && j.found && j.item) {
                searchResultToken = j.item;
                searchLookupState = 'idle';
            } else {
                searchResultToken = null;
                searchLookupState = 'not-found';
            }
            applyFiltersAndRender();
        })
        .catch(err => {
            if (err.name === 'AbortError') return;
            console.warn('token-lookup failed', err);
            searchResultToken = null;
            searchLookupState = 'not-found';
            applyFiltersAndRender();
        });
}

function handleSearchInput(immediate = false) {
    const raw = (navSearchInput?.value || '').trim();
    const q = raw.toLowerCase();

    // No query → clear everything, restore grid
    if (!q) {
        clearSearchState();
        applyFiltersAndRender();
        return;
    }

    // Update query, clear any stale single-token result
    searchQuery = q;
    searchResultToken = null;
    searchLookupState = 'idle';
    if (searchInFlight) { try { searchInFlight.abort(); } catch (_) {} searchInFlight = null; }

    // First pass: local filter
    applyFiltersAndRender();

    // If query is a CA and local filter found nothing, hit the backend
    const ca = looksLikeContractAddress(raw);
    if (ca) {
        const localHit = applySearchFilter(applySidebarFilters(fetchedTokens));
        if (localHit.length === 0) {
            runRemoteCaLookup(ca);
        }
    }
}

if (navSearchInput) {
    navSearchInput.addEventListener('input', () => {
        if (searchDebounceTimer) clearTimeout(searchDebounceTimer);
        searchDebounceTimer = setTimeout(() => handleSearchInput(false), 150);
    });
    navSearchInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            if (searchDebounceTimer) clearTimeout(searchDebounceTimer);
            handleSearchInput(true);
        } else if (e.key === 'Escape') {
            navSearchInput.value = '';
            if (searchDebounceTimer) clearTimeout(searchDebounceTimer);
            clearSearchState();
            applyFiltersAndRender();
        }
    });
}

// AUTO-REFRESH FUNCTIONALITY
let autoRefreshInterval = null;
let countdownInterval = null;
let isPaused = false;
let secondsUntilRefresh = 30;
const REFRESH_INTERVAL = 30000; // 30 seconds

function updateRefreshTimer() {
    const timerEl = document.querySelector('.refresh-timer');
    if (timerEl) {
        if (isPaused) {
            timerEl.textContent = 'Paused';
            timerEl.style.color = 'var(--text-muted)';
        } else {
            timerEl.textContent = `Next refresh: ${secondsUntilRefresh}s`;
            timerEl.style.color = secondsUntilRefresh <= 5 ? 'var(--green-primary)' : 'var(--text-muted)';
        }
    }
}

function startCountdown() {
    if (countdownInterval) return;
    
    secondsUntilRefresh = 30;
    countdownInterval = setInterval(() => {
        if (!isPaused) {
            secondsUntilRefresh--;
            if (secondsUntilRefresh < 0) {
                secondsUntilRefresh = 30;
            }
            updateRefreshTimer();
        }
    }, 1000);
}

function startAutoRefresh() {
    if (autoRefreshInterval) return; // Already running
    
    autoRefreshInterval = setInterval(() => {
        if (!isPaused) {
            const active = (function(){ try{ return localStorage.getItem('alpha_data_source') || 'dex'; }catch(e){return 'dex';} })();
            // Skip auto-refresh for X Job Scanner — X rate limits are strict; user refreshes manually.
            if (active === 'xjob') return;
            console.log('Auto-refreshing tokens from:', active);
            secondsUntilRefresh = 30; // Reset countdown
            fetchTokens(active, true); // true = silent refresh (no loading spinner)
        }
    }, REFRESH_INTERVAL);
    
    startCountdown();
    console.log('Auto-refresh started (every 30s)');
}

function stopAutoRefresh() {
    if (autoRefreshInterval) {
        clearInterval(autoRefreshInterval);
        autoRefreshInterval = null;
    }
    if (countdownInterval) {
        clearInterval(countdownInterval);
        countdownInterval = null;
    }
    console.log('Auto-refresh stopped');
}

// PAUSE/RESUME — single source of truth for desktop button + mobile filter sheet
function setPaused(next) {
    isPaused = !!next;
    const pauseBtn = document.querySelector('.pause-resume-btn');
    if (pauseBtn) {
        pauseBtn.textContent = isPaused ? 'Resume' : 'Pause';
        pauseBtn.style.background = isPaused ? 'var(--green-dark)' : 'var(--button-bg)';
        pauseBtn.style.color = isPaused ? 'var(--green-primary)' : 'var(--text-secondary)';
    }
    // Keep the filter-sheet toggle in sync (mobile has no desktop Pause button)
    const fsPause = document.getElementById('fsTogglePause');
    if (fsPause && fsPause.checked !== isPaused) fsPause.checked = isPaused;
    try { updateRefreshTimer(); } catch (_) {}
    console.log(isPaused ? 'Paused auto-refresh' : 'Resumed auto-refresh');
}

const pauseBtn = document.querySelector('.pause-resume-btn');
if (pauseBtn) {
    pauseBtn.addEventListener('click', () => setPaused(!isPaused));
}

// DATA SOURCE SWITCHING (pump.fun <-> DexScreener <-> X Job Scanner)
const pumpBtn = document.querySelector('.pump-btn');
const dexBtn = document.querySelector('.dex-btn');
const xjobBtn = document.querySelector('.xjob-btn');

/** Human labels for each feed — used by mobile feed strip + logo subtitle. */
const SOURCE_UI = {
    pump: {
        title: 'Pump.fun',
        short: 'Pump.fun · Live',
        desc: 'Fresh launches · 0–60s window',
        icon: 'fa-solid fa-rocket',
        hint: 'Pump.fun shows brand-new memecoins as they launch. Scores can be thin early — wait for real volume before apeing.',
    },
    dex: {
        title: 'DexScreener',
        short: 'DexScreener · Live',
        desc: 'Live pairs · AI-scored',
        icon: 'fa-solid fa-chart-line',
        hint: 'DexScreener is the live pair feed with AI conviction scores. Tap any card for chart + full AI grade. Green score = higher conviction.',
    },
    xjob: {
        title: 'Job Scanner',
        short: 'Jobs · Live',
        desc: 'Web3 gigs · X · LinkedIn',
        icon: 'fa-solid fa-briefcase',
        hint: 'Job Scanner finds web3 roles and shill/mod gigs. Set your skills in Filters so Alpha AI can draft tailored pitches.',
    },
};

function updateFeedChrome(src) {
    const ui = SOURCE_UI[src] || SOURCE_UI.dex;

    const pillTitle = document.getElementById('feedStripTitle');
    const pillDesc = document.getElementById('feedStripDesc');
    const pill = document.getElementById('feedStripPill');
    if (pillTitle) pillTitle.textContent = ui.title;
    if (pillDesc) pillDesc.textContent = ui.desc;
    if (pill) {
        const icon = pill.querySelector('i');
        if (icon) icon.className = ui.icon;
        pill.dataset.source = src;
    }

    document.querySelectorAll('[data-source-label]').forEach((el) => {
        el.textContent = ui.short;
    });

    // Body class lets CSS tint the feed strip per mode
    document.body.classList.remove('src-pump', 'src-dex', 'src-xjob');
    document.body.classList.add('src-' + src);
}

function applySourceActive(src){
    if(pumpBtn) pumpBtn.classList.toggle('active', src === 'pump');
    if(dexBtn) dexBtn.classList.toggle('active', src === 'dex');
    if(xjobBtn) xjobBtn.classList.toggle('active', src === 'xjob');
    try { localStorage.setItem('alpha_data_source', src); } catch(e) {}
    try { updateFeedChrome(src); } catch (_) {}
    // notify other parts of the app
    window.dispatchEvent(new CustomEvent('alpha:sourceChanged', { detail: { source: src } }));
}

function fetchTokens(src, silent = false) {
    if (src === 'xjob') { fetchJobs(silent); return; }
    if (!silent) {
        // Show loading state
        const main = document.querySelector('.main-content');
        if(main) {
            main.innerHTML = `
                <div class="loading-container">
                    <div class="loading-spinner"></div>
                    <div>Loading ${src === 'dex' ? 'DexScreener' : 'Pump.fun'} tokens...</div>
                </div>
            `;
        }
    }
    
    // Fetch latest from backend, ask for a preview of items, then render
    fetch(`/api/fetch-and-ingest?source=${encodeURIComponent(src)}&preview=1&limit=30`)
        .then(r => {
            if (!r.ok) {
                throw new Error(`HTTP ${r.status}: ${r.statusText}`);
            }
            return r.json();
        })
        .then(j => {
            console.log('fetch-and-ingest result', j);
            if (j.error) {
                showError(j.error, j.message || j.details);
            } else if (j && Array.isArray(j.items) && j.items.length > 0) {
                fetchedTokens = j.items;
                recordTokenArrivals(j.items);
                // Don't clobber a single CA-lookup result the user is currently viewing
                if (!searchResultToken) applyFiltersAndRender();
            } else {
                fetchedTokens = [];
                if (!searchResultToken) applyFiltersAndRender();
                showError('No tokens found', `Fetched ${j.fetchedCount || 0} items but none had valid data. Try again in a moment.`);
            }
        })
        .catch(err => {
            console.error('fetch-and-ingest failed', err);
            if (!silent) {
                showError('Failed to fetch tokens', err.message);
            }
        });
}

function setSource(src){
    applySourceActive(src);
    console.log('Data source set to', src);
    fetchTokens(src, false);
}

function showError(title, details) {
    const main = document.querySelector('.main-content');
    if(!main) return;

    const safeDetails = String(details || '');
    const isPumpfunError = title.includes('Pump.fun') || safeDetails.includes('pumpportal') || safeDetails.includes('PUMPPORTAL');
    
    main.innerHTML = `
        <div class="error-container">
            <div class="error-icon"><i class="fa-solid fa-triangle-exclamation"></i></div>
            <div class="error-title">${title}</div>
            <div class="error-details">${safeDetails}</div>
            ${isPumpfunError ? `
                <div style="margin-top: 24px; padding: 20px; background: var(--bg-input); border-radius: 12px; text-align: left; max-width: 600px; margin-left: auto; margin-right: auto; border: 1px solid var(--border-light);">
                    <div style="font-weight: 700; margin-bottom: 12px; color: var(--green-primary); font-size: 1.1rem;">🚀 Set Up Pump.fun API</div>
                    <div style="font-size: 0.95rem; line-height: 1.8; color: var(--text-secondary);">
                        <div style="margin-bottom: 16px;">
                            <strong style="color: var(--text-main);">Quick Setup (2 minutes):</strong>
                        </div>
                        <ol style="margin: 0; padding-left: 24px; color: var(--text-secondary);">
                            <li style="margin-bottom: 8px;">Get free API key from <a href="https://pumpportal.fun/" target="_blank" style="color: var(--green-primary); text-decoration: none; font-weight: 600;">pumpportal.fun →</a></li>
                            <li style="margin-bottom: 8px;">Create <code style="background: var(--bg-card); padding: 2px 6px; border-radius: 4px; color: var(--green-primary);">backend/.env</code> file</li>
                            <li style="margin-bottom: 8px;">Add: <code style="background: var(--bg-card); padding: 2px 6px; border-radius: 4px; color: var(--green-primary);">PUMPPORTAL_API_KEY=your_key</code></li>
                            <li>Restart server: <code style="background: var(--bg-card); padding: 2px 6px; border-radius: 4px; color: var(--green-primary);">npm run dev</code></li>
                        </ol>
                        <div style="margin-top: 16px; padding-top: 16px; border-top: 1px solid var(--border-color);">
                            <strong style="color: var(--text-main);">Or use DexScreener:</strong><br>
                            <span style="color: var(--text-muted);">Click the "DexScreener" button for tokens without API setup</span>
                        </div>
                    </div>
                </div>
            ` : ''}
        </div>
    `;
}

if(pumpBtn) pumpBtn.addEventListener('click', () => setSource('pump'));
if(dexBtn) dexBtn.addEventListener('click', () => setSource('dex'));
if(xjobBtn) xjobBtn.addEventListener('click', () => setSource('xjob'));

// initialize from storage (default to dex since it works out of the box)
const saved = (function(){ try{ return localStorage.getItem('alpha_data_source'); }catch(e){return null;} })();
applySourceActive(saved || 'dex');
bindSidebarFilters();
updateSidebarStats([]); // paint initial zeros instead of stale hardcoded numbers

// Keep the Ø/MIN value ticking between fetches (the 5-min window keeps shifting)
setInterval(() => {
    const filtered = applySidebarFilters(fetchedTokens);
    updateSidebarStats(filtered);
}, 10000);

// Fetch initial tokens for active source on load
setTimeout(() => {
    const active = (function(){ try{ return localStorage.getItem('alpha_data_source') || 'dex'; }catch(e){return 'dex';} })();
    console.log('Fetching initial tokens from:', active);
    fetchTokens(active, false);
    
    // Start auto-refresh after initial load
    startAutoRefresh();
}, 400);

// Render mapped token items into main content area
function renderTokens(items){
    const main = document.querySelector('.main-content');
    if(!main) return;
    // Auto-refresh rebuilds the whole grid via innerHTML — keep the user's
    // scroll position so the feed doesn't jump back to the top every 30s.
    const savedScrollY = window.scrollY || window.pageYOffset || 0;
    main.innerHTML = '';
    const grid = document.createElement('div');
    grid.className = 'tokens-grid';

    items.forEach(it => {
        const card = document.createElement('div');
        card.className = 'token-card';

        // Header: left (image + title) | right (score badge)
        const header = document.createElement('div');
        header.className = 'token-header';

        const headerLeft = document.createElement('div');
        headerLeft.className = 'token-header-left';

        // Token image/logo - left side
        if(it.imageUrl) {
            const img = document.createElement('img');
            img.className = 'token-image';
            img.src = it.imageUrl;
            img.alt = it.name || it.symbol;

            // Better error handling for images
            img.onerror = function() {
                console.log('Image failed to load:', it.imageUrl);
                // Replace with placeholder
                const placeholder = document.createElement('div');
                placeholder.className = 'token-image';
                placeholder.style.background = 'linear-gradient(135deg, var(--green-dark), var(--button-bg))';
                placeholder.style.display = 'flex';
                placeholder.style.alignItems = 'center';
                placeholder.style.justifyContent = 'center';
                placeholder.style.fontSize = '1.2rem';
                placeholder.style.fontWeight = 'bold';
                placeholder.style.color = 'var(--green-primary)';
                placeholder.textContent = (it.symbol || '?').charAt(0).toUpperCase();
                this.parentNode.replaceChild(placeholder, this);
            };

            // Add loading state
            img.style.opacity = '0';
            img.onload = function() {
                this.style.transition = 'opacity 0.3s';
                this.style.opacity = '1';
            };

            headerLeft.appendChild(img);
        } else {
            // Placeholder for tokens without image
            const placeholder = document.createElement('div');
            placeholder.className = 'token-image';
            placeholder.style.background = 'linear-gradient(135deg, var(--green-dark), var(--button-bg))';
            placeholder.style.display = 'flex';
            placeholder.style.alignItems = 'center';
            placeholder.style.justifyContent = 'center';
            placeholder.style.fontSize = '1.2rem';
            placeholder.style.fontWeight = 'bold';
            placeholder.style.color = 'var(--green-primary)';
            placeholder.textContent = (it.symbol || '?').charAt(0).toUpperCase();
            headerLeft.appendChild(placeholder);
        }

        // Title section
        const title = document.createElement('div');
        title.className = 'token-title';

        const name = document.createElement('div');
        name.className = 'token-name';
        name.textContent = `${it.name || it.symbol || ''} ${it.baseSymbol ? '$' + it.baseSymbol : ''}`;
        title.appendChild(name);

        // Meta info: time + risk pill
        const meta = document.createElement('div');
        meta.className = 'token-meta';

        const timeInfo = `${it.pairCreatedAt ? timeAgoShort(it.pairCreatedAt) : 'New'} • ${it.pairAddress ? it.pairAddress.slice(0, 4) + '…' + it.pairAddress.slice(-4) : it.chainId || ''}`;

        const rugRisk = it.rugRisk || 'UNKNOWN';
        const rugRiskScore = it.rugRiskScore || 0;
        const riskKey = String(rugRisk).toLowerCase();
        const riskPillClass = ['low','minimal','medium','high','extreme'].includes(riskKey)
            ? `risk-pill risk-pill-${riskKey}`
            : 'risk-pill risk-pill-unknown';

        let metaHtml = `<span class="token-time">${timeInfo}</span>`
            + `<span class="${riskPillClass}" title="Rug Risk: ${rugRisk} (${rugRiskScore}/100)">${rugRisk}</span>`;
        if (it.justActivated) {
            metaHtml += `<span class="activated-badge" title="Got its first real trades this cycle">🔥 JUST ACTIVATED</span>`;
        }
        if (it.isNameCollision) {
            const n = Number(it.collisionCount) || 2;
            metaHtml += `<span class="collision-badge" title="${n} tokens in the feed share this name+ticker — verify the CA before copying">⚠ NAME REUSED — verify CA</span>`;
        }
        meta.innerHTML = metaHtml;
        title.appendChild(meta);

        headerLeft.appendChild(title);
        header.appendChild(headerLeft);

        // Score badge — wrap in .score-wrap so mobile can show "AI score" caption
        const scoreWrap = document.createElement('div');
        scoreWrap.className = 'score-wrap';
        if (it.convictionLevel === 'TOO_NEW') {
            const sb = document.createElement('div');
            sb.className = 'score-badge score-badge-too-new';
            sb.textContent = 'TOO NEW';
            sb.title = 'Not enough trading activity to score yet';
            scoreWrap.appendChild(sb);
            const cap = document.createElement('span');
            cap.className = 'score-caption';
            cap.textContent = 'wait for trades';
            scoreWrap.appendChild(cap);
        } else if (typeof it.score === 'number' && it.score > 0) {
            const sb = document.createElement('div');
            // Tint badge by conviction band so mobile users read score at a glance
            let band = 'mid';
            if (it.score >= 70) band = 'high';
            else if (it.score < 40) band = 'low';
            sb.className = 'score-badge score-band-' + band;
            sb.textContent = it.score;
            sb.title = `Conviction Score: ${it.score}/100`;
            scoreWrap.appendChild(sb);
            const cap = document.createElement('span');
            cap.className = 'score-caption';
            cap.textContent = 'AI score';
            scoreWrap.appendChild(cap);
        }
        if (scoreWrap.childNodes.length) header.appendChild(scoreWrap);

        card.appendChild(header);

        // Stats — explicit small-caps labels (VOL / MC / TXS)
        const stats = document.createElement('div');
        stats.className = 'token-stats';

        const txCount = it.txns && it.txns.h24 ? (it.txns.h24.buys + it.txns.h24.sells || 0) : 0;
        const volStr  = (it.volume24h !== null && it.volume24h !== undefined) ? '$' + formatNumber(it.volume24h) : '-';
        const mcStr   = (it.fdv !== null && it.fdv !== undefined) ? '$' + formatNumber(it.fdv) : '-';

        stats.innerHTML = `
            <span class="metric"><span class="metric-label">TXS</span><span class="metric-value">${txCount}</span></span>
            <span class="metric"><span class="metric-label">VOL</span><span class="metric-value">${volStr}</span></span>
            <span class="metric"><span class="metric-label">MC</span><span class="metric-value">${mcStr}</span></span>
        `;
        card.appendChild(stats);

        // Actions — only render social buttons that actually have a URL
        const actions = document.createElement('div');
        actions.className = 'token-actions';

        if (it.twitter) {
            const btn = document.createElement('a');
            btn.className = 'btn btn-sm';
            btn.innerHTML = '<i class="fa-brands fa-twitter"></i> Twitter';
            btn.href = it.twitter;
            btn.target = '_blank';
            btn.rel = 'noopener noreferrer';
            actions.appendChild(btn);
        }

        if (it.telegram) {
            const btn = document.createElement('a');
            btn.className = 'btn btn-sm';
            btn.innerHTML = '<i class="fa-brands fa-telegram"></i> Telegram';
            btn.href = it.telegram;
            btn.target = '_blank';
            btn.rel = 'noopener noreferrer';
            actions.appendChild(btn);
        }

        if (it.website) {
            const btn = document.createElement('a');
            btn.className = 'btn btn-sm';
            btn.innerHTML = '<i class="fa-solid fa-globe"></i> Website';
            btn.href = it.website;
            btn.target = '_blank';
            btn.rel = 'noopener noreferrer';
            actions.appendChild(btn);
        }

        // Copy CA button — always present; primary action on mobile
        const fullCa = it.baseTokenAddress || it.pairAddress || '';
        const btnCopy = document.createElement('button');
        btnCopy.className = 'btn btn-sm btn-copy-ca';
        btnCopy.dataset.ca = fullCa;
        btnCopy.innerHTML = '<i class="fa-solid fa-clipboard"></i> <span class="btn-label">Copy CA</span>';
        btnCopy.addEventListener('click', async () => {
            const ca = btnCopy.dataset.ca;
            if (!ca) return;
            try {
                if (navigator.clipboard && window.isSecureContext) {
                    await navigator.clipboard.writeText(ca);
                } else {
                    const ta = document.createElement('textarea');
                    ta.value = ca;
                    ta.style.position = 'fixed';
                    ta.style.opacity = '0';
                    document.body.appendChild(ta);
                    ta.select();
                    document.execCommand('copy');
                    document.body.removeChild(ta);
                }
                btnCopy.innerHTML = '<i class="fa-solid fa-check"></i> <span class="btn-label">Copied!</span>';
                btnCopy.classList.add('copied');
                setTimeout(() => {
                    btnCopy.innerHTML = '<i class="fa-solid fa-clipboard"></i> <span class="btn-label">Copy CA</span>';
                    btnCopy.classList.remove('copied');
                }, 2000);
            } catch (e) {
                console.error('Copy CA failed', e);
            }
        });
        actions.appendChild(btnCopy);

        card.appendChild(actions);

        // Mobile-friendly tap affordance (hidden on desktop via CSS)
        const tapHint = document.createElement('div');
        tapHint.className = 'token-tap-hint';
        tapHint.innerHTML = '<i class="fa-solid fa-chart-area" aria-hidden="true"></i> Tap for chart + AI grade';
        card.appendChild(tapHint);

        // Whole card opens the chart + AI-grade modal; taps on the card's own
        // buttons/links (socials, Copy CA) keep their behavior.
        card.classList.add('token-card-clickable');
        card.addEventListener('click', (e) => {
            if (e.target.closest('a, button')) return;
            openTokenModal({
                pair: it.pairAddress || '',
                ca: it.baseTokenAddress || '',
                sym: it.baseSymbol || it.symbol || '?',
                chain: it.chainId || 'solana',
            });
        });

        grid.appendChild(card);
    });

    main.appendChild(grid);
    // Restore after layout so scrollY isn't clamped against a still-empty page
    if (savedScrollY > 0) {
        requestAnimationFrame(() => {
            window.scrollTo(0, savedScrollY);
        });
    }
}

/* ═══ TOKEN MODAL — chart embed + AI grading ═══════════════════════════════
   Chart iframe (DexScreener embed) loads immediately and independently; the
   analysis pane reuses the EXISTING /api/ai pipeline — the same endpoint the
   AI chat's CA lookup calls — and renders the tldr levels parsed server-side
   by parseTldr (same parser the premium TG channel is graded with).
   Analyses are cached per-CA for the session so re-opening a card never
   re-burns one of the user's daily AI chats. */
const tokenModalEl = document.getElementById('tokenModal');
const tmChartEl = document.getElementById('tmChart');
const tmAnalysisEl = document.getElementById('tmAnalysis');
const tmTitleEl = document.getElementById('tokenModalTitle');
const tmAnalysisCache = new Map();   // ca -> rendered HTML
let tmAbort = null;                  // in-flight /api/ai fetch; aborted on close

function tmEscape(s) {
    return String(s == null ? '' : s)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
// Minimal markdown-lite: escape first, then **bold** + line breaks only.
function tmRenderSummary(text) {
    return tmEscape(text)
        .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
        .replace(/\r?\n/g, '<br>');
}
function tmFmtMc(n) {
    const v = Number(n);
    if (!Number.isFinite(v) || v <= 0) return '—';
    if (v >= 1e9) return '$' + (v / 1e9).toFixed(2) + 'B';
    if (v >= 1e6) return '$' + (v / 1e6).toFixed(2) + 'M';
    if (v >= 1e3) return '$' + (v / 1e3).toFixed(1) + 'K';
    return '$' + v.toFixed(0);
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

function tmUnavailable(msg) {
    return `
      <div class="tm-card-msg">
        <div class="tm-card-msg-title">📡 Analysis unavailable</div>
        <p>${tmEscape(msg || 'The AI grader didn’t respond in time. The live chart still works — close and reopen to retry.')}</p>
      </div>`;
}

// Honeypot warning — reuses the rug engine's own sell-side flags (rug-risk-engine.js
// §2). HONEYPOT_PATTERN = "all buys, zero sells" (strong, cannot exit);
// POSSIBLE_HONEYPOT / EXTREME_BUY_SKEW = suspicious sell restriction. We surface
// the engine's matching riskWarning verbatim rather than re-deriving the reason.
function tmHoneypotBanner(t) {
    const flags = Array.isArray(t.riskFlags) ? t.riskFlags : [];
    const warnings = Array.isArray(t.riskWarnings) ? t.riskWarnings : [];
    const strong = flags.includes('HONEYPOT_PATTERN');
    const maybe = flags.includes('POSSIBLE_HONEYPOT') || flags.includes('EXTREME_BUY_SKEW');
    if (!strong && !maybe) return '';
    // Pull the engine's own sentence for this flag family; fall back to a default.
    const reason = warnings.find(w => /honeypot|sell|exit|buy skew/i.test(w))
        || (strong ? 'All buys, zero sells detected — you may not be able to sell.'
                   : 'Near-zero sell activity — sells may be restricted.');
    const cls = strong ? 'tm-honeypot tm-honeypot-strong' : 'tm-honeypot tm-honeypot-maybe';
    const title = strong ? '🍯 HONEYPOT — DO NOT BUY' : '⚠️ POSSIBLE HONEYPOT';
    const tail = strong
        ? 'Buyers are trapped: you can buy but likely cannot sell. Avoid this token.'
        : 'Sells look restricted. Verify you can sell on DexScreener before buying.';
    return `
      <div class="${cls}" role="alert">
        <div class="tm-honeypot-title">${title}</div>
        <p>${tmEscape(reason)}</p>
        <p class="tm-honeypot-tail">${tail}</p>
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
    // A confirmed honeypot means "buy but can't sell" — showing buy-oriented
    // entry/target levels next to a DO NOT BUY banner is contradictory, so we
    // suppress the levels block entirely in that case (the banner says it all).
    const isHoneypot = Array.isArray(t.riskFlags) && t.riskFlags.includes('HONEYPOT_PATTERN');
    const rows = [
        ['ENTRY', tldr.entryMc ? tmFmtMc(tldr.entryMc) + ' MC' : '—'],
        ['TARGET', tldr.targetMc ? tmFmtMc(tldr.targetMc) + ' MC' : '—'],
        ['INVALIDATION', tldr.invalidationMc ? '&lt;' + tmFmtMc(tldr.invalidationMc) + ' MC' : '—'],
    ].map(([k, v]) => `<div class="tm-lvl"><span class="tm-lvl-k">${k}</span><span class="tm-lvl-v">${v}</span></div>`).join('');
    // When any level was filled from the current-MC fallback (rather than stated
    // by the AI), label it honestly instead of implying an exact AI target.
    const levelsNote = tldr.derived
        ? `<div class="tm-lvl-note">Estimated from current MC (2x target / −50% invalidation) — the AI gave a conditional entry.</div>`
        : '';
    return `
      ${tmHoneypotBanner(t)}
      <div class="tm-verdict">${tmEscape(verdict)}</div>
      <div class="tm-scores">
        <div class="tm-score ${convCls}"><span class="tm-score-n">${conviction != null ? conviction : '—'}</span><span class="tm-score-l">CONVICTION</span></div>
        <div class="tm-score ${rugCls}"><span class="tm-score-n">${rugScore != null ? rugScore : '—'}</span><span class="tm-score-l">RUG RISK</span></div>
      </div>
      ${isHoneypot ? '' : `<div class="tm-levels">${rows}</div>${levelsNote}`}
      <div class="tm-summary">${tmRenderSummary(data.summary || '')}</div>
      <div class="tm-note">Not financial advice. Same grading pipeline as the premium calls.</div>`;
}

async function tmFetchAnalysis(ca) {
    if (!ca) { tmAnalysisEl.innerHTML = tmUnavailable('No contract address on this token.'); return; }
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
        const data = await res.json().catch(() => null);
        if (res.status === 401) { tmAnalysisEl.innerHTML = tmUnavailable('Session expired — sign in again to run AI analysis.'); return; }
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

function openTokenModal({ pair, ca, sym, chain }) {
    if (!tokenModalEl) return;
    tmTitleEl.textContent = `$${sym || '?'}`;
    if (pair) {
        // Chart loads immediately, independent of the analysis fetch.
        const src = `https://dexscreener.com/${encodeURIComponent(chain || 'solana')}/${encodeURIComponent(pair)}?embed=1&loadChartSettings=0&trades=0&tabs=0&info=0&chartLeftToolbar=0&chartTheme=dark&theme=dark&chartStyle=0&chartType=usd&interval=15`;
        tmChartEl.innerHTML = `<iframe src="${src}" title="DexScreener chart" loading="eager" allow="clipboard-write"></iframe>`;
    } else {
        // Fresh pump.fun bonding-curve tokens aren't DEX-indexed yet — no pair,
        // no embeddable chart. The AI analysis still runs off the CA.
        tmChartEl.innerHTML = `<div class="tm-card-msg tm-chart-empty"><div class="tm-card-msg-title">⏳ No chart yet</div><p>Pre-graduation token — DexScreener hasn't indexed a pair. Chart appears once it graduates.</p></div>`;
    }
    tmFetchAnalysis(ca);
    tokenModalEl.classList.add('open');
    tokenModalEl.setAttribute('aria-hidden', 'false');
    document.body.classList.add('tm-lock');
}

function closeTokenModal() {
    if (!tokenModalEl) return;
    if (tmAbort) { try { tmAbort.abort(); } catch (_) {} tmAbort = null; }
    tmChartEl.innerHTML = '';    // tear the iframe down — stops the live stream
    tmAnalysisEl.innerHTML = '';
    tokenModalEl.classList.remove('open');
    tokenModalEl.setAttribute('aria-hidden', 'true');
    document.body.classList.remove('tm-lock');
}

if (tokenModalEl) {
    document.getElementById('tokenModalClose').addEventListener('click', closeTokenModal);
    tokenModalEl.addEventListener('click', (e) => { if (e.target === tokenModalEl) closeTokenModal(); });
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && tokenModalEl.classList.contains('open')) closeTokenModal();
    });
}

function formatNumber(n){ if(n === null || n === undefined) return '-'; return Number(n).toLocaleString(undefined, { maximumFractionDigits: 2 }); }
// Defensive: accepts ms OR seconds epoch (anything < 1e11 is treated as
// seconds and promoted). Returns 'New' on null/future/garbage rather than
// negative gibberish like "-1779828711669s ago".
function timeAgoShort(ts){
    if (ts == null) return 'New';
    const n = Number(ts);
    if (!Number.isFinite(n) || n <= 0) return 'New';
    const createdMs = n < 1e11 ? n * 1000 : n;
    const diffMs = Date.now() - createdMs;
    if (diffMs < 0) return 'New';
    const s = Math.floor(diffMs / 1000);
    if (s < 60)     return `${s}s ago`;
    if (s < 3600)   return `${Math.floor(s / 60)}m ago`;
    if (s < 86400)  return `${Math.floor(s / 3600)}h ago`;
    return `${Math.floor(s / 86400)}d ago`;
}

// Ai pop up script
const aiBot = document.getElementById("aiBot");
const aiPopup = document.getElementById("aiPopup");
const closeAi = document.getElementById("closeAi");

const sendAi = document.getElementById("sendAi");
const aiText = document.getElementById("aiText");
const aiBody = document.querySelector(".ai-body");

// ── AI PANEL OPEN / CLOSE ──────────────────────────────────────
function isAiDesktop() { return window.innerWidth > 1024; }

function openAiPanel() {
    // 1. Show panel
    aiPopup.classList.add("active");
    document.body.classList.add("ai-panel-open");
    // Mirror open state on the bottom-nav AI tab (mobile)
    document.getElementById("bottomNavAi")?.classList.add("active");

    // 2. Hide FAB (CSS handles it via body.ai-panel-open, JS is backup)
    aiBot.style.opacity = "0";
    aiBot.style.pointerEvents = "none";

    // 3. Tablet + mobile: add backdrop (desktop: overlay only, no layout shift)
    ensureAiBackdrop();
}

// Backdrop lives only on tablet/mobile widths. Split out so both openAiPanel
// and the resize handler can call it (fixes: shrinking desktop→mobile with the
// panel open used to leave it backdrop-less).
function ensureAiBackdrop() {
    if (isAiDesktop()) return;
    let bd = document.getElementById("aiBackdrop");
    if (!bd) {
        bd = document.createElement("div");
        bd.id = "aiBackdrop";
        bd.addEventListener("click", closeAiPanel);
        document.body.appendChild(bd);
    }
    bd.offsetHeight; // force reflow
    bd.classList.add("active");
}

function closeAiPanel() {
    // 1. Hide panel
    aiPopup.classList.remove("active");
    document.body.classList.remove("ai-panel-open");
    document.getElementById("bottomNavAi")?.classList.remove("active");

    // 2. Remove backdrop
    const bd = document.getElementById("aiBackdrop");
    if (bd) {
        bd.classList.remove("active");
        setTimeout(() => { if (bd.parentNode) bd.parentNode.removeChild(bd); }, 300);
    }

    // 3. Restore FAB after slide-out completes
    setTimeout(() => {
        aiBot.style.opacity = "";
        aiBot.style.pointerEvents = "";
    }, 310);
}

// Bind open/close
aiBot.addEventListener("click", openAiPanel);
closeAi.addEventListener("click", closeAiPanel);

// Re-evaluate on resize: drop backdrop on desktop, add it when shrinking to
// tablet/mobile with the panel open (previously one-directional).
window.addEventListener("resize", () => {
    if (!document.body.classList.contains("ai-panel-open")) return;
    if (isAiDesktop()) {
        const bd = document.getElementById("aiBackdrop");
        if (bd) { bd.classList.remove("active"); setTimeout(() => { if (bd.parentNode) bd.parentNode.removeChild(bd); }, 300); }
    } else {
        ensureAiBackdrop();
    }
});

// Escape closes the sheet — parity with the token modal.
document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && aiPopup.classList.contains("active")) closeAiPanel();
});

// ── Swipe-to-dismiss (mobile bottom sheet) ─────────────────────
// Pointer-drag on the sheet HEADER only (dragging inside the chat body must
// keep scrolling the messages). Drag >120px down or a fast flick closes;
// anything less snaps back.
(function aiSheetSwipe() {
    const header = aiPopup.querySelector(".ai-header") || aiPopup;
    let startY = null, lastY = 0, lastT = 0, velocity = 0;
    header.addEventListener("pointerdown", (e) => {
        if (window.innerWidth > 768 || !aiPopup.classList.contains("active")) return;
        startY = e.clientY; lastY = e.clientY; lastT = performance.now(); velocity = 0;
        aiPopup.style.transition = "none";
        header.setPointerCapture(e.pointerId);
    });
    header.addEventListener("pointermove", (e) => {
        if (startY === null) return;
        const dy = Math.max(0, e.clientY - startY);
        const now = performance.now();
        velocity = (e.clientY - lastY) / Math.max(1, now - lastT); // px/ms, +down
        lastY = e.clientY; lastT = now;
        aiPopup.style.transform = `translateY(${dy}px)`;
    });
    function endDrag(e) {
        if (startY === null) return;
        const dy = Math.max(0, e.clientY - startY);
        startY = null;
        aiPopup.style.transition = "";
        aiPopup.style.transform = "";
        if (dy > 120 || velocity > 0.5) closeAiPanel();
    }
    header.addEventListener("pointerup", endDrag);
    header.addEventListener("pointercancel", endDrag);
})();
// ── END AI PANEL OPEN / CLOSE ──────────────────────────────────

const conversationKey = 'alphaDegenChatHistory';
const conversation = loadConversationHistory();

const suggestionPrompts = [
    'Show me fresh Solana launches',
    'What has the best conviction right now?',
    'Explain the ALPHA framework',
    'How do I spot a honeypot?'
];

// Detect a contract address (Solana base58 or EVM 0x) in user text
function detectContractAddress(text) {
    const ethMatch = text.match(/\b(0x[a-fA-F0-9]{40})\b/);
    if (ethMatch) return ethMatch[1];
    // TON friendly form (48 chars, base64url, EQ/UQ prefix)
    const tonFriendlyMatch = text.match(/\b([EU]Q[A-Za-z0-9_-]{46})\b/);
    if (tonFriendlyMatch) return tonFriendlyMatch[1];
    // TON raw form (workchain:hash)
    const tonRawMatch = text.match(/\b(0:[a-fA-F0-9]{64})\b/);
    if (tonRawMatch) return tonRawMatch[1];
    const solMatch = text.match(/\b([1-9A-HJ-NP-Za-km-z]{32,44})\b/);
    if (solMatch) return solMatch[1];
    return null;
}

function loadConversationHistory() {
    try {
        const stored = localStorage.getItem(conversationKey);
        if (!stored) return [];
        return JSON.parse(stored).slice(-20);
    } catch (err) {
        return [];
    }
}

function saveConversationHistory() {
    try {
        localStorage.setItem(conversationKey, JSON.stringify(conversation.slice(-20)));
    } catch (err) {
        console.warn('Unable to save chat history', err);
    }
}

function escapeHtml(text) {
    return String(text || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function markdownToHtml(text) {
    let html = escapeHtml(text);
    // Markdown links [label](https://…) → anchor. Runs before bold/italic so the
    // URL's contents aren't mangled. Only http(s) URLs are linkified. This is what
    // makes KOL mentions in token analyses clickable through to the actual post.
    html = html.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
        '<a href="$2" target="_blank" rel="noopener" class="ai-inline-link">$1</a>');
    html = html.replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>');
    html = html.replace(/\*(.*?)\*/g, '<em>$1</em>');
    html = html.replace(/`([^`]+)`/g, '<code>$1</code>');
    html = html.replace(/\n/g, '<br>');
    return html;
}

function createChatBubble(role, text = '') {
    const bubble = document.createElement('div');
    bubble.className = 'chat-bubble';
    bubble.classList.add(role === 'user' ? 'user-message' : 'ai-message');
    if (role === 'assistant') bubble.classList.add('assistant-message');
    bubble.innerHTML = text ? markdownToHtml(text) : '';
    return bubble;
}

function appendMessage(role, text, extras = {}) {
    const bubble = createChatBubble(role, text);

    // Hide empty state when first message is sent
    const emptyState = aiBody.querySelector('.ai-empty-state');
    if (emptyState) {
        emptyState.classList.add('hidden');
    }

    aiBody.appendChild(bubble);
    scrollChatToBottom(true);
    conversation.push({ role, text, timestamp: Date.now(), ...extras });
    saveConversationHistory();
    renderSuggestionChips();
    return bubble;
}

// Daily-limit padlock — shown when /api/ai returns daily_limit_exceeded.
// The lock deep-links to the upgrade plans (billing section of settings).
// Deliberately NOT saved to chat history so it doesn't replay on reload.
function appendLimitLockMessage(err) {
    const emptyState = aiBody.querySelector('.ai-empty-state');
    if (emptyState) emptyState.classList.add('hidden');

    const bubble = document.createElement('div');
    bubble.className = 'chat-bubble ai-message assistant-message ai-limit-lock';
    const limitLabel = err.limit ? `all ${err.limit} of your daily AI chats` : 'your daily AI chats';
    bubble.innerHTML = `
        <a href="/settings#billing" class="ai-lock-icon" title="Upgrade your plan" aria-label="Upgrade your plan">
            <i class="fa-solid fa-lock"></i>
        </a>
        <div class="ai-lock-text">
            You've used ${limitLabel} for today.
            Tap the padlock to upgrade your plan — or come back tomorrow.
        </div>`;
    aiBody.appendChild(bubble);
    scrollChatToBottom(true);
    return bubble;
}

function createTokenCard(token) {
    const card = document.createElement('div');
    card.className = 'ai-token-card';

    const title = escapeHtml(token.name || 'Unknown');
    const symbol = escapeHtml(token.symbol || '??');
    const chain = escapeHtml(token.chain || 'unknown').toUpperCase();
    const price = token.priceUsd != null ? `$${Number(token.priceUsd).toLocaleString(undefined, { maximumFractionDigits: 6 })}` : 'N/A';
    const volume = token.volume24h != null ? `$${Number(token.volume24h).toLocaleString()}` : 'N/A';
    const liquidity = token.liquidityUsd != null ? `$${Number(token.liquidityUsd).toLocaleString()}` : 'N/A';
    const marketCap = token.marketCap != null ? `$${Number(token.marketCap).toLocaleString()}` : 'N/A';
    const age = token.ageMinutes != null ? `${Number(token.ageMinutes).toLocaleString()}m` : 'N/A';
    const txCount = token.txCount != null ? Number(token.txCount).toLocaleString() : 'N/A';
    const buySellRatio = token.buySellRatio != null ? Number(token.buySellRatio).toFixed(2) : 'N/A';
    
    // Conviction score and level
    const score = token.score != null ? `${token.score}` : 'N/A';
    const convictionLevel = escapeHtml(token.convictionLevel || 'UNKNOWN');
    
    // Rug risk
    const rugRisk = escapeHtml(token.rugRisk || 'UNKNOWN');
    const rugRiskScore = token.rugRiskScore != null ? `${token.rugRiskScore}` : 'N/A';
    
    // Risk color coding
    let riskColor = '#ff9800';
    if (rugRisk === 'EXTREME') riskColor = '#f44336';
    else if (rugRisk === 'HIGH') riskColor = '#ff5722';
    else if (rugRisk === 'MEDIUM') riskColor = '#ff9800';
    else if (rugRisk === 'LOW') riskColor = '#4caf50';
    else if (rugRisk === 'MINIMAL') riskColor = '#00e676';
    
    // Conviction color coding
    let convictionColor = '#4caf50';
    if (convictionLevel === 'HIGH') convictionColor = '#00e676';
    else if (convictionLevel === 'STRONG') convictionColor = '#4caf50';
    else if (convictionLevel === 'MEDIUM') convictionColor = '#ffeb3b';
    else if (convictionLevel === 'WEAK') convictionColor = '#ff9800';
    else if (convictionLevel === 'LOW') convictionColor = '#f44336';
    
    const dexLink = token.dexLink ? escapeHtml(token.dexLink) : '';

    card.innerHTML = `
      <div class="ai-token-card-header">
        <div class="ai-token-title-row">
          <div class="ai-token-title">${title} <span class="ai-token-symbol">${symbol}</span></div>
          <div class="ai-token-meta">${chain}</div>
        </div>
        ${dexLink ? `<a class="ai-token-link" href="${dexLink}" target="_blank" rel="noopener">View on DexScreener</a>` : ''}
      </div>
      <div style="display: flex; gap: 12px; margin: 12px 0; padding: 12px; background: var(--bg-input); border-radius: 8px;">
        <div style="flex: 1; text-align: center;">
          <div style="font-size: 0.75rem; color: var(--text-muted); margin-bottom: 4px;">CONVICTION</div>
          <div style="font-size: 1.5rem; font-weight: 700; color: ${convictionColor};">${score}</div>
          <div style="font-size: 0.8rem; font-weight: 600; color: ${convictionColor};">${convictionLevel}</div>
        </div>
        <div style="flex: 1; text-align: center; border-left: 1px solid var(--border-color); padding-left: 12px;">
          <div style="font-size: 0.75rem; color: var(--text-muted); margin-bottom: 4px;">RUG RISK</div>
          <div style="font-size: 1.5rem; font-weight: 700; color: ${riskColor};">${rugRiskScore}</div>
          <div style="font-size: 0.8rem; font-weight: 600; color: ${riskColor};">${rugRisk}</div>
        </div>
      </div>
      <div class="ai-token-stats-grid">
        <div><strong>Price</strong><span>${price}</span></div>
        <div><strong>24h Vol</strong><span>${volume}</span></div>
        <div><strong>Liquidity</strong><span>${liquidity}</span></div>
        <div><strong>FDV</strong><span>${marketCap}</span></div>
        <div><strong>Age</strong><span>${age}</span></div>
        <div><strong>Tx</strong><span>${txCount}</span></div>
        <div><strong>Buy/Sell</strong><span>${buySellRatio}</span></div>
      </div>
    `;

    // On-chain research panel (Rugcheck + Jupiter) — shown only when enrichment ran
    const sources = Array.isArray(token.enrichmentSources) ? token.enrichmentSources : [];
    if (sources.length > 0) {
        const research = document.createElement('div');
        research.style.cssText = 'margin-top:12px;padding:12px;background:var(--bg-input);border:1px solid var(--border-color);border-radius:8px;';

        const tier = (token.jupiterTier || 'unlisted').toLowerCase();
        const tierColor = tier === 'strict' ? '#00e676' : tier === 'community' ? '#ffeb3b' : '#ff9800';
        const tierBg    = tier === 'strict' ? 'rgba(0, 230, 118, 0.15)' : tier === 'community' ? 'rgba(255, 235, 59, 0.12)' : 'rgba(255, 152, 0, 0.15)';

        const yesNo = (v) => v === true ? { txt: 'YES', color: '#00e676' }
                         : v === false ? { txt: 'NO',  color: '#ff5722' }
                         : { txt: '—', color: 'var(--text-muted)' };
        const lp = yesNo(token.lpLocked);
        const ren = yesNo(token.contractRenounced);

        const devPct = (token.devWalletPct != null && Number(token.devWalletPct) > 0)
            ? `${Number(token.devWalletPct).toFixed(1)}%` : '—';
        const topHolder = (token.topHolderShare != null && Number(token.topHolderShare) > 0)
            ? `${Number(token.topHolderShare).toFixed(1)}%` : '—';
        const insiders = (token.insiderWallets != null && Number(token.insiderWallets) > 0)
            ? Number(token.insiderWallets) : null;
        const rugScore = token.rugcheckScore != null ? Number(token.rugcheckScore) : null;

        let html = `
          <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;">
            <div style="font-size:0.78rem;font-weight:700;color:var(--text-secondary);letter-spacing:0.04em;">ON-CHAIN RESEARCH</div>
            <span style="display:inline-flex;align-items:center;padding:3px 10px;border-radius:999px;font-size:0.7rem;font-weight:700;letter-spacing:0.04em;background:${tierBg};border:1px solid ${tierColor};color:${tierColor};">JUPITER · ${tier.toUpperCase()}</span>
          </div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px 14px;font-size:0.82rem;">
            <div style="display:flex;justify-content:space-between;"><span style="color:var(--text-muted);">LP Locked</span><span style="color:${lp.color};font-weight:700;">${lp.txt}</span></div>
            <div style="display:flex;justify-content:space-between;"><span style="color:var(--text-muted);">Renounced</span><span style="color:${ren.color};font-weight:700;">${ren.txt}</span></div>
            <div style="display:flex;justify-content:space-between;"><span style="color:var(--text-muted);">Dev Wallet</span><span style="color:var(--text-secondary);font-weight:700;">${devPct}</span></div>
            <div style="display:flex;justify-content:space-between;"><span style="color:var(--text-muted);">Top Holder</span><span style="color:var(--text-secondary);font-weight:700;">${topHolder}</span></div>`;
        if (insiders != null) {
            html += `<div style="display:flex;justify-content:space-between;"><span style="color:var(--text-muted);">Insiders</span><span style="color:#ff9800;font-weight:700;">${insiders}</span></div>`;
        }
        if (rugScore != null) {
            html += `<div style="display:flex;justify-content:space-between;"><span style="color:var(--text-muted);">Rugcheck</span><span style="color:var(--text-secondary);font-weight:700;">${rugScore}</span></div>`;
        }
        html += `
          </div>
          <div style="margin-top:10px;font-size:0.7rem;color:var(--text-muted);letter-spacing:0.02em;">via ${sources.join(' + ')}</div>
        `;
        research.innerHTML = html;
        card.appendChild(research);
    }

    // Conviction flag badges (whale trap, wash trading, unprotected pool, dev share)
    const flags = Array.isArray(token.convictionFlags) ? token.convictionFlags : [];
    if (flags.length > 0) {
        const flagsRow = document.createElement('div');
        flagsRow.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;margin-top:10px;';
        const palette = {
            red:   { bg: 'rgba(244, 67, 54, 0.15)', border: '#f44336', color: '#ff8a80' },
            amber: { bg: 'rgba(255, 152, 0, 0.15)', border: '#ff9800', color: '#ffcc80' },
            green: { bg: 'rgba(0, 230, 118, 0.15)', border: '#00e676', color: '#b9f6ca' },
        };
        flags.forEach(f => {
            if (!f || !f.text) return;
            const p = palette[f.type] || palette.amber;
            const chip = document.createElement('span');
            chip.style.cssText = `display:inline-flex;align-items:center;padding:4px 10px;border-radius:999px;font-size:0.72rem;font-weight:700;letter-spacing:0.02em;background:${p.bg};border:1px solid ${p.border};color:${p.color};`;
            chip.textContent = f.text;
            flagsRow.appendChild(chip);
        });
        card.appendChild(flagsRow);
    }

    // Momentum arrow (only when we have a snapshot growth rate)
    const momentum = token.convictionMomentum;
    if (momentum && momentum.trending && momentum.trending !== 'unknown') {
        const arrow = { up: '↑', flat: '→', down: '↓' }[momentum.trending] || '·';
        const color = { up: '#00e676', flat: '#bdbdbd', down: '#f44336' }[momentum.trending];
        const label = momentum.volumeGrowthRate != null
            ? `${(momentum.volumeGrowthRate * 100).toFixed(0)}% vol vs 30m ago`
            : 'momentum';
        const m = document.createElement('div');
        m.style.cssText = `margin-top:10px;font-size:0.78rem;color:${color};font-weight:600;`;
        m.textContent = `${arrow} ${label}`;
        card.appendChild(m);
    }
    
    // Add risk warnings if available
    if (Array.isArray(token.riskWarnings) && token.riskWarnings.length > 0) {
        const warningsDiv = document.createElement('div');
        warningsDiv.style.marginTop = '12px';
        warningsDiv.style.padding = '10px';
        warningsDiv.style.background = 'rgba(255, 87, 34, 0.1)';
        warningsDiv.style.borderLeft = '3px solid #ff5722';
        warningsDiv.style.borderRadius = '4px';
        warningsDiv.style.fontSize = '0.85rem';
        warningsDiv.style.color = 'var(--text-secondary)';
        
        let warningsHtml = '<div style="font-weight: 600; margin-bottom: 6px; color: #ff5722;">⚠️ Risk Warnings:</div>';
        token.riskWarnings.slice(0, 3).forEach(w => {
            warningsHtml += `<div style="margin-left: 8px;">• ${escapeHtml(w)}</div>`;
        });
        warningsDiv.innerHTML = warningsHtml;
        card.appendChild(warningsDiv);
    }
    
    return card;
}

function createAiTokenCards(tokens) {
    const wrapper = document.createElement('div');
    wrapper.className = 'ai-token-cards';
    tokens.forEach(token => wrapper.appendChild(createTokenCard(token)));
    return wrapper;
}

function renderAiResponse(response) {
    const summary = (response && (response.summary || response.message || '')) || 'Live token analysis is unavailable.';
    const reasoning = (response && response.reasoning) || null;
    const tokens = Array.isArray(response && response.tokens) ? response.tokens : [];

    conversation.push({ role: 'assistant', text: summary, reasoning, tokens, timestamp: Date.now() });
    saveConversationHistory();
    renderConversation();
    scrollChatToBottom(true);
}

function renderConversation() {
    aiBody.innerHTML = '';

    if (conversation.length > 0) {
        // Hide empty state when conversation exists
        conversation.forEach(item => {
            let verdictBadge = null;
            if (item.role === 'assistant') {
                // Reasoning block
                if (item.reasoning) {
                    const rHtml = parseReasoningHtml(item.reasoning);
                    if (rHtml) {
                        const el = document.createElement('div');
                        el.innerHTML = rHtml;
                        if (el.firstElementChild) aiBody.appendChild(el.firstElementChild);
                    }
                }
                // Verdict badge — order matters: longer multi-word labels first
                const verdictMatch = (item.text || '').match(/\b(VERY BULLISH|VERY BEARISH|MODERATELY BULLISH|RUNNER CANDIDATE|BULLISH|BEARISH|NEUTRAL|AVOID)\b/i);
                if (verdictMatch) {
                    const verdict = verdictMatch[1].toUpperCase();
                    const verdictStyleMap = {
                        'VERY BULLISH':       { cls: 'high',     bg: '#00e676', fg: '#0a1f0e' },
                        'BULLISH':            { cls: 'high',     bg: '#4caf50', fg: '#0a1f0e' },
                        'MODERATELY BULLISH': { cls: 'moderate', bg: '#aed581', fg: '#1a2e10' },
                        'RUNNER CANDIDATE':   { cls: 'runner',   bg: '#ffb300', fg: '#1a1300' },
                        'NEUTRAL':            { cls: 'low',      bg: '#bdbdbd', fg: '#1a1a1a' },
                        'BEARISH':            { cls: 'bearish',  bg: '#ff7043', fg: '#1a0a04' },
                        'VERY BEARISH':       { cls: 'bearish',  bg: '#f44336', fg: '#1a0404' },
                        'AVOID':              { cls: 'bearish',  bg: '#b71c1c', fg: '#ffebeb' },
                    };
                    const s = verdictStyleMap[verdict] || { cls: '', bg: '#444', fg: '#fff' };
                    verdictBadge = document.createElement('div');
                    verdictBadge.className = `conviction-chip ${s.cls}`;
                    verdictBadge.style.cssText = `display:inline-block;margin-top:8px;padding:4px 10px;border-radius:12px;font-size:0.75rem;font-weight:700;letter-spacing:0.5px;background:${s.bg};color:${s.fg};`;
                    verdictBadge.textContent = verdict;
                }
            }
            const bubble = createChatBubble(item.role === 'assistant' ? 'assistant' : 'user', item.text);
            if (item.role === 'assistant' && typeof verdictBadge !== 'undefined' && verdictBadge) {
                bubble.appendChild(verdictBadge);
            }
            aiBody.appendChild(bubble);
            if (item.role === 'assistant' && Array.isArray(item.tokens) && item.tokens.length > 0) {
                aiBody.appendChild(createAiTokenCards(item.tokens));
            }
        });

        // Add suggestion chips after conversation
        const chipsContainer = document.createElement('div');
        chipsContainer.className = 'suggestion-chips';
        aiBody.appendChild(chipsContainer);
        renderSuggestionChips(chipsContainer);
    } else {
        // Show empty state only when no conversation
        const emptyState = aiBody.querySelector('.ai-empty-state');
        if (emptyState) {
            emptyState.classList.remove('hidden');
        }
    }
}

function parseApiResponse(data) {
    if (!data) return { summary: 'No response from backend', tokens: [], reasoning: null };
    if (typeof data === 'string') return { summary: data, tokens: [], reasoning: null };
    const summary = data.summary || data.message || data.response || JSON.stringify(data);
    const tokens = Array.isArray(data.tokens) ? data.tokens : [];
    const reasoning = data.reasoning || null;
    return { summary, tokens, reasoning };
}

async function fetchAiResponse(message) {
    const ca = detectContractAddress(message);
    const currentSource = (function(){ try{ return localStorage.getItem('alpha_data_source') || 'dex'; }catch(e){return 'dex';} })();
    const mode = currentSource === 'xjob' ? 'jobber' : 'degen';
    const payload = { message, contractAddress: ca || undefined, mode };

    if (mode === 'jobber') {
        const ctx = {};
        try {
            if (typeof getJobberSkills === 'function') ctx.skills = getJobberSkills();
        } catch (_) {}
        try {
            if (Array.isArray(window.lastJobItems) && window.lastJobItems.length) {
                ctx.recentPosts = window.lastJobItems.slice(0, 5).map(p => ({
                    handle: p.handle, dmOpen: p.dmOpen,
                    text: (p.text || '').slice(0, 220),
                }));
            } else if (typeof lastJobItems !== 'undefined' && Array.isArray(lastJobItems) && lastJobItems.length) {
                ctx.recentPosts = lastJobItems.slice(0, 5).map(p => ({
                    handle: p.handle, dmOpen: p.dmOpen,
                    text: (p.text || '').slice(0, 220),
                }));
            }
        } catch (_) {}
        payload.context = ctx;
    }

    const res = await fetch('/api/ai', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
    });

    if (!res.ok) {
        let body = null;
        try { body = await res.json(); } catch (_) {}
        if (body && body.error === 'daily_limit_exceeded') {
            const err = new Error(body.message || 'Daily AI limit reached.');
            err.code = 'daily_limit_exceeded';
            err.limit = body.limit;
            err.tier = body.tier;
            throw err;
        }
        throw new Error(`${res.status} ${res.statusText}`);
    }

    const data = await res.json();
    return parseApiResponse(data);
}

function parseReasoningHtml(reasoning) {
    if (!reasoning || !reasoning.trim()) return null;
    const escaped = escapeHtml(reasoning);
    return `<details class="ai-reasoning-block" style="margin: 10px 0; border: 1px solid var(--border-color); border-radius: 8px; overflow: hidden;">
  <summary style="cursor: pointer; padding: 8px 12px; background: var(--bg-input); font-size: 0.8rem; font-weight: 600; color: var(--text-muted); user-select: none; display: flex; align-items: center; gap: 6px;">
    <i class="fa-solid fa-brain" style="color: var(--green-primary);"></i> AI Reasoning (click to expand)
  </summary>
  <div style="padding: 12px; font-size: 0.8rem; line-height: 1.6; color: var(--text-secondary); white-space: pre-wrap; background: var(--bg-card); max-height: 300px; overflow-y: auto;">${escaped}</div>
</details>`;
}

function splitMessageForTyping(text) {
    return text.split(/\n\n+/g).map(paragraph => paragraph.trim()).filter(Boolean);
}

function typeAssistantMessage(bubble, text) {
    return new Promise(resolve => {
        const paragraphs = splitMessageForTyping(text);
        bubble.textContent = '';
        bubble.style.opacity = '1';
        let paragraphIndex = 0;
        let charIndex = 0;
        let currentText = '';

        const typeNextChar = () => {
            if (paragraphIndex >= paragraphs.length) {
                bubble.innerHTML = markdownToHtml(text);
                bubble.classList.add('assistant-fade-in');
                resolve(text);
                return;
            }

            const paragraph = paragraphs[paragraphIndex];
            if (charIndex <= paragraph.length) {
                currentText = paragraphs.slice(0, paragraphIndex).join('\n\n') + (paragraphIndex ? '\n\n' : '') + paragraph.slice(0, charIndex);
                bubble.textContent = currentText;
                charIndex += 1;
                scrollChatToBottom(true);
                setTimeout(typeNextChar, 24);
                return;
            }

            paragraphIndex += 1;
            charIndex = 0;
            if (paragraphIndex < paragraphs.length) {
                setTimeout(typeNextChar, 200);
            } else {
                typeNextChar();
            }
        };

        typeNextChar();
    });
}

function resetAiInput() {
    const sendBtn = document.getElementById('sendAi');
    const inputEl = document.getElementById('aiText');
    if (sendBtn) sendBtn.disabled = false;
    if (inputEl) inputEl.disabled = false;
}

async function sendMessage() {
    // ── 1. Validate ──────────────────────────────────────────
    const message = aiText.value.trim();
    if (!message) return;
    const originalMessage = message;

    // ── 2. Lock input ─────────────────────────────────────────
    const sendBtn = document.getElementById('sendAi');
    if (sendBtn) sendBtn.disabled = true;
    if (aiText) aiText.disabled = true;

    // ── 3. Render user message ────────────────────────────────
    appendMessage('user', message);
    aiText.value = '';

    // Remove CA hint if present
    const caHint = document.getElementById('caDetectHint');
    if (caHint) caHint.remove();

    // ── 4. Show typing indicator inside .ai-body ──────────────
    const typingEl = addTypingIndicator();

    // ── 5. Loading messages ───────────────────────────────────
    const loadingMessages = [
        'Firing up Alpha AI...',
        'Pulling on-chain data...',
        'Running conviction engine...',
        'Almost there, degen...'
    ];

    // ── 6. Update .ai-tagline (inside popup header) ───────────
    const taglineEl = document.querySelector('.ai-tagline');
    if (taglineEl) taglineEl.textContent = loadingMessages[0];

    // ── 7. Cycle loading messages every 3 seconds ─────────────
    let msgIndex = 0;
    const cycleInterval = setInterval(() => {
        msgIndex = (msgIndex + 1) % loadingMessages.length;
        const tl = document.querySelector('.ai-tagline');
        if (tl) tl.textContent = loadingMessages[msgIndex];
    }, 3000);

    // ── 8. 15 second — cold start warning ────────────────────
    const coldStartTimeout = setTimeout(() => {
        clearInterval(cycleInterval);
        const tl = document.querySelector('.ai-tagline');
        if (tl) tl.textContent =
            'Server warming up — Render cold start. Hang tight...';
    }, 15000);

    // ── 9. 45 seconds — retry option ──────────────────────────
    const longWaitTimeout = setTimeout(() => {
        const tl = document.querySelector('.ai-tagline');
        if (tl) tl.textContent =
            'Taking longer than usual. You can retry or wait...';

        if (typingEl) {
            const retryBtn = document.createElement('button');
            retryBtn.className = 'btn';
            retryBtn.style.cssText =
                'margin-top: 10px; display: block; font-size: 0.85rem;';
            retryBtn.textContent = 'Retry';
            retryBtn.addEventListener('click', () => {
                clearInterval(cycleInterval);
                clearTimeout(coldStartTimeout);
                clearTimeout(longWaitTimeout);
                removeTypingIndicator(typingEl);
                resetAiInput();
                const tl2 = document.querySelector('.ai-tagline');
                if (tl2) tl2.textContent = 'Ready to assist';
                aiText.value = originalMessage;
                sendMessage();
            });
            typingEl.appendChild(retryBtn);
            scrollChatToBottom(true);
        }
    }, 45000);

    // ── 10. Cleanup ───────────────────────────────────────────
    function cleanup() {
        clearInterval(cycleInterval);
        clearTimeout(coldStartTimeout);
        clearTimeout(longWaitTimeout);
        removeTypingIndicator(typingEl);
        const tl = document.querySelector('.ai-tagline');
        if (tl) tl.textContent = 'Ready to assist';
        resetAiInput();
    }

    // ── 11. API call ──────────────────────────────────────────
    try {
        const response = await fetchAiResponse(message);
        cleanup();
        renderAiResponse(response);
    } catch (err) {
        cleanup();
        if (err.code === 'daily_limit_exceeded') {
            appendLimitLockMessage(err);
        } else {
            appendMessage('assistant',
                `Alpha AI is offline: ${err.message}. Try again in a moment.`
            );
        }
    }
}

/* BUTTON CLICK */

sendAi.addEventListener("click", sendMessage);

/* ENTER KEY */

aiText.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        sendMessage();
    }
});

// Show a "contract detected" hint below the input when user pastes a CA
aiText.addEventListener("input", () => {
    const caHint = document.getElementById('caDetectHint');
    const ca = detectContractAddress(aiText.value);
    if (ca) {
        if (!caHint) {
            const hint = document.createElement('div');
            hint.id = 'caDetectHint';
            hint.style.cssText = 'font-size:0.78rem;color:var(--green-primary);padding:8px 16px;background:rgba(0,230,118,0.08);border-top:1px solid rgba(57,255,136,0.12);display:flex;align-items:center;gap:8px;flex-shrink:0;';
            hint.innerHTML = `<i class="fa-solid fa-magnifying-glass-dollar"></i> Contract detected — press Enter for deep analysis`;
            const inputBar = aiText.parentNode;
            inputBar.parentNode.insertBefore(hint, inputBar);
        }
    } else if (caHint) {
        caHint.remove();
    }
});

/* INIT CHAT */

function initializeChat() {
    renderConversation();

    // Add event listeners for quick action buttons
    const quickActionButtons = document.querySelectorAll('.quick-action-btn');
    quickActionButtons.forEach(btn => {
        btn.addEventListener('click', () => {
            const prompt = btn.getAttribute('data-prompt') || btn.textContent;
            aiText.value = prompt;
            sendMessage();
        });
    });
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initializeChat);
} else {
    initializeChat();
}

// Helper functions for AI chat
function scrollChatToBottom(smooth = false) {
    if (aiBody) {
        aiBody.scrollTo({
            top: aiBody.scrollHeight,
            behavior: smooth ? 'smooth' : 'auto'
        });
    }
}

function addTypingIndicator() {
    const typing = document.createElement('div');
    typing.className = 'ai-message typing-indicator';
    typing.innerHTML = '<span></span><span></span><span></span>';
    typing.style.display = 'flex';
    typing.style.gap = '4px';
    typing.style.padding = '12px';
    aiBody.appendChild(typing);
    scrollChatToBottom(true);
    return typing;
}

function removeTypingIndicator(typing) {
    if (typing && typing.parentNode) {
        typing.parentNode.removeChild(typing);
    }
}

function renderSuggestionChips(container) {
    const chipsContainer = container || aiBody.querySelector('.suggestion-chips');
    if (!chipsContainer) return;
    chipsContainer.innerHTML = '';
    
    suggestionPrompts.slice(0, 4).forEach(prompt => {
        const chip = document.createElement('button');
        chip.className = 'suggestion-chip';
        chip.textContent = prompt;
        
        chip.addEventListener('mouseenter', () => {
            chip.classList.add('hovered');
        });
        
        chip.addEventListener('mouseleave', () => {
            chip.classList.remove('hovered');
        });
        
        chip.addEventListener('click', () => {
            aiText.value = prompt;
            sendMessage();
        });
        
        chipsContainer.appendChild(chip);
    });

    scrollChatToBottom(true);
}

// ── X JOB SCANNER (Jobber Mode) ─────────────────────────────────────────────
const DEFAULT_JOBBER_SKILLS = ['Community Manager', 'Shiller', 'Meme Creator', 'Moderator'];

function getJobberSkills() {
    try {
        const raw = localStorage.getItem('alpha_jobber_skills');
        if (!raw) return [...DEFAULT_JOBBER_SKILLS];
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length) return parsed.filter(s => typeof s === 'string' && s.trim());
    } catch (_) {}
    return [...DEFAULT_JOBBER_SKILLS];
}
function setJobberSkills(arr) {
    try { localStorage.setItem('alpha_jobber_skills', JSON.stringify(arr)); } catch (_) {}
}

let lastJobItems = [];

// Job Scanner source selection (multi-select). Persisted like alpha_data_source.
// Valid sources: 'x' (hiring tweets via /api/x-scan), 'web3jobs' + 'linkedin'
// (job boards via /api/jobs-scan). Default: all on.
const JOB_SOURCES_ALL = ['x', 'web3jobs', 'linkedin'];
const JOB_SOURCE_LABELS = { x: 'X', web3jobs: 'Web3 Jobs', linkedin: 'LinkedIn' };
function getJobSources() {
    try {
        const raw = JSON.parse(localStorage.getItem('alpha_job_sources') || 'null');
        if (Array.isArray(raw)) {
            const cleaned = raw.filter(s => JOB_SOURCES_ALL.includes(s));
            if (cleaned.length) return cleaned;
        }
    } catch (e) {}
    return [...JOB_SOURCES_ALL];
}
function setJobSources(list) {
    const cleaned = (Array.isArray(list) ? list : []).filter(s => JOB_SOURCES_ALL.includes(s));
    if (!cleaned.length) return;  // never allow zero selected
    try { localStorage.setItem('alpha_job_sources', JSON.stringify(cleaned)); } catch (e) {}
}

// ── Job result filters (client-side) ─────────────────────────────────────────
// These refine WHAT is shown from the already-fetched set — orthogonal to the
// source chips (which decide what is fetched). Persisted so prefs stick.
//   q          : free-text keyword (title / company / tags / tweet text)
//   remoteOnly : board jobs must be remote (X gig posts pass through)
//   paidOnly   : board jobs must report a salary
//   matchSkills: rank by overlap with the user's "My skills" profile
const JOB_FILTER_KEY = 'alpha_job_filters';
function getJobFilters() {
    try {
        const f = JSON.parse(localStorage.getItem(JOB_FILTER_KEY) || '{}');
        return {
            q: typeof f.q === 'string' ? f.q : '',
            remoteOnly: !!f.remoteOnly,
            paidOnly: !!f.paidOnly,
            matchSkills: !!f.matchSkills,
        };
    } catch (_) {
        return { q: '', remoteOnly: false, paidOnly: false, matchSkills: false };
    }
}
function setJobFilters(patch) {
    const next = { ...getJobFilters(), ...patch };
    try { localStorage.setItem(JOB_FILTER_KEY, JSON.stringify(next)); } catch (_) {}
    return next;
}

// Searchable haystack for a job/tweet item.
function jobSearchText(item) {
    const parts = [
        item.title, item.companyName, item.text, item.location, item.handle,
        Array.isArray(item.tags) ? item.tags.join(' ') : '',
        Array.isArray(item.hashtags) ? item.hashtags.join(' ') : '',
    ];
    return parts.filter(Boolean).join(' ').toLowerCase();
}

// Distinct skill tokens from the "My skills" profile. Multi-word skills are also
// split into words so "Community Manager" matches "community" or "manager".
function jobSkillTokens() {
    const raw = (typeof getJobberSkills === 'function' ? getJobberSkills() : []) || [];
    const toks = new Set();
    for (const s of raw) {
        const low = String(s).toLowerCase().trim();
        if (low.length >= 3) toks.add(low);
        for (const w of low.split(/[^a-z0-9]+/)) { if (w.length >= 3) toks.add(w); }
    }
    return [...toks];
}
function jobSkillMatchCount(item, toks) {
    if (!toks.length) return 0;
    const hay = jobSearchText(item);
    let n = 0;
    for (const t of toks) { if (t && hay.includes(t)) n++; }
    return n;
}

// Apply the active filters + (optional) skill ranking to a list of items.
function applyJobFilters(items) {
    const f = getJobFilters();
    let out = Array.isArray(items) ? items.slice() : [];
    if (f.q) {
        const q = f.q.toLowerCase();
        out = out.filter(it => jobSearchText(it).includes(q));
    }
    if (f.remoteOnly) {
        // X gig posts have no remote flag — they're inherently remote-friendly.
        out = out.filter(it => it._kind !== 'job' || it.remote === true);
    }
    if (f.paidOnly) {
        out = out.filter(it => it._kind !== 'job' || Number(it.salaryMin || 0) > 0 || Number(it.salaryMax || 0) > 0);
    }
    // Always annotate match counts (used for the card badge); only re-sort when
    // the user opts into skill matching, so default chronological order is kept.
    const toks = jobSkillTokens();
    out.forEach(it => { it._skillMatch = jobSkillMatchCount(it, toks); });
    if (f.matchSkills && toks.length) {
        out.sort((a, b) => (b._skillMatch || 0) - (a._skillMatch || 0));
    }
    return out;
}

// Small badge shown on a card when it overlaps the user's skills profile.
function jobSkillBadge(j) {
    const n = j && j._skillMatch;
    if (!n || n < 1) return '';
    return `<span class="job-skill-badge" title="Matches ${n} of your skills"><i class="fa-solid fa-wand-magic-sparkles"></i> ${n} skill${n > 1 ? 's' : ''}</span>`;
}

function escapeJobHtml(s) {
    return String(s == null ? '' : s)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function jobTimeAgo(iso) {
    if (!iso) return 'just now';
    const t = typeof iso === 'number' ? iso : Date.parse(iso);
    if (!t || isNaN(t)) return 'recent';
    const diffMin = Math.max(0, Math.floor((Date.now() - t) / 60000));
    if (diffMin < 1) return 'just now';
    if (diffMin < 60) return diffMin + 'm ago';
    const h = Math.floor(diffMin / 60);
    if (h < 24) return h + 'h ago';
    const d = Math.floor(h / 24);
    return d + 'd ago';
}

function updateJobberStats(items) {
    const list = Array.isArray(items) ? items : [];
    const total = list.length;
    const open = list.filter(j => j.dmOpen === true).length;
    const totalEls = document.querySelectorAll('[data-stat="total"]');
    const highEls = document.querySelectorAll('[data-stat="high"]');
    const perMinEls = document.querySelectorAll('[data-stat="per-min"]');
    totalEls.forEach(el => el.textContent = total);
    highEls.forEach(el => el.textContent = open);
    // arrivals-per-minute proxy: how many in last 5 min
    const cutoff = Date.now() - 5 * 60 * 1000;
    const recent = list.filter(j => {
        const t = j.postedAt ? Date.parse(j.postedAt) : 0;
        return t && t >= cutoff;
    }).length;
    const perMin = (recent / 5);
    perMinEls.forEach(el => el.textContent = perMin >= 10 ? Math.round(perMin) : perMin.toFixed(1).replace(/\.0$/, ''));
}

// Auto-poll handle — cleared when user leaves xjob source
let xScanPollInterval = null;
const XSCAN_POLL_MS = 2 * 60 * 1000; // 2 minutes, matches backend cache TTL

function startXScanPoll() {
    stopXScanPoll();
    xScanPollInterval = setInterval(() => {
        const active = (() => { try { return localStorage.getItem('alpha_data_source') || 'dex'; } catch(e) { return 'dex'; } })();
        if (active !== 'xjob') { stopXScanPoll(); return; }
        fetchJobs(true); // silent — no full-page spinner, just updates in place
    }, XSCAN_POLL_MS);
}

function stopXScanPoll() {
    if (xScanPollInterval) { clearInterval(xScanPollInterval); xScanPollInterval = null; }
}

// Translate a raw backend job-source error into plain language + a concrete fix.
// The scanner depends on external APIs (RapidAPI hosts + web3.career) that each
// need their own subscription/token. When one isn't set up the upstream returns
// terse gibberish ('HTTP 403 {"message":"You are not subscribed to this API"}',
// '404 Endpoint /search does not exist', or web3.career's API help text). Users
// can't act on that, so map the known signatures to what actually needs doing.
function explainJobError(source, rawMsg) {
    const raw = String(rawMsg || '');
    const low = raw.toLowerCase();

    // Not-subscribed / wrong-host signatures from RapidAPI-backed sources.
    const notSubscribed = low.includes('not subscribed')
        || low.includes("endpoint '/search' does not exist")
        || low.includes('endpoint /search does not exist')
        || (low.includes('403') && (source === 'x'))
        || (low.includes('404') && (source === 'linkedin'));
    // web3.career hands back its usage/help text when the token is bad.
    const badWeb3Token = source === 'web3jobs'
        && (low.includes('api help text') || low.includes('missing or invalid') || low.includes('web3 jobs api'));
    const notConfigured = low.includes('not configured') || low.includes('not set') || low.includes('missing');

    if (source === 'x' && (notSubscribed || notConfigured)) {
        return { cause: 'X search API isn’t active on the server’s RapidAPI key.',
                 fix: 'Subscribe the RapidAPI key to “twitter-api45” (free tier) and set RAPIDAPI_KEY.' };
    }
    if (source === 'linkedin' && (notSubscribed || notConfigured)) {
        return { cause: 'JSearch (which powers LinkedIn results) isn’t active on the RapidAPI key.',
                 fix: 'Subscribe the RapidAPI key to “JSearch” (free tier) and set JSEARCH_API_KEY.' };
    }
    if (source === 'web3jobs' && (badWeb3Token || notConfigured)) {
        return { cause: 'The web3.career API token is missing or invalid.',
                 fix: 'Generate a token at web3.career/api and set WEB3_JOBS_API_KEY.' };
    }
    if (low.includes('network') || low.includes('fetch') || low.includes('timeout') || low.includes('abort')) {
        return { cause: 'Couldn’t reach the source (network/timeout).',
                 fix: 'Usually transient — hit Refresh in a moment.' };
    }
    // Fallback: show the raw message but still framed as a source status line.
    return { cause: raw || 'Unknown error.', fix: null };
}

// Build the "all sources down" diagnostic screen: one clear card per failed
// source with cause + fix, instead of a single concatenated raw-error blob.
function renderJobsErrorScreen(main, errors, sources) {
    const rows = sources
        .filter(s => errors[s])
        .map(s => {
            const { cause, fix } = explainJobError(s, errors[s]);
            return `
                <div class="job-diag-row">
                    <div class="job-diag-source">${escapeJobHtml(JOB_SOURCE_LABELS[s] || s)}</div>
                    <div class="job-diag-body">
                        <div class="job-diag-cause">${escapeJobHtml(cause)}</div>
                        ${fix ? `<div class="job-diag-fix"><i class="fa-solid fa-wrench"></i> ${escapeJobHtml(fix)}</div>` : ''}
                    </div>
                </div>`;
        }).join('');

    main.innerHTML = `
        <div class="error-container job-diag">
            <div class="error-icon"><i class="fa-solid fa-plug-circle-xmark"></i></div>
            <div class="error-title">Job Scanner is offline</div>
            <div class="error-details">None of the selected sources returned results. Here’s what each needs:</div>
            <div class="job-diag-list">${rows}</div>
            <button class="jobber-refresh-btn job-diag-retry" id="jobDiagRetry">
                <i class="fa-solid fa-rotate"></i> Try again
            </button>
        </div>`;
    const retry = main.querySelector('#jobDiagRetry');
    if (retry) retry.addEventListener('click', () => fetchJobs(false));
}

function fetchJobs(silent = false) {
    const main = document.querySelector('.main-content');
    const sources = getJobSources();
    if (!silent && main) {
        main.innerHTML = `
            <div class="loading-container">
                <div class="loading-spinner"></div>
                <div>Scanning job sources…</div>
                <div style="margin-top:8px;font-size:0.8rem;color:var(--text-muted)">${escapeJobHtml(sources.map(s => JOB_SOURCE_LABELS[s]).join(' · '))} — usually 5–15s</div>
            </div>`;
    }

    // Fan out: X hiring posts (/api/x-scan) and/or job boards (/api/jobs-scan).
    // Each source is tagged so renderJobs can pick the right card, and a failure
    // on one source becomes a notice rather than blanking the whole page.
    //
    // PROGRESSIVE LOAD: render each source the moment it resolves instead of
    // blocking on the slowest. /api/x-scan runs an AI classification pass on
    // ambiguous tweets (slow + throttled by the shared Groq budget), while the
    // job boards return in ~1-2s. Waiting for Promise.all made the whole tab feel
    // as slow as X even when boards were ready. We accumulate into `collected`,
    // dedupe, and re-render on each arrival, with a "still scanning" note for the
    // sources not back yet.
    const wantX = sources.includes('x');
    const boardSources = sources.filter(s => s === 'web3jobs' || s === 'linkedin');
    const errors = {};

    const collected = [];
    const seen = new Set();
    const pending = new Set();
    if (wantX) pending.add('x');
    boardSources.forEach(s => pending.add(s));
    let anyRendered = false;

    const keyOf = it => `${it._source || ''}:${it.sourceJobId || it.id || it.applyUrl || it.url || it.text || ''}`;
    function addItems(list) {
        for (const it of (list || [])) {
            const k = keyOf(it);
            if (seen.has(k)) continue;
            seen.add(k);
            collected.push(it);
        }
    }
    function flush() {
        const done = pending.size === 0;
        collected.sort((a, b) => (Date.parse(b.postedAt || 0) || 0) - (Date.parse(a.postedAt || 0) || 0));
        lastJobItems = collected.slice();
        try { window.lastJobItems = lastJobItems; } catch (_) {}
        if (!main) return;
        // Silent background refreshes render once, atomically, at the end — the
        // list is already on screen and progressive re-renders would make it
        // flicker (shrink to one source, then grow). The initial spinner load
        // renders progressively for perceived speed.
        if (silent && !done) return;
        if (collected.length) {
            const pendingLabels = [...pending].map(s => JOB_SOURCE_LABELS[s] || s);
            renderJobs(collected, new Date().toISOString(), false, errors, pendingLabels);
            updateJobberStats(collected);
            anyRendered = true;
        } else if (done) {
            // Everything settled with nothing to show.
            if (Object.keys(errors).length) renderJobsErrorScreen(main, errors, sources);
            else renderJobs([], new Date().toISOString(), false, errors, []);
            anyRendered = true;
        }
        // else: still pending with nothing yet — leave the spinner up.
    }

    const tasks = [];

    if (wantX) {
        tasks.push(
            fetch('/api/x-scan', { credentials: 'same-origin' })
                .then(r => r.json().then(data => ({ ok: r.ok, status: r.status, data })))
                .then(({ ok, status, data }) => {
                    if (!ok || !data || data.ok === false) {
                        errors.x = (data && (data.error || data.message)) || `HTTP ${status}`;
                        return [];
                    }
                    return (Array.isArray(data.items) ? data.items : []).map(it => ({ ...it, _kind: 'x', _source: 'x' }));
                })
                .catch(err => { errors.x = err.message || 'network error'; return []; })
                .then(items => { pending.delete('x'); addItems(items); flush(); })
        );
    }
    if (boardSources.length) {
        const qs = new URLSearchParams({ sources: boardSources.join(','), query: 'web3' });
        tasks.push(
            fetch('/api/jobs-scan?' + qs.toString(), { credentials: 'same-origin' })
                .then(r => r.json().then(data => ({ ok: r.ok, status: r.status, data })))
                .then(({ ok, status, data }) => {
                    if (!ok || !data || data.ok === false) {
                        boardSources.forEach(s => { errors[s] = (data && (data.error || data.message)) || `HTTP ${status}`; });
                        return [];
                    }
                    // Surface per-source errors the backend reported.
                    if (data.errors && typeof data.errors === 'object') Object.assign(errors, data.errors);
                    return (Array.isArray(data.items) ? data.items : []).map(it => ({ ...it, _kind: 'job', _source: it.source || 'web3jobs' }));
                })
                .catch(err => { boardSources.forEach(s => { errors[s] = err.message || 'network error'; }); return []; })
                .then(items => { boardSources.forEach(s => pending.delete(s)); addItems(items); flush(); })
        );
    }

    Promise.all(tasks)
        .then(() => {
            // Safety net: guarantee a terminal render even if flush() was skipped.
            if (!anyRendered) flush();
            // Poll only when X is selected — boards rely on the backend cache.
            if (wantX) startXScanPoll(); else stopXScanPoll();
        })
        .catch(err => {
            console.error('job scan fetch failed', err);
            if (!anyRendered && !silent && main) main.innerHTML = `
                <div class="error-container">
                    <div class="error-icon"><i class="fa-solid fa-triangle-exclamation"></i></div>
                    <div class="error-title">Failed to reach Job Scanner</div>
                    <div class="error-details">${escapeJobHtml(err.message || 'network error')}</div>
                </div>`;
        });
}

const XSCAN_DEFAULT_TERMS = [
    '#solana','#memecoin','#crypto','#Cryptogaming',
    '#launch','#memecoins','#BNB','#pumpfun','#moonshot',
    "Let's collaborate","When tg?","Let's collab",
];

function renderJobs(items, fetchedAt, cached, errors = {}, pendingLabels = []) {
    const main = document.querySelector('.main-content');
    if (!main) return;
    main.innerHTML = '';

    const sources = getJobSources();
    const wantX = sources.includes('x');

    // Last-updated label
    let updatedLabel = '';
    if (fetchedAt) {
        const d = new Date(fetchedAt);
        const hh = d.getHours().toString().padStart(2,'0');
        const mm = d.getMinutes().toString().padStart(2,'0');
        const ss = d.getSeconds().toString().padStart(2,'0');
        updatedLabel = `${hh}:${mm}:${ss}`;
    }

    const header = document.createElement('div');
    header.className = 'jobber-header';
    header.innerHTML = `
        <div class="jobber-header-title">
            <i class="fa-solid fa-briefcase"></i>
            <span>Job Scanner</span>
            ${wantX ? '<span class="xscan-live-dot" title="X auto-refreshes every 2 minutes"></span>' : ''}
            <small>${items.length} results${updatedLabel ? ' · updated ' + updatedLabel : ''}${cached ? ' · cached' : ''}</small>
        </div>
        <div class="jobber-header-actions">
            <button class="jobber-skills-btn" id="jobberSkillsBtn">
                <i class="fa-solid fa-user-gear"></i> My skills
            </button>
            <button class="jobber-refresh-btn" id="jobberRefreshBtn">
                <i class="fa-solid fa-rotate"></i> Refresh
            </button>
        </div>`;
    main.appendChild(header);

    // Progressive-load indicator: sources not back yet (e.g. X still running its
    // AI classification) show here so partial results don't look like the finished set.
    if (Array.isArray(pendingLabels) && pendingLabels.length) {
        const scanning = document.createElement('div');
        scanning.className = 'job-scanning-note';
        scanning.innerHTML = `<div class="loading-spinner small"></div> <span>Still scanning ${escapeJobHtml(pendingLabels.join(' · '))}…</span>`;
        main.appendChild(scanning);
    }

    // Source filter chips (multi-select)
    const filterRow = document.createElement('div');
    filterRow.className = 'job-source-filter';
    filterRow.innerHTML = JOB_SOURCES_ALL.map(s => {
        const on = sources.includes(s);
        const icon = s === 'x' ? 'fa-brands fa-x-twitter'
                   : s === 'linkedin' ? 'fa-brands fa-linkedin'
                   : 'fa-solid fa-cube';
        return `<button class="job-source-chip${on ? ' active' : ''}" data-source="${s}" aria-pressed="${on}">
            <i class="${icon}"></i> ${escapeJobHtml(JOB_SOURCE_LABELS[s])}
        </button>`;
    }).join('');
    main.appendChild(filterRow);

    // Per-source error notice (partial failures don't blank the page)
    const errKeys = Object.keys(errors || {});
    if (errKeys.length) {
        const note = document.createElement('div');
        note.className = 'job-source-error';
        note.innerHTML = `<i class="fa-solid fa-triangle-exclamation"></i> ` +
            errKeys.map(s => {
                const { cause } = explainJobError(s, errors[s]);
                return `${escapeJobHtml(JOB_SOURCE_LABELS[s] || s)}: ${escapeJobHtml(cause)}`;
            }).join(' · ');
        main.appendChild(note);
    }

    // X search-term pills only when X is one of the selected sources
    if (wantX) {
        const pillsRow = document.createElement('div');
        pillsRow.className = 'xscan-terms-row';
        pillsRow.innerHTML = XSCAN_DEFAULT_TERMS.map(t =>
            `<span class="xscan-term-pill">${escapeJobHtml(t)}</span>`
        ).join('');
        main.appendChild(pillsRow);
    }

    // ── Result filter bar (search + skill-match / remote / paid) ──
    const f = getJobFilters();
    const filterBar = document.createElement('div');
    filterBar.className = 'job-filter-bar';
    filterBar.innerHTML = `
        <input type="text" class="job-filter-search" id="jobFilterSearch"
               placeholder="Filter by role, company, tag…" value="${escapeJobHtml(f.q)}" />
        <div class="job-filter-toggles">
            <button class="job-filter-toggle${f.matchSkills ? ' active' : ''}" data-filter="matchSkills" aria-pressed="${f.matchSkills}">
                <i class="fa-solid fa-wand-magic-sparkles"></i> Match my skills
            </button>
            <button class="job-filter-toggle${f.remoteOnly ? ' active' : ''}" data-filter="remoteOnly" aria-pressed="${f.remoteOnly}">
                <i class="fa-solid fa-house-laptop"></i> Remote
            </button>
            <button class="job-filter-toggle${f.paidOnly ? ' active' : ''}" data-filter="paidOnly" aria-pressed="${f.paidOnly}">
                <i class="fa-solid fa-sack-dollar"></i> Paid
            </button>
        </div>
        <span class="job-filter-count" id="jobFilterCount"></span>`;
    main.appendChild(filterBar);

    const gridWrap = document.createElement('div');
    gridWrap.id = 'jobsGridWrap';
    main.appendChild(gridWrap);

    // Re-render ONLY the grid from the full fetched set, applying the live
    // filters. Keeps the search input mounted so it never loses focus mid-type.
    function refreshJobGrid() {
        const all = Array.isArray(lastJobItems) && lastJobItems.length ? lastJobItems : items;
        const visible = applyJobFilters(all);
        const countEl = document.getElementById('jobFilterCount');
        if (countEl) countEl.textContent = visible.length === all.length
            ? `${all.length} results`
            : `${visible.length} of ${all.length}`;
        gridWrap.innerHTML = '';
        if (!visible.length) {
            const empty = document.createElement('div');
            empty.className = 'jobber-empty';
            empty.innerHTML = `
                <div class="ai-empty-icon">✦</div>
                <h4>${all.length ? 'No matches for these filters' : 'No results found yet'}</h4>
                <p>${all.length
                    ? 'Loosen the filters above or clear the search.'
                    : 'Scanning ' + escapeJobHtml(sources.map(s => JOB_SOURCE_LABELS[s]).join(', ')) + '. Toggle sources above, or hit Refresh.'}</p>`;
            gridWrap.appendChild(empty);
            return;
        }
        const grid = document.createElement('div');
        grid.className = 'jobs-grid';
        visible.forEach(j => grid.appendChild(j._kind === 'job' ? buildJobBoardCard(j) : buildJobCard(j)));
        gridWrap.appendChild(grid);
    }
    refreshJobGrid();

    // Search: debounced, re-render grid only (input keeps focus).
    let jobSearchDebounce = null;
    filterBar.querySelector('#jobFilterSearch')?.addEventListener('input', (e) => {
        setJobFilters({ q: e.target.value });
        clearTimeout(jobSearchDebounce);
        jobSearchDebounce = setTimeout(refreshJobGrid, 180);
    });
    // Toggles: flip state, persist, re-render grid only.
    filterBar.querySelectorAll('.job-filter-toggle').forEach(btn => {
        btn.addEventListener('click', () => {
            const key = btn.getAttribute('data-filter');
            const cur = getJobFilters();
            const next = setJobFilters({ [key]: !cur[key] });
            btn.classList.toggle('active', !!next[key]);
            btn.setAttribute('aria-pressed', String(!!next[key]));
            refreshJobGrid();
        });
    });

    // Chip toggles: flip selection, persist, refetch.
    filterRow.querySelectorAll('.job-source-chip').forEach(btn => {
        btn.addEventListener('click', () => {
            const s = btn.getAttribute('data-source');
            const current = getJobSources();
            let next;
            if (current.includes(s)) {
                next = current.filter(x => x !== s);
                if (!next.length) return;  // keep at least one
            } else {
                next = [...current, s];
            }
            setJobSources(next);
            stopXScanPoll();
            fetchJobs(false);
        });
    });

    document.getElementById('jobberRefreshBtn')?.addEventListener('click', () => {
        stopXScanPoll();
        fetchJobs(false);
    });
    document.getElementById('jobberSkillsBtn')?.addEventListener('click', openSkillsEditor);
}

function buildJobCard(j) {
    const card = document.createElement('div');
    card.className = 'job-card';

    const avatar = j.avatar
        ? `<img src="${escapeJobHtml(j.avatar)}" alt="${escapeJobHtml(j.handle)}" class="job-avatar" onerror="this.outerHTML='<div class=&quot;job-avatar job-avatar-fallback&quot;>${(j.handle||'?').charAt(0).toUpperCase()}</div>'">`
        : `<div class="job-avatar job-avatar-fallback">${escapeJobHtml((j.handle || '?').charAt(0).toUpperCase())}</div>`;

    const dmBadge = j.dmOpen === true
        ? '<span class="job-dm-badge job-dm-open">🟢 DM Open</span>'
        : j.dmOpen === false
            ? '<span class="job-dm-badge job-dm-locked">🔴 DM Locked</span>'
            : '<span class="job-dm-badge job-dm-unknown">⚪ DM Unknown</span>';

    const truncated = (j.text || '').length > 240 ? (j.text.slice(0, 240) + '…') : (j.text || '');
    const tags = Array.isArray(j.hashtags) ? j.hashtags.slice(0, 6) : [];

    card.innerHTML = `
        <div class="job-card-head">
            ${avatar}
            <div class="job-card-handle">
                <div class="job-card-name">${escapeJobHtml(j.displayName || j.handle)}</div>
                <div class="job-card-handle-row">
                    <a href="https://x.com/${encodeURIComponent(j.handle)}" target="_blank" rel="noopener">@${escapeJobHtml(j.handle)}</a>
                    <span class="job-card-time">${escapeJobHtml(jobTimeAgo(j.postedAt))}</span>
                </div>
            </div>
            ${dmBadge}
        </div>
        ${jobSkillBadge(j) ? `<div class="job-skill-row">${jobSkillBadge(j)}</div>` : ''}
        <div class="job-card-text">${escapeJobHtml(truncated)}</div>
        <div class="job-card-tags">
            ${tags.map(t => `<span class="job-tag">${escapeJobHtml(t)}</span>`).join('')}
        </div>
        <div class="job-card-actions">
            <a class="job-btn job-btn-secondary" href="${escapeJobHtml(j.url)}" target="_blank" rel="noopener">
                <i class="fa-solid fa-up-right-from-square"></i> View Post
            </a>
            <button class="job-btn job-btn-analyze" type="button">
                <i class="fa-solid fa-magnifying-glass-chart"></i> Analyze Project
            </button>
            <button class="job-btn job-btn-pitch" type="button">
                <i class="fa-solid fa-paper-plane"></i> Generate Pitch
            </button>
        </div>`;

    card.querySelector('.job-btn-analyze')?.addEventListener('click', () => runDevResearch(j));
    card.querySelector('.job-btn-pitch')?.addEventListener('click', () => runPitchFlow(j));
    return card;
}

// Card for job-board postings (Web3 Jobs / LinkedIn via /api/jobs-scan). Shape
// differs from X tweets (title/company/salary/applyUrl), so it renders its own
// layout. Analyze/Pitch are X-only (they need an X handle + DexScreener dev
// research), so board cards expose an Apply link instead.
function buildJobBoardCard(j) {
    const card = document.createElement('div');
    card.className = 'job-card job-board-card';

    const company = j.companyName || 'Unknown company';
    const initial = escapeJobHtml(company.charAt(0).toUpperCase() || '?');
    const sourceLabel = JOB_SOURCE_LABELS[j._source] || (j._source === 'linkedin' ? 'LinkedIn' : 'Web3 Jobs');

    const fmtSalary = (n) => {
        const v = Number(n);
        if (!v) return null;
        return v >= 1000 ? `$${Math.round(v / 1000)}k` : `$${Math.round(v)}`;
    };
    const sMin = fmtSalary(j.salaryMin), sMax = fmtSalary(j.salaryMax);
    const salary = sMin && sMax ? `${sMin}–${sMax}` : (sMin || sMax || null);

    const meta = [
        j.location ? `<span class="job-board-meta-item"><i class="fa-solid fa-location-dot"></i> ${escapeJobHtml(j.location)}</span>` : '',
        j.remote ? `<span class="job-board-meta-item job-board-remote"><i class="fa-solid fa-house-laptop"></i> Remote</span>` : '',
        salary ? `<span class="job-board-meta-item"><i class="fa-solid fa-sack-dollar"></i> ${escapeJobHtml(salary)}</span>` : '',
    ].filter(Boolean).join('');

    const tags = Array.isArray(j.tags) ? j.tags.slice(0, 6) : [];

    card.innerHTML = `
        <div class="job-card-head">
            <div class="job-avatar job-avatar-fallback">${initial}</div>
            <div class="job-card-handle">
                <div class="job-card-name">${escapeJobHtml(j.title || 'Untitled role')}</div>
                <div class="job-card-handle-row">
                    <span>${escapeJobHtml(company)}</span>
                    <span class="job-card-time">${escapeJobHtml(jobTimeAgo(j.postedAt))}</span>
                </div>
            </div>
            <span class="job-source-badge job-source-badge-${escapeJobHtml(j._source || 'web3jobs')}">${escapeJobHtml(sourceLabel)}</span>
        </div>
        ${jobSkillBadge(j) ? `<div class="job-skill-row">${jobSkillBadge(j)}</div>` : ''}
        ${meta ? `<div class="job-board-meta">${meta}</div>` : ''}
        <div class="job-card-tags">
            ${tags.map(t => `<span class="job-tag">${escapeJobHtml(t)}</span>`).join('')}
        </div>
        <div class="job-card-actions">
            <a class="job-btn job-btn-secondary" href="${escapeJobHtml(j.applyUrl || '#')}" target="_blank" rel="noopener">
                <i class="fa-solid fa-up-right-from-square"></i> View / Apply
            </a>
        </div>`;
    return card;
}

function openSkillsEditor() {
    const current = getJobberSkills();
    const next = prompt(
        'Your jobber skills (comma-separated). These get sent to the AI to match against project gaps.\n\nExamples: Community Manager, Shiller, Meme Creator, Moderator, Twitter Spaces host, Telegram raid leader',
        current.join(', ')
    );
    if (next === null) return;
    const cleaned = next.split(',').map(s => s.trim()).filter(Boolean);
    if (cleaned.length) {
        setJobberSkills(cleaned);
        appendAiSystemNote(`Skills updated: ${cleaned.join(', ')}`);
    }
}

// ── AI panel extension for jobber mode ──────────────────────────────────────
function openAiPanelIfClosed() {
    if (typeof aiPopup !== 'undefined' && aiPopup && !aiPopup.classList.contains('active')) {
        try { openAiPanel(); } catch (_) {
            aiPopup.classList.add('active');
            if (typeof aiBot !== 'undefined' && aiBot) {
                aiBot.style.opacity = '0';
                aiBot.style.pointerEvents = 'none';
            }
        }
    }
}

function clearAiEmpty() {
    if (!aiBody) return;
    const empty = aiBody.querySelector('.ai-empty-state');
    if (empty) empty.remove();
}

function appendAiSystemNote(text) {
    openAiPanelIfClosed();
    clearAiEmpty();
    if (!aiBody) return;
    const note = document.createElement('div');
    note.className = 'ai-message ai-message-system';
    note.textContent = text;
    aiBody.appendChild(note);
    scrollChatToBottom(true);
}

function appendJobberCard(html) {
    openAiPanelIfClosed();
    clearAiEmpty();
    if (!aiBody) return;
    const wrap = document.createElement('div');
    wrap.className = 'jobber-ai-card';
    wrap.innerHTML = html;
    aiBody.appendChild(wrap);
    scrollChatToBottom(true);
    return wrap;
}

function appendJobberLoading(label) {
    openAiPanelIfClosed();
    clearAiEmpty();
    if (!aiBody) return null;
    const wrap = document.createElement('div');
    wrap.className = 'jobber-ai-card jobber-ai-loading';
    wrap.innerHTML = `<div class="jobber-loading-row"><div class="loading-spinner small"></div><span>${escapeJobHtml(label)}</span></div>`;
    aiBody.appendChild(wrap);
    scrollChatToBottom(true);
    return wrap;
}

async function runDevResearch(post) {
    const loader = appendJobberLoading(`Researching @${post.handle}…`);
    try {
        const r = await fetch('/api/dev-research', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify({ handle: post.handle }),
        });
        const data = await r.json();
        if (loader && loader.parentNode) loader.parentNode.removeChild(loader);
        if (!r.ok || data.ok === false) {
            appendAiSystemNote(`Dev research failed: ${data.error || ('HTTP ' + r.status)}`);
            return null;
        }
        appendJobberCard(renderDevResearchHtml(post, data));
        return data;
    } catch (err) {
        if (loader && loader.parentNode) loader.parentNode.removeChild(loader);
        appendAiSystemNote(`Dev research failed: ${err.message || err}`);
        return null;
    }
}

function renderDevResearchHtml(post, dev) {
    const rating = (dev.score && dev.score.rating) || 'Unknown';
    const ratingClass = rating === 'Reliable' ? 'rating-reliable'
        : rating === 'Risky' ? 'rating-risky' : 'rating-unknown';
    const launches = Array.isArray(dev.launches) ? dev.launches : [];

    const rows = launches.slice(0, 8).map(l => {
        const launched = l.launchedAt ? new Date(l.launchedAt).toISOString().slice(0, 10) : '—';
        const mc = l.currentMarketCap ? '$' + Math.round(l.currentMarketCap).toLocaleString() : '—';
        const statusBadge = l.status === 'active' ? '🟢 active'
            : l.status === 'fading' ? '🟡 fading' : '🔴 rugged';
        const link = l.dexUrl ? `<a href="${escapeJobHtml(l.dexUrl)}" target="_blank" rel="noopener">${escapeJobHtml(l.symbol)}</a>` : escapeJobHtml(l.symbol);
        return `<tr>
            <td>${link}</td>
            <td>${escapeJobHtml(l.name)}</td>
            <td>${launched}</td>
            <td>${mc}</td>
            <td>${statusBadge}</td>
        </tr>`;
    }).join('');

    const tableHtml = launches.length
        ? `<table class="dev-launch-table">
            <thead><tr><th>Symbol</th><th>Name</th><th>Launched</th><th>MC (now)</th><th>Status</th></tr></thead>
            <tbody>${rows}</tbody>
           </table>`
        : `<div class="dev-no-launches">No verifiable launches on DexScreener for @${escapeJobHtml(post.handle)}.</div>`;

    return `
        <div class="jobber-ai-head">
            <i class="fa-solid fa-magnifying-glass-chart"></i>
            <span>Dev Research · @${escapeJobHtml(post.handle)}</span>
            <span class="dev-rating ${ratingClass}">${escapeJobHtml(rating)}</span>
        </div>
        <div class="dev-rating-reason">${escapeJobHtml((dev.score && dev.score.reason) || '')}</div>
        ${tableHtml}
        <div class="dev-research-foot">
            <button class="job-btn job-btn-pitch jobber-followup-pitch" data-handle="${escapeJobHtml(post.handle)}" type="button">
                <i class="fa-solid fa-paper-plane"></i> Generate Pitch with this data
            </button>
        </div>`;
}

async function runPitchFlow(post) {
    // Step 1: dev research (or reuse what we just rendered — for simplicity, refetch; cached server-side).
    const loader = appendJobberLoading(`Building pitch for @${post.handle}…`);
    let dev = null;
    try {
        const r = await fetch('/api/dev-research', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify({ handle: post.handle }),
        });
        const data = await r.json();
        if (r.ok && data.ok !== false) dev = data;
    } catch (_) { /* keep going with null dev */ }

    try {
        const pitchRes = await fetch('/api/jobber-pitch', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify({
                post: {
                    handle: post.handle,
                    text: post.text,
                    hashtags: post.hashtags || [],
                },
                dev,
                skills: getJobberSkills(),
                dmOpen: post.dmOpen === true,
            }),
        });
        const pitch = await pitchRes.json();
        if (loader && loader.parentNode) loader.parentNode.removeChild(loader);
        if (!pitchRes.ok || pitch.ok === false) {
            appendAiSystemNote(`Pitch failed: ${pitch.error || ('HTTP ' + pitchRes.status)}`);
            return;
        }
        appendJobberCard(renderPitchHtml(post, dev, pitch));
    } catch (err) {
        if (loader && loader.parentNode) loader.parentNode.removeChild(loader);
        appendAiSystemNote(`Pitch failed: ${err.message || err}`);
    }
}

function renderPitchHtml(post, dev, pitch) {
    const opp = pitch.opportunity || 'WARM';
    const oppClass = opp === 'HOT' ? 'opp-hot' : opp === 'COLD' ? 'opp-cold' : 'opp-warm';
    const gaps = Array.isArray(pitch.gaps) ? pitch.gaps : [];
    const devRating = (dev && dev.score && dev.score.rating) || 'Unknown';

    const dmBlock = pitch.dmAvailable
        ? `<div class="pitch-block pitch-dm-active">
             <div class="pitch-block-head"><i class="fa-solid fa-envelope-open-text"></i> DM Pitch <span class="pitch-recommended">recommended (DM open)</span></div>
             <div class="pitch-block-body" id="pitchDmText">${escapeJobHtml(pitch.dmPitch || '')}</div>
             <button class="pitch-copy-btn" data-copy="dm">Copy DM</button>
           </div>`
        : `<div class="pitch-block pitch-dm-muted">
             <div class="pitch-block-head"><i class="fa-solid fa-envelope-circle-check"></i> DM Pitch <span class="pitch-muted-tag">DM locked — use reply</span></div>
             <div class="pitch-block-body" id="pitchDmText">${escapeJobHtml(pitch.dmPitch || '')}</div>
             <button class="pitch-copy-btn" data-copy="dm">Copy DM</button>
           </div>`;

    const replyBlock = !pitch.dmAvailable
        ? `<div class="pitch-block pitch-reply-active">
             <div class="pitch-block-head"><i class="fa-solid fa-comment-dots"></i> Public Reply <span class="pitch-recommended">recommended (DM locked)</span></div>
             <div class="pitch-block-body" id="pitchReplyText">${escapeJobHtml(pitch.replyPitch || '')}</div>
             <button class="pitch-copy-btn" data-copy="reply">Copy Reply</button>
           </div>`
        : `<div class="pitch-block pitch-reply-muted">
             <div class="pitch-block-head"><i class="fa-solid fa-comment-dots"></i> Public Reply <span class="pitch-muted-tag">optional</span></div>
             <div class="pitch-block-body" id="pitchReplyText">${escapeJobHtml(pitch.replyPitch || '')}</div>
             <button class="pitch-copy-btn" data-copy="reply">Copy Reply</button>
           </div>`;

    return `
        <div class="jobber-ai-head">
            <i class="fa-solid fa-paper-plane"></i>
            <span>Pitch · @${escapeJobHtml(post.handle)}</span>
            <span class="opp-badge ${oppClass}">${escapeJobHtml(opp)}</span>
        </div>
        <div class="pitch-summary">
            <div class="pitch-summary-row"><strong>Why ${escapeJobHtml(opp)}:</strong> ${escapeJobHtml(pitch.opportunityReason || '')}</div>
            <div class="pitch-summary-row"><strong>Dev rating:</strong> ${escapeJobHtml(devRating)}</div>
            ${gaps.length ? `<div class="pitch-summary-row"><strong>Gaps:</strong> ${gaps.map(g => `<span class="pitch-gap">${escapeJobHtml(g)}</span>`).join(' ')}</div>` : ''}
        </div>
        ${dmBlock}
        ${replyBlock}`;
}

// Delegated handlers for copy buttons & follow-up pitch button (inside AI panel)
document.addEventListener('click', (e) => {
    const copyBtn = e.target.closest('.pitch-copy-btn');
    if (copyBtn) {
        const which = copyBtn.getAttribute('data-copy');
        const block = copyBtn.closest('.pitch-block');
        const body = block?.querySelector('.pitch-block-body');
        const text = body?.textContent || '';
        if (text && navigator.clipboard) {
            navigator.clipboard.writeText(text).then(() => {
                const orig = copyBtn.textContent;
                copyBtn.textContent = 'Copied ✓';
                setTimeout(() => { copyBtn.textContent = orig; }, 1400);
            }).catch(() => {
                copyBtn.textContent = 'Copy failed';
            });
        }
        return;
    }
    const followup = e.target.closest('.jobber-followup-pitch');
    if (followup) {
        const handle = followup.getAttribute('data-handle');
        const post = lastJobItems.find(p => p.handle === handle);
        if (post) runPitchFlow(post);
    }
});

// React to data source switches — restore stats when leaving jobber mode
window.addEventListener('alpha:sourceChanged', (e) => {
    const src = e?.detail?.source;
    if (src && src !== 'xjob') {
        // Leaving X Scanner — stop the auto-poll
        stopXScanPoll();
        // Back to token stats view; let normal flow repopulate
        try { updateSidebarStats(applySidebarFilters(fetchedTokens)); } catch (_) {}
    }
    try { applyAiPanelMode(src); } catch (_) {}
});

// ── AI panel mode (degen vs jobber) ───────────────────────────────────────
const AI_MODES = {
    degen: {
        tagline: 'Ready to assist',
        placeholder: 'Ask anything or paste a CA...',
        emptyTitle: 'What can I help with?',
        emptyText: 'Drop a CA, ask about a token, or track whale activity',
        emptyIcon: '✦',
        chips: [
            { label: 'Scan a token', prompt: 'Scan a token' },
            { label: 'Top whales', prompt: 'Top whales' },
            { label: 'Explain conviction score', prompt: 'Explain conviction score' },
            { label: 'Market vibe', prompt: 'Market vibe' },
        ],
    },
    jobber: {
        tagline: 'jobber mode · live',
        placeholder: 'ask me anything — pitches, posts, vibe checks...',
        emptyTitle: 'yo, what we working with?',
        emptyText: 'paste a job post, ask which one to pitch, or get a DM written',
        emptyIcon: '💼',
        chips: [
            { label: 'which post should I pitch?', prompt: 'which of these posts is worth pitching right now?' },
            { label: 'write me a DM', prompt: 'help me write a DM pitch for the top post' },
            { label: 'spot the red flags', prompt: 'which of these posts look sketchy and why?' },
            { label: 'rate negotiation tips', prompt: 'how do I negotiate rate without sounding desperate?' },
        ],
    },
};

function applyAiPanelMode(src) {
    const mode = src === 'xjob' ? 'jobber' : 'degen';
    const cfg = AI_MODES[mode];
    if (!cfg) return;

    try { document.body.classList.toggle('ai-mode-jobber', mode === 'jobber'); } catch (_) {}

    const tl = document.querySelector('.ai-tagline');
    if (tl) tl.textContent = cfg.tagline;

    const input = document.getElementById('aiText');
    if (input) input.placeholder = cfg.placeholder;

    // Only swap the empty-state UI when it's currently showing (no active chat content)
    const empty = aiBody && aiBody.querySelector('.ai-empty-state');
    if (empty) {
        const iconEl = empty.querySelector('.ai-empty-icon');
        if (iconEl) iconEl.textContent = cfg.emptyIcon;
        const titleEl = empty.querySelector('h4');
        if (titleEl) titleEl.textContent = cfg.emptyTitle;
        const textEl = empty.querySelector('p');
        if (textEl) textEl.textContent = cfg.emptyText;
        const chipsWrap = empty.querySelector('.ai-quick-actions');
        if (chipsWrap) {
            chipsWrap.innerHTML = '';
            cfg.chips.forEach(c => {
                const btn = document.createElement('button');
                btn.className = 'quick-action-btn';
                btn.setAttribute('data-prompt', c.prompt);
                btn.textContent = c.label;
                btn.addEventListener('click', () => {
                    const ti = document.getElementById('aiText');
                    if (ti) ti.value = c.prompt;
                    try { sendMessage(); } catch (_) {}
                });
                chipsWrap.appendChild(btn);
            });
        }
    }
}

// Initial sync on page load
try {
    const initSrc = (function(){ try{ return localStorage.getItem('alpha_data_source') || 'dex'; }catch(e){return 'dex';} })();
    applyAiPanelMode(initSrc);
    try { updateFeedChrome(initSrc); } catch (_) {}
} catch (_) {}

/* Mobile feed-strip help — one-tap plain-language explainer for each mode */
(function () {
    const hintBtn = document.getElementById('feedStripHint');
    if (!hintBtn) return;
    hintBtn.addEventListener('click', () => {
        let src = 'dex';
        try { src = localStorage.getItem('alpha_data_source') || 'dex'; } catch (_) {}
        const ui = (typeof SOURCE_UI !== 'undefined' && SOURCE_UI[src]) ? SOURCE_UI[src] : null;
        const msg = ui ? ui.hint : 'Switch feeds with the bottom tabs. Tap a token for chart + AI grade.';
        // Lightweight toast if available; otherwise alert is fine for beta
        const existing = document.getElementById('feedHintToast');
        if (existing) existing.remove();
        const toast = document.createElement('div');
        toast.id = 'feedHintToast';
        toast.className = 'feed-hint-toast';
        toast.setAttribute('role', 'status');
        toast.textContent = msg;
        document.body.appendChild(toast);
        requestAnimationFrame(() => toast.classList.add('show'));
        setTimeout(() => {
            toast.classList.remove('show');
            setTimeout(() => toast.remove(), 280);
        }, 4200);
    });
})();

/* ============================================================ */
/* ============ Step 6 — Bottom nav: click → setSource() ====== */
/* Reuses existing setSource() / applySourceActive() — no rewrite. */
/* ============================================================ */

(function () {
    const bottomNav = document.getElementById('bottomNav');
    if (!bottomNav) return;

    const tabs = bottomNav.querySelectorAll('.bottom-nav-tab');

    function syncBottomNavActive(src) {
        tabs.forEach(tab => {
            tab.classList.toggle('active', tab.getAttribute('data-source') === src);
        });
    }

    tabs.forEach(tab => {
        tab.addEventListener('click', () => {
            const src = tab.getAttribute('data-source');
            if (!src) return;
            try {
                if (typeof setSource === 'function') setSource(src);
            } catch (err) {
                console.warn('bottom-nav setSource failed', err);
            }
        });
    });

    // "You" tab is a plain <a href="/settings"> (no data-source), so the loop
    // above skips it and it never lights up. Mark it active on click for
    // feedback before the navigation lands, and clear any source-tab active.
    const youTab = bottomNav.querySelector('a[href="/settings"], a[href^="/settings"]');
    if (youTab) {
        youTab.addEventListener('click', () => {
            tabs.forEach(t => t.classList.remove('active'));
            document.getElementById('bottomNavAi')?.classList.remove('active');
            youTab.classList.add('active');
        });
    }

    // AI tab: toggles the chat bottom sheet. Active state is mirrored by
    // openAiPanel/closeAiPanel so it stays correct however the sheet closes
    // (X, backdrop, Escape, swipe).
    const aiTab = document.getElementById('bottomNavAi');
    if (aiTab) {
        aiTab.addEventListener('click', () => {
            const open = document.getElementById('aiPopup')?.classList.contains('active');
            try { open ? closeAiPanel() : openAiPanel(); }
            catch (err) { console.warn('bottom-nav AI toggle failed', err); }
        });
    }

    // Stay in sync with any source change (sidebar, programmatic, etc.)
    window.addEventListener('alpha:sourceChanged', (e) => {
        const src = e && e.detail && e.detail.source;
        if (src) syncBottomNavActive(src);
    });
})();

/* ============================================================ */
/* ============ Step 7 — Filter bottom sheet open/close ======= */
/* Filter icon opens it. X / overlay / Esc closes it. Sheet     */
/* toggles mirror sidebar toggles so existing filter logic is   */
/* reused, not rewritten. Skill chips wire to getJobberSkills/  */
/* setJobberSkills.                                             */
/* ============================================================ */

(function () {
    const trigger  = document.getElementById('navMobileFilterBtn');
    const sheet    = document.getElementById('filterSheet');
    const overlay  = document.getElementById('filterSheetOverlay');
    const closeBtn = document.getElementById('filterSheetClose');
    const chipsWrap = document.getElementById('fsSkillsChips');
    if (!sheet || !overlay) return; // page without mobile markup

    const pairs = [
        { sheet: 'fsToggleTwitter',   sidebar: 'toggleTwitter'   },
        { sheet: 'fsToggleTelegram',  sidebar: 'toggleTelegram'  },
        { sheet: 'fsToggleWebsite',   sidebar: 'toggleWebsite'   },
        { sheet: 'fsToggleNew',       sidebar: 'toggleNew'       },
        { sheet: 'fsToggleHideSpam',  sidebar: 'toggleHideSpam'  },
    ];

    function syncSheetTogglesFromSidebar() {
        pairs.forEach(p => {
            const sb = document.getElementById(p.sidebar);
            const fs = document.getElementById(p.sheet);
            if (sb && fs) fs.checked = !!sb.checked;
        });
    }

    function syncSkillChips() {
        if (!chipsWrap) return;
        let current = [];
        try {
            if (typeof getJobberSkills === 'function') current = getJobberSkills() || [];
        } catch (_) {}
        const set = new Set(current.map(s => String(s).toLowerCase()));
        chipsWrap.querySelectorAll('.fs-skill-chip').forEach(chip => {
            const skill = chip.getAttribute('data-skill') || '';
            chip.classList.toggle('active', set.has(skill.toLowerCase()));
        });
    }

    function openSheet() {
        syncSheetTogglesFromSidebar();
        syncSkillChips();
        // Mirror current pause state into the sheet toggle
        const fsPause = document.getElementById('fsTogglePause');
        if (fsPause) fsPause.checked = !!isPaused;
        sheet.setAttribute('aria-hidden', 'false');
        overlay.classList.add('open');
        sheet.classList.add('open');
        document.body.classList.add('filter-sheet-open');
    }

    function closeSheet() {
        sheet.setAttribute('aria-hidden', 'true');
        overlay.classList.remove('open');
        sheet.classList.remove('open');
        document.body.classList.remove('filter-sheet-open');
    }

    if (trigger)  trigger.addEventListener('click', openSheet);
    if (closeBtn) closeBtn.addEventListener('click', closeSheet);
    overlay.addEventListener('click', closeSheet);
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && sheet.classList.contains('open')) closeSheet();
    });

    // Mirror sheet toggle changes → sidebar toggles → fire change so existing
    // filter handlers run untouched.
    pairs.forEach(p => {
        const fs = document.getElementById(p.sheet);
        if (!fs) return;
        fs.addEventListener('change', () => {
            const sb = document.getElementById(p.sidebar);
            if (!sb) return;
            if (sb.checked !== fs.checked) {
                sb.checked = fs.checked;
                sb.dispatchEvent(new Event('change', { bubbles: true }));
            }
        });
    });

    // Skill chips — toggle in/out of stored jobber skills
    if (chipsWrap) {
        chipsWrap.addEventListener('click', (e) => {
            const chip = e.target.closest('.fs-skill-chip');
            if (!chip) return;
            const skill = chip.getAttribute('data-skill');
            if (!skill) return;
            let current = [];
            try {
                if (typeof getJobberSkills === 'function') current = getJobberSkills() || [];
            } catch (_) {}
            const idx = current.findIndex(s => String(s).toLowerCase() === skill.toLowerCase());
            const willBeActive = idx < 0;
            if (idx >= 0) current.splice(idx, 1);
            else current.push(skill);
            try {
                if (typeof setJobberSkills === 'function') setJobberSkills(current);
            } catch (_) {}
            chip.classList.toggle('active', willBeActive);
        });
    }

    // Also reflect sidebar-side toggle changes back into the sheet if it is open
    // (covers the edge case where the user opens the sidebar drawer on a hybrid
    // device and changes a toggle while the sheet sits underneath).
    pairs.forEach(p => {
        const sb = document.getElementById(p.sidebar);
        if (!sb) return;
        sb.addEventListener('change', () => {
            if (!sheet.classList.contains('open')) return;
            const fs = document.getElementById(p.sheet);
            if (fs && fs.checked !== sb.checked) fs.checked = sb.checked;
        });
    });

    // Pause auto-refresh — mobile-only control (desktop uses .pause-resume-btn)
    const fsPause = document.getElementById('fsTogglePause');
    if (fsPause) {
        fsPause.addEventListener('change', () => {
            try {
                if (typeof setPaused === 'function') setPaused(fsPause.checked);
                else isPaused = fsPause.checked;
            } catch (err) {
                console.warn('filter-sheet pause toggle failed', err);
            }
        });
    }
})();

/* ============================================================ */
/* ============ Step 8 — Sync bottom nav active on load ======= */
/* applySourceActive() ran at line ~362 before our Step 6        */
/* listener was registered, so the initial alpha:sourceChanged   */
/* event was missed. Read the persisted source once and mark.    */
/* ============================================================ */

(function () {
    const bottomNav = document.getElementById('bottomNav');
    if (!bottomNav) return;
    let saved = 'dex';
    try { saved = localStorage.getItem('alpha_data_source') || 'dex'; } catch (_) {}
    bottomNav.querySelectorAll('.bottom-nav-tab').forEach(tab => {
        tab.classList.toggle('active', tab.getAttribute('data-source') === saved);
    });
})();

