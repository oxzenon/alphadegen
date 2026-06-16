// Google Identity Services ID-token verification middleware.
//
// Google signs ID tokens as RS256 JWTs published via the discovery JWKS
// endpoint. We verify the signature, issuer, and audience against the app's
// GOOGLE_CLIENT_ID, then attach the resolved claims to req.googleUser.
//
// Public claim shape (per Google docs):
//   sub          — stable Google account id (use as primary key)
//   iss          — "https://accounts.google.com" or "accounts.google.com"
//   aud          — GOOGLE_CLIENT_ID
//   email        — user email
//   email_verified
//   name, picture, given_name, family_name
//   exp / iat    — standard JWT timing claims
//
// ID-token-only flow needs only the public client id server-side. No client
// secret is required — that's only for the authorization-code / refresh-token
// flow, which we don't use.

const { createRemoteJWKSet, jwtVerify } = require('jose');

const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];
const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';

let _jwks = null;

function getJWKS() {
  if (_jwks) return _jwks;
  _jwks = createRemoteJWKSet(new URL(GOOGLE_JWKS_URL), { cooldownDuration: 60_000 });
  return _jwks;
}

function extractBearer(req) {
  const header = req.headers && req.headers.authorization;
  if (!header || typeof header !== 'string') return null;
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

async function verifyGoogleToken(token) {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  if (!clientId || clientId === 'your_google_client_id_here') {
    const err = new Error('Google auth is not configured on the server.');
    err.code = 'GOOGLE_NOT_CONFIGURED';
    throw err;
  }
  const { payload } = await jwtVerify(token, getJWKS(), {
    issuer: GOOGLE_ISSUERS,
    audience: clientId,
  });
  return payload;
}

function requireGoogleAuth(req, res, next) {
  const token = extractBearer(req);
  if (!token) {
    return res.status(401).json({ error: 'missing_bearer_token' });
  }
  verifyGoogleToken(token)
    .then(payload => {
      req.googleUser = {
        userId: payload.sub,
        email: payload.email || null,
        emailVerified: !!payload.email_verified,
        name: payload.name || null,
        picture: payload.picture || null,
        issuedAt: payload.iat,
        expiresAt: payload.exp,
        raw: payload,
      };
      req.googleToken = token;
      next();
    })
    .catch(err => {
      if (err && err.code === 'GOOGLE_NOT_CONFIGURED') {
        return res.status(503).json({ error: 'google_not_configured' });
      }
      return res.status(401).json({ error: 'invalid_google_token', detail: err.message });
    });
}

module.exports = { requireGoogleAuth, verifyGoogleToken, extractBearer };
