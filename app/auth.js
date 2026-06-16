// Google auth for AlphaDegen — vanilla JS, no React, no build step.
//
// Uses Google Identity Services (GIS). The GIS client library is loaded from
// https://accounts.google.com/gsi/client (script tag in the HTML); this file
// only initializes it and posts the resulting ID token to our backend.
//
// Flow:
//   1. user clicks "Continue with Google"
//   2. google.accounts.id.prompt() shows the Google One Tap / sign-in chooser
//   3. on success, GIS calls our `callback` with { credential: <id-token> }
//   4. we POST that ID token to /api/auth/google/verify; the backend verifies
//      it via Google's JWKS and sets the same session cookie everything else
//      already uses (no need to keep a Bearer token around).
//
// IMPORTANT: the origin we serve from MUST be added to "Authorized JavaScript
// origins" for the OAuth client in the Google Cloud Console, otherwise GIS
// will refuse to render the prompt.
//
// Surface exposed to the rest of the app:
//   window.AlphaAuth.loginWithGoogle()  — opens the GIS chooser
//   window.AlphaAuth.logout()           — clears local cached user + cookie
//   window.AlphaAuth.getToken()         — kept for back-compat, always null
//   window.AlphaAuth.getUser()          — last-known user object (or null)
//   window.AlphaAuth.onReady(fn)        — fires once GIS is loaded + configured

(function () {
  const USER_KEY = 'google:user';
  const GIS_SCRIPT_URL = 'https://accounts.google.com/gsi/client';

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
      const returnTo = sessionStorage.getItem('google:returnTo') || '/dashboard';
      sessionStorage.removeItem('google:returnTo');
      window.location.assign(returnTo);
    } catch (err) {
      console.error('[auth] verify failed:', err);
      alert('Google sign-in failed: ' + (err && err.message ? err.message : 'unknown error'));
    }
  }

  async function loginWithGoogle() {
    await ensureReady();
    if (!state.clientId || !(window.google && window.google.accounts && window.google.accounts.id)) {
      const detail = state.initError ||
        'Google Identity Services never initialized. Open the browser console for the warning logged at page load.';
      alert('Cannot start Google sign-in.\n\n' + detail);
      return null;
    }
    sessionStorage.setItem('google:returnTo', window.location.pathname + window.location.search);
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
