const { Pool } = require('pg');
// SSL is needed by external managed Postgres (Railway/Neon/Supabase/etc.) but
// rejected by pxxl's internal db.pxxl.pro. Auto-detect from the URL so the
// same code works for both. Override with DATABASE_SSL=true|false if needed.
const url = process.env.DATABASE_URL || '';
const forceSsl = process.env.DATABASE_SSL === 'true';
const forceNoSsl = process.env.DATABASE_SSL === 'false';
const autoSsl = /sslmode=require|rlwy\.net|supabase|neon\.tech|render\.com|herokuapp/.test(url);
const useSsl = forceSsl || (autoSsl && !forceNoSsl);

// ── Idle-connection survival ────────────────────────────────────────────────
// Symptom this fixes: `[signin] error: read ECONNRESET` on a request that came
// in after a quiet period, while the background pollers were still succeeding.
// The DB was never down — a pooled connection sat idle long enough for the
// managed host (Supabase's pooler / pxxl's egress NAT) to reap it, and pg then
// handed that dead socket to the next caller, which threw mid-query. For a
// login that surfaces as a 500 "Failed to sign in", so the password is never
// even checked and the user sees a hard failure on correct credentials.
//
//   keepAlive           — TCP keepalive probes stop an idle NAT/pooler mapping
//                         from being silently dropped in the first place.
//   idleTimeoutMillis   — 30s, deliberately SHORTER than the ~5min a managed
//                         pooler waits before reaping. We retire our own idle
//                         connections while we still know they're good, rather
//                         than finding out from a query.
//   connectionTimeout   — never hang a request forever waiting for a socket.
//   max                 — this app has ~7 background loops plus user traffic on
//                         a free tier; 10 keeps us well under Supabase's cap.
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: useSsl ? { rejectUnauthorized: false } : false,
  keepAlive: true,
  keepAliveInitialDelayMillis: 10_000,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
  max: 10,
});

// A client dying while IDLE in the pool emits here. Without this listener the
// EventEmitter contract makes it an unhandled 'error' event — which the
// process-level guards in server.js swallow, but noisily and with no context.
// pg has already removed the bad client from the pool by this point; there is
// nothing to repair, so log it and carry on.
pool.on('error', (err) => {
  console.warn('[db] idle client error (connection dropped, pool recovered):', err && err.message);
});

// Retry-once wrapper around query(). A reaped connection fails INSTANTLY and
// before the statement runs, so re-issuing it is safe: the first attempt never
// reached the server. Deliberately narrow — only connection-level failures are
// retried, never a constraint violation, syntax error or timeout, which would
// be wrong to repeat blindly. Every caller in the app goes through pool.query,
// so this covers signin, the auto-trade money paths, and the pollers at once.
const RETRYABLE = new Set([
  'ECONNRESET',        // socket killed mid-flight (the signin failure)
  'EPIPE',             // wrote to a closed socket
  'ETIMEDOUT',         // connect timed out
  'ECONNREFUSED',      // host briefly unreachable
  'ENOTFOUND',         // transient DNS blip on the pooler hostname
  '57P01',             // admin_shutdown — pooler recycled the backend
  '57P02',             // crash_shutdown
  '57P03',             // cannot_connect_now — still starting up
  '08006',             // connection_failure
  '08003',             // connection_does_not_exist
]);
function isRetryable(err) {
  if (!err) return false;
  if (RETRYABLE.has(err.code)) return true;
  // pg surfaces some pool-level failures as plain messages with no code.
  const m = String(err.message || '');
  return /Connection terminated|connection terminated|socket hang up|server closed the connection/i.test(m);
}

const _query = pool.query.bind(pool);
pool.query = async function queryWithRetry(...args) {
  try {
    return await _query(...args);
  } catch (err) {
    if (!isRetryable(err)) throw err;
    console.warn(`[db] ${err.code || 'connection error'} — retrying once on a fresh connection`);
    // No backoff: the pool hands over a NEW client immediately and the dead one
    // is already evicted. A sleep here would just add latency to a user request.
    return await _query(...args);
  }
};

// Exposed so callers can tell "the database said no" from "we couldn't reach the
// database". That distinction matters for auth: a failed session lookup must not
// be reported as "not logged in", or a one-second connection blip silently signs
// everyone out. See getSessionUser in server.js.
pool.isConnectionError = isRetryable;

module.exports = pool;
