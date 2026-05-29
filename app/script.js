let fetchedTokens = [];
// Track when each token id was first seen, to compute arrival rate (Ø/MIN)
const tokensFirstSeen = new Map();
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
        if (filters.hideSpam && (item.rugRisk === 'EXTREME' || item.score < 30)) return false;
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
    const filteredItems = applySidebarFilters(fetchedTokens);
    renderTokens(filteredItems);
    updateSidebarStats(filteredItems);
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

// PAUSE/RESUME BUTTON
const pauseBtn = document.querySelector('.pause-resume-btn');
if (pauseBtn) {
    pauseBtn.addEventListener('click', () => {
        isPaused = !isPaused;
        pauseBtn.textContent = isPaused ? 'Resume' : 'Pause';
        pauseBtn.style.background = isPaused ? 'var(--green-dark)' : 'var(--button-bg)';
        pauseBtn.style.color = isPaused ? 'var(--green-primary)' : 'var(--text-secondary)';
        updateRefreshTimer();
        console.log(isPaused ? 'Paused auto-refresh' : 'Resumed auto-refresh');
    });
}

// DATA SOURCE SWITCHING (pump.fun <-> DexScreener)
const pumpBtn = document.querySelector('.pump-btn');
const dexBtn = document.querySelector('.dex-btn');

function applySourceActive(src){
    if(pumpBtn) pumpBtn.classList.toggle('active', src === 'pump');
    if(dexBtn) dexBtn.classList.toggle('active', src === 'dex');
    try { localStorage.setItem('alpha_data_source', src); } catch(e) {}
    // notify other parts of the app
    window.dispatchEvent(new CustomEvent('alpha:sourceChanged', { detail: { source: src } }));
}

function fetchTokens(src, silent = false) {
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
                applyFiltersAndRender();
            } else {
                fetchedTokens = [];
                applyFiltersAndRender();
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
    main.innerHTML = '';
    const grid = document.createElement('div');
    grid.className = 'tokens-grid';

    items.forEach(it => {
        const card = document.createElement('div');
        card.className = 'token-card';

        // Header with logo and title (position relative for absolute score)
        const header = document.createElement('div');
        header.className = 'token-header';
        header.style.position = 'relative';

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
            
            header.appendChild(img);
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
            header.appendChild(placeholder);
        }

        // Title section (without score - score will be absolute positioned)
        const title = document.createElement('div');
        title.className = 'token-title';
        title.style.flex = '1';
        title.style.paddingRight = '70px'; // Make room for score
        
        // Name (simple, no score here)
        const name = document.createElement('div');
        name.className = 'token-name';
        name.textContent = `${it.name || it.symbol || ''} ${it.baseSymbol ? '$' + it.baseSymbol : ''}`;
        title.appendChild(name);
        
        // Meta info with rug risk indicator
        const meta = document.createElement('div');
        meta.className = 'token-meta';
        
        const timeInfo = `${it.pairCreatedAt ? timeAgoShort(it.pairCreatedAt) : 'New'} • ${it.pairAddress ? it.pairAddress.slice(0, 4) + '…' + it.pairAddress.slice(-4) : it.chainId || ''}`;
        
        // Add rug risk indicator
        const rugRisk = it.rugRisk || 'UNKNOWN';
        const rugRiskScore = it.rugRiskScore || 0;
        let riskEmoji = '⚠️';
        let riskColor = '#ff9800';
        
        if (rugRisk === 'EXTREME') {
            riskEmoji = '🚨';
            riskColor = '#f44336';
        } else if (rugRisk === 'HIGH') {
            riskEmoji = '⚠️';
            riskColor = '#ff5722';
        } else if (rugRisk === 'MEDIUM') {
            riskEmoji = '⚡';
            riskColor = '#ff9800';
        } else if (rugRisk === 'LOW') {
            riskEmoji = '✓';
            riskColor = '#4caf50';
        } else if (rugRisk === 'MINIMAL') {
            riskEmoji = '✓✓';
            riskColor = '#00e676';
        }
        
        meta.innerHTML = `${timeInfo} <span style="color: ${riskColor}; font-weight: 600;" title="Rug Risk: ${rugRisk} (${rugRiskScore}/100)">${riskEmoji} ${rugRisk}</span>`;
        title.appendChild(meta);
        
        header.appendChild(title);
        
        // Score badge in top-right corner (absolute positioned)
        const score = it.score || 0;
        
        if (score > 0) {
            const scoreContainer = document.createElement('div');
            scoreContainer.style.position = 'absolute';
            scoreContainer.style.top = '0';
            scoreContainer.style.right = '0';
            scoreContainer.style.display = 'flex';
            scoreContainer.style.flexDirection = 'column';
            scoreContainer.style.alignItems = 'center';
            scoreContainer.style.gap = '4px';
            
            const sb = document.createElement('div');
            sb.className = 'score-badge';
            sb.textContent = score;
            sb.title = `Conviction Score: ${score}/100`;
            sb.style.fontSize = '1.3rem';
            sb.style.fontWeight = '700';
            sb.style.marginBottom = '0';
            
            scoreContainer.appendChild(sb);
            header.appendChild(scoreContainer);
        }
        
        card.appendChild(header);

        // Stats
        const stats = document.createElement('div');
        stats.className = 'token-stats';
        const txs = document.createElement('span'); 
        txs.innerHTML = `<i class="fa-solid fa-bolt"></i> ${it.txns && it.txns.h24 ? (it.txns.h24.buys + it.txns.h24.sells || 0) : '0'} txs`;
        const vol = document.createElement('span'); 
        vol.innerHTML = `<i class="fa-solid fa-chart-simple"></i> $${(it.volume24h !== null && it.volume24h !== undefined) ? formatNumber(it.volume24h) : '-'}`;
        const mc = document.createElement('span'); 
        mc.innerHTML = `<i class="fa-solid fa-sack-dollar"></i> $${(it.fdv !== null && it.fdv !== undefined) ? formatNumber(it.fdv) : '-'} MC`;
        stats.appendChild(txs); stats.appendChild(vol); stats.appendChild(mc);
        card.appendChild(stats);

        // Actions
        const actions = document.createElement('div'); 
        actions.className = 'token-actions';
        
        // Twitter button
        const btnTwitter = document.createElement('a'); 
        btnTwitter.className = 'btn btn-sm';
        if(it.twitter) {
            btnTwitter.innerHTML = '<i class="fa-brands fa-twitter"></i> Twitter';
            btnTwitter.href = it.twitter;
            btnTwitter.target = '_blank';
            btnTwitter.rel = 'noopener noreferrer';
        } else {
            btnTwitter.innerHTML = '<i class="fa-solid fa-ban"></i> No Twitter';
            btnTwitter.href = '#';
            btnTwitter.style.opacity = '0.5';
            btnTwitter.style.pointerEvents = 'none';
        }
        
        // Telegram button
        const btnTelegram = document.createElement('a'); 
        btnTelegram.className = 'btn btn-sm';
        if(it.telegram) {
            btnTelegram.innerHTML = '<i class="fa-brands fa-telegram"></i> Telegram';
            btnTelegram.href = it.telegram;
            btnTelegram.target = '_blank';
            btnTelegram.rel = 'noopener noreferrer';
        } else {
            btnTelegram.innerHTML = '<i class="fa-solid fa-ban"></i> No Telegram';
            btnTelegram.href = '#';
            btnTelegram.style.opacity = '0.5';
            btnTelegram.style.pointerEvents = 'none';
        }
        
        // Website button
        const btnWebsite = document.createElement('a'); 
        btnWebsite.className = 'btn btn-sm';
        if(it.website) {
            btnWebsite.innerHTML = '<i class="fa-solid fa-globe"></i> Website';
            btnWebsite.href = it.website;
            btnWebsite.target = '_blank';
            btnWebsite.rel = 'noopener noreferrer';
        } else {
            btnWebsite.innerHTML = '<i class="fa-solid fa-ban"></i> No Website';
            btnWebsite.href = '#';
            btnWebsite.style.opacity = '0.5';
            btnWebsite.style.pointerEvents = 'none';
        }
        
        // Copy CA button — copy the full token mint (baseTokenAddress), not the pool/pair address
        const fullCa = it.baseTokenAddress || it.pairAddress || '';
        const btnCopy = document.createElement('button');
        btnCopy.className = 'btn btn-sm';
        btnCopy.dataset.ca = fullCa;
        btnCopy.innerHTML = '<i class="fa-solid fa-clipboard"></i> Copy CA';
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
                btnCopy.innerHTML = '<i class="fa-solid fa-check"></i> Copied!';
                setTimeout(() => { btnCopy.innerHTML = '<i class="fa-solid fa-clipboard"></i> Copy CA'; }, 2000);
            } catch (e) {
                console.error('Copy CA failed', e);
            }
        });

        actions.appendChild(btnTwitter); 
        actions.appendChild(btnTelegram); 
        actions.appendChild(btnWebsite); 
        actions.appendChild(btnCopy);
        
        card.appendChild(actions);
        grid.appendChild(card);
    });

    main.appendChild(grid);
}

function formatNumber(n){ if(n === null || n === undefined) return '-'; return Number(n).toLocaleString(undefined, { maximumFractionDigits: 2 }); }
function timeAgoShort(ts){ const d = Date.now() - (ts || Date.now()); const s = Math.floor(d/1000); if(s<60) return `${s}s ago`; const m=Math.floor(s/60); if(m<60) return `${m}m ago`; const h=Math.floor(m/60); if(h<24) return `${h}h ago`; const day=Math.floor(h/24); return `${day}d ago`; }

// Ai pop up script
const aiBot = document.getElementById("aiBot");
const aiPopup = document.getElementById("aiPopup");
const closeAi = document.getElementById("closeAi");

const sendAi = document.getElementById("sendAi");
const aiText = document.getElementById("aiText");
const aiBody = document.querySelector(".ai-body");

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
                // Verdict badge
                const verdictMatch = (item.text || '').match(/\b(STRONG SETUP|MODERATE|WEAK|AVOID)\b/i);
                if (verdictMatch) {
                    const verdict = verdictMatch[1].toUpperCase();
                    const colors = { 'STRONG SETUP': '#00e676', 'MODERATE': '#ffeb3b', 'WEAK': '#ff9800', 'AVOID': '#f44336' };
                    const badge = document.createElement('div');
                    badge.style.cssText = `display:inline-block;padding:4px 12px;border-radius:20px;font-weight:700;font-size:0.8rem;margin:4px 0;background:rgba(0,0,0,0.3);border:1px solid ${colors[verdict]||'#888'};color:${colors[verdict]||'#888'}`;
                    badge.textContent = verdict;
                    aiBody.appendChild(badge);
                }
            }
            const bubble = createChatBubble(item.role === 'assistant' ? 'assistant' : 'user', item.text);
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
    const payload = { message, contractAddress: ca || undefined };

    const res = await fetch('/api/ai', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
    });

    if (!res.ok) {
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

async function sendMessage() {
    const message = aiText.value.trim();
    if (!message) return;

    appendMessage('user', message);
    aiText.value = '';
    aiText.focus();

    const typing = addTypingIndicator();

    try {
        const response = await fetchAiResponse(message);
        removeTypingIndicator(typing);
        renderAiResponse(response);
    } catch (err) {
        removeTypingIndicator(typing);
        appendMessage('assistant', `Live AI analysis unavailable: ${err.message}`);
    }
}

/* OPEN / CLOSE POPUP */

aiBot.addEventListener("click", () => {
    aiPopup.classList.toggle("active");
    if (aiPopup.classList.contains('active')) {
        setTimeout(() => {
            scrollChatToBottom();
            aiText.focus();
        }, 120);
    }
});

closeAi.addEventListener("click", () => {
    aiPopup.classList.remove("active");
});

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
            hint.style.cssText = 'font-size:0.75rem;color:var(--green-primary);padding:4px 8px;background:rgba(0,230,118,0.08);border-radius:6px;margin-top:4px;display:flex;align-items:center;gap:6px;';
            hint.innerHTML = `<i class="fa-solid fa-magnifying-glass-dollar"></i> Contract detected — press Enter for deep analysis`;
            aiText.parentNode.appendChild(hint);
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
