// Privy auth for AlphaDegen — vanilla JS, no React, no build step at runtime.
//
// The Privy SDK is prebundled to /app/auth.bundle.js and attached to
// window.__PrivySdk. Rebuild that bundle with:
//   cd backend/backend && npm run build:auth-bundle
//
// Uses the documented @privy-io/js-sdk-core redirect flow:
//   1. user clicks "Continue with Google"
//   2. privy.auth.oauth.generateURL('google', redirectURI) → we redirect to it
//   3. Privy hosts Google's consent screen, then redirects back to redirectURI
//      with ?privy_oauth_code=...&privy_oauth_state=...
//   4. on that callback, we call privy.auth.oauth.loginWithCode(code, state)
//      to exchange the code for a session, then hand the access token to our
//      own backend's /api/auth/privy/verify endpoint.
//
// IMPORTANT: the redirect URL we use here (window.location.origin + '/login-callback')
// MUST be added to the "Allowed redirect URLs" in your Privy dashboard, otherwise
// generateURL will reject it.
//
// Surface exposed to the rest of the app:
//   window.AlphaAuth.loginWithGoogle()  — kicks off the redirect
//   window.AlphaAuth.logout()           — clears local session
//   window.AlphaAuth.getToken()         — current access token (or null)
//   window.AlphaAuth.getUser()          — last-known user object (or null)
//   window.AlphaAuth.onReady(fn)        — fires once SDK is loaded
//
// All same-origin /api/* fetch calls automatically get a Bearer header.

(function () {
  const TOKEN_KEY = 'privy:accessToken';
  const USER_KEY = 'privy:user';
  const CALLBACK_PATH = '/login-callback';

  const state = {
    privy: null,
    ready: false,
    readyWaiters: [],
    user: safeParse(localStorage.getItem(USER_KEY)),
    initError: null,
  };

  function safeParse(raw) {
    try { return raw ? JSON.parse(raw) : null; } catch { return null; }
  }

  function setToken(token) {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  }
  function getToken() {
    return localStorage.getItem(TOKEN_KEY);
  }
  function setUser(user) {
    state.user = user;
    if (user) localStorage.setItem(USER_KEY, JSON.stringify(user));
    else localStorage.removeItem(USER_KEY);
    window.dispatchEvent(new CustomEvent('alpha-auth-change', { detail: { user } }));
  }

  // ── Bearer-token injection for /api/* calls ────────────────────────────────
  const originalFetch = window.fetch.bind(window);
  window.fetch = function patchedFetch(input, init) {
    try {
      const url = typeof input === 'string' ? input : (input && input.url) || '';
      const isApi = url.startsWith('/api/') ||
                    url.startsWith(window.location.origin + '/api/');
      const token = getToken();
      if (isApi && token) {
        init = init || {};
        const headers = new Headers(init.headers || (typeof input !== 'string' ? input.headers : undefined));
        if (!headers.has('Authorization')) headers.set('Authorization', 'Bearer ' + token);
        init.headers = headers;
      }
    } catch { /* fall through to original fetch */ }
    return originalFetch(input, init);
  };

  // ── SDK + Privy instance bootstrap ────────────────────────────────────────
  async function fetchAppId() {
    try {
      const r = await originalFetch('/api/config', { credentials: 'same-origin' });
      if (!r.ok) return null;
      const j = await r.json();
      return j && j.privyAppId ? j.privyAppId : null;
    } catch { return null; }
  }

  async function init() {
    const sdk = window.__PrivySdk;
    if (!sdk) {
      state.initError = 'Privy SDK bundle not loaded. Make sure /app/auth.bundle.js is included before /app/auth.js, and rebuild it with `cd backend/backend && npm run build:auth-bundle`.';
      console.warn('[auth]', state.initError);
      finishReady();
      return;
    }

    let appId;
    try {
      appId = await fetchAppId();
    } catch (err) {
      state.initError = 'Failed to fetch /api/config (' + (err && err.message ? err.message : err) + ').';
      console.warn('[auth]', state.initError);
      finishReady();
      return;
    }
    if (!appId) {
      state.initError = 'PRIVY_APP_ID is not set on the server. Add it to backend/backend/.env and restart the backend.';
      console.warn('[auth]', state.initError);
      finishReady();
      return;
    }

    const Privy = sdk.Privy || sdk.default;
    const LocalStorage = sdk.LocalStorage;
    if (typeof Privy !== 'function') {
      state.initError = 'Privy SDK export shape unexpected. Keys: ' + Object.keys(sdk).join(', ');
      console.warn('[auth]', state.initError);
      finishReady();
      return;
    }
    try {
      state.privy = new Privy({
        appId,
        storage: LocalStorage ? new LocalStorage() : undefined,
      });
    } catch (err) {
      state.initError = 'new Privy() threw: ' + (err && err.message ? err.message : err);
      console.warn('[auth]', state.initError);
      finishReady();
      return;
    }

    finishReady();

    // If we just landed on the OAuth callback, finish the exchange now.
    await maybeHandleOAuthCallback();

    // If we already had a token, verify it with the backend.
    const token = getToken();
    if (token && !state.user) {
      try {
        const r = await originalFetch('/api/auth/privy/me', {
          headers: { Authorization: 'Bearer ' + token },
        });
        if (r.ok) {
          const data = await r.json();
          setUser(data.user || null);
        } else if (r.status === 401) {
          setToken(null);
          setUser(null);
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

  // ── OAuth flow ────────────────────────────────────────────────────────────
  async function loginWithGoogle() {
    await ensureReady();
    if (!state.privy) {
      const detail = state.initError ||
        'Privy SDK never initialized. Open the browser console for the warning logged at page load.';
      alert('Cannot start Google sign-in.\n\n' + detail);
      return null;
    }
    const redirectURI = window.location.origin + CALLBACK_PATH;
    try {
      // SDK returns { url: string } — must not pass the whole object to
      // window.location.assign, which would stringify it to "[object Object]"
      // and silently 404 back to the landing page.
      const result = await state.privy.auth.oauth.generateURL('google', redirectURI);
      const oauthURL = typeof result === 'string' ? result : (result && result.url);
      if (!oauthURL) {
        throw new Error('Privy generateURL returned no url. Response: ' + JSON.stringify(result));
      }
      sessionStorage.setItem('privy:returnTo', window.location.pathname + window.location.search);
      window.location.assign(oauthURL);
      return null;
    } catch (err) {
      console.error('[auth] generateURL failed:', err);
      throw new Error(
        'Privy could not start the Google login. Most common cause: "' +
        redirectURI + '" is not added to your app\'s Allowed redirect URLs ' +
        'in the Privy dashboard. (Underlying: ' + (err && err.message ? err.message : err) + ')'
      );
    }
  }

  async function maybeHandleOAuthCallback() {
    const qs = new URLSearchParams(window.location.search);
    const code = qs.get('privy_oauth_code');
    const stateParam = qs.get('privy_oauth_state');
    if (!code || !stateParam) return;

    try {
      // Signature: loginWithCode(authorizationCode, returnedStateCode, provider?, codeType?, mode?, opts?)
      // Passing the provider gives clearer analytics on PKCE state mismatch.
      const session = await state.privy.auth.oauth.loginWithCode(code, stateParam, 'google');
      const token =
        (session && (session.accessToken || session.access_token)) ||
        (typeof state.privy.getAccessToken === 'function'
          ? await state.privy.getAccessToken()
          : null);
      if (!token) throw new Error('Privy callback returned no access token.');
      setToken(token);

      const r = await originalFetch('/api/auth/privy/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      });
      const data = await r.json();
      if (!r.ok || !data.authenticated) {
        setToken(null);
        throw new Error(data.error || 'Backend rejected the Privy token.');
      }
      setUser(data.user);

      const returnTo = sessionStorage.getItem('privy:returnTo') || '/dashboard';
      sessionStorage.removeItem('privy:returnTo');
      const target = window.location.pathname === CALLBACK_PATH ? '/dashboard' : returnTo;
      window.location.replace(target);
    } catch (err) {
      console.error('[auth] OAuth callback failed:', err);
      const cleanUrl = window.location.pathname;
      history.replaceState(null, '', cleanUrl);
      alert('Google sign-in failed: ' + (err && err.message ? err.message : 'unknown error'));
    }
  }

  async function logout() {
    setToken(null);
    setUser(null);
    if (state.privy && typeof state.privy.logout === 'function') {
      try { await state.privy.logout(); } catch { /* ignore */ }
    }
  }

  window.AlphaAuth = {
    loginWithGoogle,
    logout,
    getToken,
    getUser: () => state.user,
    onReady,
  };

  init().catch(err => {
    console.warn('[auth] init failed:', err);
    finishReady();
  });
})();
