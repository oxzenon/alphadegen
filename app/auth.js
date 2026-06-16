// Google auth for AlphaDegen — vanilla JS, no React, no build step.
//
// Uses Google Identity Services (GIS). The GIS client library is loaded from
// https://accounts.google.com/gsi/client (script tag in the HTML); this file
// only initializes it and posts the resulting ID token to our backend.
//
// Flow:
//   1. on page load, find every `[data-google-login]` button and overlay an
//      invisible (opacity 0) Google-rendered button on top of it. Google's
//      button captures clicks and shows the proper account-picker popup —
//      One Tap (`prompt()`) is unreliable on small screens and gets
//      auto-suppressed when the user has multiple accounts.
//   2. on success, GIS calls our `callback` with { credential: <id-token> }
//   3. we POST that ID token to /api/auth/google/verify; the backend verifies
//      it via Google's JWKS and sets the same session cookie everything else
//      already uses (no need to keep a Bearer token around).
//
// IMPORTANT: the origin we serve from MUST be added to "Authorized JavaScript
// origins" for the OAuth client in the Google Cloud Console, otherwise GIS
// will refuse to render the button.
//
// Surface exposed to the rest of the app:
//   window.AlphaAuth.loginWithGoogle()  — fallback prompt() if no overlay button
//   window.AlphaAuth.logout()           — clears local cached user + cookie
//   window.AlphaAuth.getToken()         — kept for back-compat, always null
//   window.AlphaAuth.getUser()          — last-known user object (or null)
//   window.AlphaAuth.onReady(fn)        — fires once GIS is loaded + configured

(function () {
  const USER_KEY = 'google:user';
  const GIS_SCRIPT_URL = 'https://accounts.google.com/gsi/client';
  const LANDING_PATHS = ['/', '/index.html', '/landing', '/landing/', '/landing/index.html'];

  const state = {
    clientId: null,
    ready: false,
    readyWaiters: [],
    user: safeParse(localStorage.getItem(USER_KEY)),
    initError: null,
  };

  function safeParse(raw) {
    try { return raw ? JSON.parse(raw) : null; } catch { return null; }
  }
  function setUser(user) {
    state.user = user;
    if (user) localStorage.setItem(USER_KEY, JSON.stringify(user));
    else localStorage.removeItem(USER_KEY);
    window.dispatchEvent(new CustomEvent('alpha-auth-change', { detail: { user } }));
  }

  const originalFetch = window.fetch.bind(window);

  async function fetchClientId() {
    try {
      const r = await originalFetch('/api/config', { credentials: 'same-origin' });
      if (!r.ok) return null;
      const j = await r.json();
      return j && j.googleClientId ? j.googleClientId : null;
    } catch { return null; }
  }

  function loadGisScript() {
    return new Promise((resolve, reject) => {
      if (window.google && window.google.accounts && window.google.accounts.id) {
        resolve();
        return;
      }
      const existing = document.querySelector(`script[src="${GIS_SCRIPT_URL}"]`);
      if (existing) {
        existing.addEventListener('load', () => resolve());
        existing.addEventListener('error', () => reject(new Error('GIS script failed to load')));
        return;
      }
      const s = document.createElement('script');
      s.src = GIS_SCRIPT_URL;
      s.async = true;
      s.defer = true;
      s.onload = () => resolve();
      s.onerror = () => reject(new Error('GIS script failed to load'));
      document.head.appendChild(s);
    });
  }

  // Inject the CSS once that forces Google's rendered button to stretch to
  // fill the overlay container. Google sizes the iframe based on the `width`
  // option only, so without this rule click-targets are narrower than the
  // visible custom button.
  function injectOverlayCss() {
    if (document.getElementById('google-overlay-css')) return;
    const s = document.createElement('style');
    s.id = 'google-overlay-css';
    s.textContent = `
      [data-google-overlay] {
        position: absolute;
        inset: 0;
        opacity: 0;
        z-index: 2;
        cursor: pointer;
        display: flex;
        align-items: center;
        justify-content: center;
      }
      [data-google-overlay] > div,
      [data-google-overlay] iframe {
        width: 100% !important;
        height: 100% !important;
        max-width: none !important;
      }
    `;
    document.head.appendChild(s);
  }

  // Render an invisible Google button overlay on top of every custom
  // [data-google-login] button. Clicks on the custom button land on the
  // Google button instead → proper popup with account chooser.
  function attachOverlays() {
    injectOverlayCss();
    const buttons = document.querySelectorAll('[data-google-login]');
    buttons.forEach(btn => {
      if (btn.dataset.googleOverlayAttached === '1') return;
      btn.dataset.googleOverlayAttached = '1';

      // Parent must be positioned so the overlay's inset:0 works.
      const cs = window.getComputedStyle(btn);
      if (cs.position === 'static') btn.style.position = 'relative';
      btn.style.overflow = 'hidden';

      const overlay = document.createElement('div');
      overlay.dataset.googleOverlay = '1';
      btn.appendChild(overlay);

      const width = Math.min(400, Math.max(200, btn.offsetWidth || 320));
      try {
        window.google.accounts.id.renderButton(overlay, {
          type: 'standard',
          theme: 'outline',
          size: 'large',
          text: 'continue_with',
          shape: 'rectangular',
          logo_alignment: 'left',
          width,
        });
      } catch (err) {
        console.warn('[auth] renderButton failed:', err);
        try { btn.removeChild(overlay); } catch { /* ignore */ }
        delete btn.dataset.googleOverlayAttached;
      }
    });
  }

  async function init() {
    let clientId;
    try {
      clientId = await fetchClientId();
    } catch (err) {
      state.initError = 'Failed to fetch /api/config (' + (err && err.message ? err.message : err) + ').';
      console.warn('[auth]', state.initError);
      finishReady();
      return;
    }
    if (!clientId) {
      state.initError = 'GOOGLE_CLIENT_ID is not set on the server. Add it to backend/backend/.env and restart the backend.';
      console.warn('[auth]', state.initError);
      finishReady();
      return;
    }
    state.clientId = clientId;

    try {
      await loadGisScript();
    } catch (err) {
      state.initError = 'Google Identity Services failed to load: ' + (err && err.message ? err.message : err);
      console.warn('[auth]', state.initError);
      finishReady();
      return;
    }

    try {
      window.google.accounts.id.initialize({
        client_id: clientId,
        callback: handleCredentialResponse,
        ux_mode: 'popup',
        auto_select: false,
        cancel_on_tap_outside: true,
      });
    } catch (err) {
      state.initError = 'google.accounts.id.initialize threw: ' + (err && err.message ? err.message : err);
      console.warn('[auth]', state.initError);
      finishReady();
      return;
    }

    // Attach overlays once the DOM is ready (it usually is by now since
    // auth.js is loaded near </body>, but be defensive in case it isn't).
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', attachOverlays, { once: true });
    } else {
      attachOverlays();
    }

    // Re-attach when new login buttons appear (e.g. SPA route changes that
    // swap the auth modal in/out). MutationObserver is cheap on the body
    // when the callback short-circuits on the dataset flag.
    const mo = new MutationObserver(() => attachOverlays());
    mo.observe(document.body, { childList: true, subtree: true });

    finishReady();

    if (!state.user) {
      try {
        const r = await originalFetch('/api/auth/verify', { credentials: 'same-origin' });
        if (r.ok) {
          const data = await r.json();
          if (data && data.authenticated) setUser({ email: data.email || '' });
        }
      } catch { /* offline — keep stored user */ }
    }
  }

  function finishReady() {
    state.ready = true;
    state.readyWaiters.splice(0).forEach(fn => fn());
  }
  function onReady(fn) {
    if (state.ready) fn();
    else state.readyWaiters.push(fn);
  }
  function ensureReady() {
    return new Promise(resolve => onReady(resolve));
  }

  // Decide where to send the user after a successful sign-in. If they're
  // already on a protected page (e.g. they got bounced to /login from
  // /dashboard/foo), honor that. Otherwise — including from the landing
  // page — always go to /dashboard.
  function postLoginRedirect() {
    const stored = sessionStorage.getItem('google:returnTo');
    sessionStorage.removeItem('google:returnTo');
    if (stored && stored !== '/' && !LANDING_PATHS.includes(stored.split('?')[0])) {
      return stored;
    }
    return '/dashboard';
  }

  async function handleCredentialResponse(response) {
    const credential = response && response.credential;
    if (!credential) {
      console.warn('[auth] GIS callback fired without credential');
      return;
    }
    try {
      const r = await originalFetch('/api/auth/google/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ credential }),
      });
      const data = await r.json();
      if (!r.ok || !data.authenticated) {
        throw new Error(data.error || 'Backend rejected the Google credential.');
      }
      setUser(data.user);
      window.location.assign(postLoginRedirect());
    } catch (err) {
      console.error('[auth] verify failed:', err);
      alert('Google sign-in failed: ' + (err && err.message ? err.message : 'unknown error'));
    }
  }

  // Fallback only — the overlay button is the primary path. This is used if
  // a caller invokes loginWithGoogle() programmatically before overlays are
  // attached, or on a page that doesn't have a `[data-google-login]` button.
  async function loginWithGoogle() {
    await ensureReady();
    if (!state.clientId || !(window.google && window.google.accounts && window.google.accounts.id)) {
      const detail = state.initError ||
        'Google Identity Services never initialized. Open the browser console for the warning logged at page load.';
      alert('Cannot start Google sign-in.\n\n' + detail);
      return null;
    }
    // Only record return path if it's a protected page — never the landing.
    const path = window.location.pathname;
    if (path && !LANDING_PATHS.includes(path)) {
      sessionStorage.setItem('google:returnTo', path + window.location.search);
    }
    try {
      window.google.accounts.id.prompt();
    } catch (err) {
      console.error('[auth] prompt failed:', err);
      throw new Error(
        'Google could not open the sign-in chooser. Most common cause: "' +
        window.location.origin + '" is not added to "Authorized JavaScript origins" ' +
        'for the OAuth client in the Google Cloud Console. (Underlying: ' +
        (err && err.message ? err.message : err) + ')'
      );
    }
    return null;
  }

  async function logout() {
    setUser(null);
    try {
      if (window.google && window.google.accounts && window.google.accounts.id &&
          typeof window.google.accounts.id.disableAutoSelect === 'function') {
        window.google.accounts.id.disableAutoSelect();
      }
    } catch { /* ignore */ }
  }

  window.AlphaAuth = {
    loginWithGoogle,
    logout,
    getToken: () => null,
    getUser: () => state.user,
    onReady,
  };

  init().catch(err => {
    console.warn('[auth] init failed:', err);
    finishReady();
  });
})();
