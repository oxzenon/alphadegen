// Privy access-token verification middleware.
//
// Privy signs access tokens as ES256 JWTs published via a JWKS endpoint.
// We verify the signature, issuer, and audience against the app's PRIVY_APP_ID,
// then attach the resolved claims to req.privyUser for downstream handlers.
//
// Public claim shape (per Privy docs):
//   sub        — Privy user DID, e.g. "did:privy:abc123"
//   iss        — "privy.io"
//   aud        — PRIVY_APP_ID
//   sid        — session id
//   exp / iat  — standard JWT timing claims
//
// The middleware does NOT call the Privy REST API on every request — the JWKS
// signature check is sufficient to trust the token. The /verify route is the
// place where we hit the REST API to enrich the user record.

const { createRemoteJWKSet, jwtVerify } = require('jose');

const PRIVY_ISSUER = 'privy.io';
const PRIVY_JWKS_URL = 'https://auth.privy.io/api/v1/apps/{appId}/jwks.json';

let _jwks = null;
let _jwksAppId = null;

function getJWKS(appId) {
  if (_jwks && _jwksAppId === appId) return _jwks;
  const url = new URL(PRIVY_JWKS_URL.replace('{appId}', encodeURIComponent(appId)));
  _jwks = createRemoteJWKSet(url, { cooldownDuration: 60_000 });
  _jwksAppId = appId;
  return _jwks;
}

function extractBearer(req) {
  const header = req.headers && req.headers.authorization;
  if (!header || typeof header !== 'string') return null;
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

async function verifyPrivyToken(token) {
  const appId = process.env.PRIVY_APP_ID;
  if (!appId || appId === 'your_privy_app_id_here') {
    const err = new Error('Privy is not configured on the server.');
    err.code = 'PRIVY_NOT_CONFIGURED';
    throw err;
  }
  const { payload } = await jwtVerify(token, getJWKS(appId), {
    issuer: PRIVY_ISSUER,
    audience: appId,
  });
  return payload;
}

function requirePrivyAuth(req, res, next) {
  const token = extractBearer(req);
  if (!token) {
    return res.status(401).json({ error: 'missing_bearer_token' });
  }
  verifyPrivyToken(token)
    .then(payload => {
      req.privyUser = {
        userId: payload.sub,
        sessionId: payload.sid,
        issuedAt: payload.iat,
        expiresAt: payload.exp,
        raw: payload,
      };
      req.privyToken = token;
      next();
    })
    .catch(err => {
      if (err && err.code === 'PRIVY_NOT_CONFIGURED') {
        return res.status(503).json({ error: 'privy_not_configured' });
      }
      return res.status(401).json({ error: 'invalid_privy_token', detail: err.message });
    });
}

module.exports = { requirePrivyAuth, verifyPrivyToken, extractBearer };
