// Google auth for AlphaDegen — OAuth 2.0 implicit flow for ID tokens.
//
// Why not GIS (Google Identity Services)?
//   • prompt() shows One Tap, which gets auto-suppressed on mobile and when
//     the user has multiple Google accounts.
//   • renderButton() works on desktop but its cross-origin iframe doesn't
//     reliably catch taps on small screens, and `ux_mode:'popup'` is
//     blocked by mobile browsers' popup blockers.
//
// What we do instead:
//   1. user clicks "Continue with Google"
//   2. we redirect to https://accounts.google.com/o/oauth2/v2/auth with
//      response_type=id_token + prompt=select_account → Google shows their
//      full branded account picker (the one with your alphadegen logo)
//   3. Google redirects back to <origin>/ with #id_token=...&state=...
//   4. this file detects that fragment on next page load, POSTs the ID token
//      to /api/auth/google/verify (which validates signature + audience via
//      JWKS), then redirects to /dashboard.
//
// IMPORTANT — Google Cloud Console setup:
//   • Authorized JavaScript origins:  https://<your origin>     (no slash)
//   • Authorized redirect URIs:       https://<your origin>/    (with slash)
//
// Surface exposed to the rest of the app:
//   window.AlphaAuth.loginWithGoogle()  — kicks off the redirect
//   window.AlphaAuth.logout()           — clears local cached user + cookie
//   window.AlphaAuth.getToken()         — kept for back-compat, always null
//   window.AlphaAuth.getUser()          — last-known user object (or null)
//   window.AlphaAuth.onReady(fn)        — fires once /api/config is fetched

(function () {
  const USER_KEY = 'google:user';
  const LANDING_PATHS = ['/', '/index.html', '/landing', '/landing/', '/landing/index.html'];
  const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';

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
  function randomHex(bytes) {
    const arr = new Uint8Array(bytes);
    crypto.getRandomValues(arr);
    return Array.from(arr).map(b => b.toString(16).padStart(2, '0')).join('');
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

  // Where to send the user after a successful sign-in. If they were on a
  // protected page when their session expired, honor that path. From the
  // landing page (the most common entry) always go to /dashboard.
  function postLoginRedirect() {
    let stored = null;
    try { stored = sessionStorage.getItem('google:returnTo'); } catch { /* ignore */ }
    try { sessionStorage.removeItem('google:returnTo'); } catch { /* ignore */ }
    if (stored && stored !== '/' && !LANDING_PATHS.includes(stored.split('?')[0])) {
      return stored;
    }
    return '/dashboard';
  }

  // If we just came back from Google with an id_token in the URL fragment,
  // verify it with the backend, set the session cookie, and forward to the
  // dashboard. Returns true if a callback was handled (caller skips other
  // init work in that case).
  async function processRedirectCallback() {
    const hash = window.location.hash;
    if (!hash || hash.indexOf('id_token=') === -1) return false;

    const params = new URLSearchParams(hash.replace(/^#/, ''));
    const idToken = params.get('id_token');
    const returnedState = params.get('state');
    const error = params.get('error');

    // Always strip the fragment so a refresh doesn't re-process or leak the
    // token to scripts loaded later.
    try { history.replaceState(null, '', window.location.pathname + window.location.search); } catch { /* ignore */ }

    if (error) {
      console.warn('[auth] Google returned error:', error);
      alert('Google sign-in failed: ' + error);
      return true;
    }
    if (!idToken) return false;

    let expectedState = null;
    try { expectedState = sessionStorage.getItem('google:state'); } catch { /* ignore */ }
    try { sessionStorage.removeItem('google:state'); sessionStorage.removeItem('google:nonce'); } catch { /* ignore */ }
    if (expectedState && returnedState && returnedState !== expectedState) {
      alert('Google sign-in failed: state mismatch (possible CSRF). Please try again.');
      return true;
    }

    try {
      const r = await originalFetch('/api/auth/google/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ credential: idToken }),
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
    return true;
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
      state.initError = 'GOOGLE_CLIENT_ID is not set on the server. Add it to your env and redeploy.';
      console.warn('[auth]', state.initError);
      finishReady();
      return;
    }
    state.clientId = clientId;

    // Process the callback fragment BEFORE marking ready — if a sign-in
    // succeeds we navigate away anyway, so any onReady callers won't matter.
    const handled = await processRedirectCallback();
    if (handled) return;

    finishReady();

    // No fragment → see if we already have a cookie session.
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

  async function loginWithGoogle() {
    await ensureReady();
    if (!state.clientId) {
      const detail = state.initError ||
        'GOOGLE_CLIENT_ID is not configured. Set it in your backend env.';
      alert('Cannot start Google sign-in.\n\n' + detail);
      return null;
    }

    const nonce = randomHex(16);
    const csrf = randomHex(16);
    try {
      sessionStorage.setItem('google:nonce', nonce);
      sessionStorage.setItem('google:state', csrf);
      // Remember the protected page they came from so they land back on it
      // after sign-in. Landing page itself is never saved → defaults to
      // /dashboard via postLoginRedirect().
      const path = window.location.pathname;
      if (path && !LANDING_PATHS.includes(path)) {
        sessionStorage.setItem('google:returnTo', path + window.location.search);
      }
    } catch { /* ignore — storage disabled */ }

    const params = new URLSearchParams({
      client_id: state.clientId,
      redirect_uri: window.location.origin + '/',
      response_type: 'id_token',
      scope: 'openid email profile',
      nonce,
      state: csrf,
      prompt: 'select_account',
    });

    window.location.assign(GOOGLE_AUTH_URL + '?' + params.toString());
    return null;
  }

  async function logout() {
    setUser(null);
    // No GIS to disable — the fresh redirect flow always shows the picker
    // because of prompt=select_account.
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
