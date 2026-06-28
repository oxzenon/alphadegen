const express = require('express');
const bodyParser = require('body-parser');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
require('dotenv').config();
// "Premature close" plagues both node-fetch v2 AND default undici on pxxl
// egress when hitting Cloudflare-fronted hosts (DexScreener, pump.fun). Three
// known causes, mitigated below:
//   1) keep-alive pool reuses a half-closed socket → use a fresh Agent with
//      keepAliveTimeout=1ms (effectively no pooling for these external calls).
//   2) gzip/br decompression buffer mismatch → request identity encoding.
//   3) pxxl IPv6 routes to a flaky AAAA record → force IPv4 (autoSelectFamily
//      tries both with a short race, picking whichever connects first).
// Also translates v2-style `timeout` option to AbortSignal so existing call
// sites keep working.
// CRITICAL: bundled-undici (powers global.fetch) and installed-undici (gives
// us Agent) are different versions, and their dispatcher contracts don't
// match — passing v6 Agent into bundled fetch throws
// "UND_ERR_INVALID_ARG: invalid onError method". So we use undici.fetch from
// the SAME package as Agent. Falls back to global.fetch if undici isn't
// installed.
let _undici = null;
try { _undici = require('undici'); } catch (e) { console.warn('[fetch] undici package missing:', e.message); }
const _externalDispatcher = _undici ? new _undici.Agent({
  keepAliveTimeout: 1,
  keepAliveMaxTimeout: 1,
  connect: { timeout: 10_000, autoSelectFamily: true, autoSelectFamilyAttemptTimeout: 500 },
}) : null;
const _nativeFetch = (_undici && _undici.fetch) || global.fetch;
if (_undici) console.log('[fetch] using installed undici', (_undici.Agent && _undici.Agent.name) ? 'v6' : '', '(no-keepalive + autoSelectFamily)');
else console.log('[fetch] using bundled global.fetch (no custom dispatcher)');
// Undici fetch throws a generic `TypeError: fetch failed` and hides the real
// reason in err.cause (ENOTFOUND / ECONNRESET / certificate errors / etc.).
// Unwrap it onto err.message so log lines stay useful without leaking stacks.
function _describeCause(cause) {
  if (!cause) return null;
  if (Array.isArray(cause.errors) && cause.errors.length) {
    return cause.errors.map(e => `${e.code || ''} ${e.message || e}`.trim()).join(' | ');
  }
  return `${cause.code || cause.name || ''} ${cause.message || cause}`.trim();
}
const fetch = _nativeFetch
  ? function fetch(url, opts = {}) {
      const o = { ...opts };
      if (o.timeout != null && o.signal == null) {
        try { o.signal = AbortSignal.timeout(o.timeout); } catch (_) {}
      }
      delete o.timeout;
      o.headers = { 'Accept-Encoding': 'identity', ...(o.headers || {}) };
      if (_externalDispatcher && !o.dispatcher) o.dispatcher = _externalDispatcher;
      return _nativeFetch(url, o).catch(err => {
        const cause = _describeCause(err && err.cause);
        if (cause) err.message = `${err.message} | cause: ${cause}`;
        throw err;
      });
    }
  : require('node-fetch');
const { calculateConviction } = require('./conviction-engine');
const { analyzeRugRisk } = require('./rug-risk-engine');
const { sendResetCode, verifyTransport: verifyMailer } = require('./mailer');
const { requireGoogleAuth, verifyGoogleToken } = require('./middleware/googleAuth');
const pool = require('./db');

let _multer;
function getMulter() {
  if (!_multer) _multer = require('multer');
  return _multer;
}
let _uploadInstance;
function lazyUpload(field) {
  return (req, res, next) => {
    if (!_uploadInstance) {
      _uploadInstance = getMulter()({ dest: path.join(STORAGE, 'uploads/') });
    }
    return _uploadInstance.single(field)(req, res, next);
  };
}

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors({ origin: true, credentials: true }));
app.use(bodyParser.json({ limit: '5mb' }));
app.use(bodyParser.urlencoded({ extended: true }));

// Cookie parser
app.use((req, res, next) => {
  req.cookies = {};
  const header = req.headers.cookie || '';
  header.split(';').forEach(part => {
    const [key, ...val] = part.trim().split('=');
    if (key) req.cookies[key.trim()] = decodeURIComponent(val.join('='));
  });
  next();
});

function requireInternalSecret(req, res, next) {
  const expected = String(process.env.INTERNAL_INGEST_SECRET || '').trim();
  const provided = String(req.headers['x-internal-secret'] || req.headers['x-secret'] || '').trim();
  if (!expected || !provided || provided !== expected) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  next();
}

// Real Groq model IDs. Reasoning models (qwen3, deepseek, qwq, gpt-oss) emit a
// reasoning trace which we strip below. Keep this list to currently-supported
// GROQ PRODUCTION models — decommissioned ones 400 with `model_decommissioned`,
// and PREVIEW models (llama-4-scout, qwen3-32b) are "evaluation only" and can be
// pulled without notice, so they're intentionally NOT in the primary chain.
//
// Deprecation note (2026): Groq is decommissioning llama-3.1-8b-instant on
// Aug 16 2026 — it was never in this list, but documenting here so it's not
// re-added. All three models below are on Groq's PRODUCTION tier.
//
// Primary model first — fastest and most reliable for token analysis.
const GROQ_MODELS = [
  'llama-3.3-70b-versatile',  // Primary  — production, 128k ctx, fast, no reasoning trace
  'openai/gpt-oss-120b',      // Backup   — production reasoning model, very capable
  'openai/gpt-oss-20b',       // Fallback — production, fast, lighter
];

// Primary + backup Groq API keys. We rotate to the backup on auth/quota
// failures (401/403/429) so a single key getting throttled or revoked
// doesn't take the whole AI surface down. Backup is OPTIONAL — if it's
// not configured we just retry the same key (existing behaviour).
//
// Status codes that trigger rotation:
//   401 Unauthorized   — key revoked or invalid
//   403 Forbidden      — key disabled / org-level block
//   429 Too Many Reqs  — daily quota or burst limit exhausted on this key
//
// 5xx is NOT rotated — those are Groq-side problems, not key-specific.
function getGroqApiKeys() {
  const keys = [];
  const primary = (process.env.GROQ_API_KEY || '').trim();
  const backup = (process.env.GROQ_API_KEY_BACKUP || '').trim();
  if (primary && !/^your_/i.test(primary)) keys.push(primary);
  if (backup && !/^your_/i.test(backup) && backup !== primary) keys.push(backup);
  return keys;
}
function isGroqKeyRotateStatus(status) {
  return status === 401 || status === 403 || status === 429;
}
const REASONING_MODEL_RE = /deepseek|qwq|qwen3/i;

// ── Jobber-mode caches (X Job Scanner) ───────────────────────────────────────
const xScanCache = new Map();
const jobsScanCache = new Map();           // JSearch + Web3 Jobs unified scan
const JOBS_SCAN_TTL_MS = 10 * 60 * 1000;   // job boards refresh slowly; cache longer than x-scan
const devResearchCache = new Map();
const DEV_TTL_MS = 30 * 60 * 1000;
const handleLookupCache = new Map();
const HANDLE_LOOKUP_TTL_MS = 10 * 60 * 1000;

// Track previous-cycle tx counts per pump.fun mint so we can detect the
// "first real activity" transition (0 -> >0). In-memory only — the refresh
// cadence (30s) means losing this on restart costs at most one cycle.
const pumpPrevTxs = new Map();
const PUMP_PREV_MAX = 2000;

// ── DexScreener live-feed caches + circuit breaker ──────────────────────────
// The dashboard polls /api/fetch-and-ingest every 30s. Without these caches,
// each poll hits DexScreener token-profiles + tokens + Rugcheck for ~30 mints,
// which trips rate limits within minutes. Single-flight + stale fallback turn
// concurrent polls into one upstream call and survive 429 storms cleanly.
const ingestCache = new Map();          // key -> { resp, expiresAt, lastGood }
const ingestInflight = new Map();       // key -> Promise (single-flight coalescing)
const INGEST_TTL_MS = 20 * 1000;        // fresh window
const INGEST_STALE_MS = 5 * 60 * 1000;  // last-good fallback window

let dexBreakerOpenUntil = 0;
let dexConsecutive429 = 0;
const DEX_BREAKER_COOLOFF_MS = 30 * 1000;
function noteDexResponse(status) {
  if (status === 429) {
    dexConsecutive429++;
    if (dexConsecutive429 >= 2 && Date.now() >= dexBreakerOpenUntil) {
      dexBreakerOpenUntil = Date.now() + DEX_BREAKER_COOLOFF_MS;
      console.warn(`[dex breaker] OPEN for ${DEX_BREAKER_COOLOFF_MS / 1000}s (consecutive 429s)`);
    }
  } else if (status >= 200 && status < 300) {
    if (dexConsecutive429 > 0) console.log('[dex breaker] reset (2xx after 429s)');
    dexConsecutive429 = 0;
  }
}
function dexBreakerOpen() { return Date.now() < dexBreakerOpenUntil; }

// ── Track-record: AI call logger + grader ───────────────────────────────────
// Every actionable AI verdict (BULLISH+, RUNNER CANDIDATE, MODERATELY BULLISH)
// is parsed from the TL;DR line, persisted to storage/calls.jsonl, then graded
// against on-chain MC by a 5-min sweep. Outcomes feed the /api/leaderboard
// proof-layer surfaced on the landing page.
const CALLS_FILE = 'calls.jsonl';
const OUTCOMES_FILE = 'call-outcomes.jsonl';
const CALL_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000;
// A call must sit below its invalidation MC for this many consecutive grader
// sweeps (~5min apart) before it's locked as a LOSS. Stops a recoverable −50%
// wick from being graded as a permanent loss the instant it touches the level.
const LOSS_CONFIRM_STRIKES = 2;
const LEADERBOARD_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
// Which Telegram stream the public landing-page leaderboard mirrors. Switched
// from 'tg-public' (trending firehose) to 'tg-private' (the AI-gated premium
// conviction calls) so the "Track Record / Proof Layer" on the landing page
// showcases the paid product's real graded win rate, not the unfiltered feed.
// Private calls are graded WIN/LOSS by the same on-chain sweep as public ones.
const LEADERBOARD_SOURCE = 'tg-private';
const GRADER_INTERVAL_MS = 5 * 60 * 1000;
const LEADERBOARD_CACHE_TTL_MS = 60 * 1000;
const TRACKED_VERDICTS = new Set([
  'VERY BULLISH', 'BULLISH', 'MODERATELY BULLISH', 'RUNNER CANDIDATE',
  // TRENDING is a synthetic verdict written by logTrendingCall for the
  // public-channel pump.fun trending surface. It carries no AI thesis but
  // still gets graded by gradeOpenCalls (entry MC at post → 2x win, 0.5x loss)
  // so the leaderboard can show the trending stream's actual hit rate.
  'TRENDING',
]);
const CONVICTION_VERDICTS = new Set(['VERY BULLISH', 'BULLISH', 'MODERATELY BULLISH']);
// In-memory index of all calls + their latest known outcome. Loaded once at
// boot from storage. Each entry: see logCall() shape.
const callsIndex = new Map(); // id -> call record (mutable: peakMc, outcome, lastChecked)
// Secondary CA -> Set<id> index. Powers O(1) lookups when the GMGN whale poller
// asks "did we call this token?" — without it every poll would scan callsIndex.
const callsByCA = new Map();
function indexCallByCA(rec) {
  if (!rec || !rec.ca) return;
  let set = callsByCA.get(rec.ca);
  if (!set) { set = new Set(); callsByCA.set(rec.ca, set); }
  set.add(rec.id);
}
let leaderboardCache = null;  // { payload, expiresAt }

function parseMcString(raw) {
  if (raw == null) return null;
  const s = String(raw).trim().replace(/[$,]/g, '').toLowerCase();
  const m = s.match(/^([0-9]*\.?[0-9]+)\s*([kmb])?/);
  if (!m) return null;
  const n = parseFloat(m[1]);
  if (!isFinite(n)) return null;
  const mult = m[2] === 'k' ? 1e3 : m[2] === 'm' ? 1e6 : m[2] === 'b' ? 1e9 : 1;
  return Math.round(n * mult);
}

// Parse the TL;DR line emitted by the dual-track AI prompt. Expected shape:
//   TL;DR: [LEVEL] | Score: [X/100] | Gate: [N/7 or RC: N/5] | Entry: [MC] | Target: [...] | Invalidation: <$Z MC | Size: [%]
// Returns { verdict, score, entryMc, targetMc, invalidationMc, gate, runnerFactors, parseStatus }.
// parseStatus is 'ok' when verdict + entryMc + invalidationMc all parsed, else 'partial'.
function parseTldr(summary) {
  const out = {
    verdict: null, score: null, entryMc: null, targetMc: null,
    invalidationMc: null, gate: null, runnerFactors: null, parseStatus: 'partial',
  };
  if (!summary || typeof summary !== 'string') return out;
  const line = (summary.split(/\r?\n/).find(l => /TL;DR\s*:/i.test(l)) || '').trim();
  if (!line) return out;

  const verdictMatch = line.match(/TL;DR\s*:\s*\[?\s*(VERY BULLISH|BULLISH|MODERATELY BULLISH|RUNNER CANDIDATE|NEUTRAL|BEARISH|VERY BEARISH|AVOID)\s*\]?/i);
  if (verdictMatch) out.verdict = verdictMatch[1].toUpperCase();

  const scoreMatch = line.match(/Score\s*:\s*\[?\s*([0-9]+)\s*\/\s*100\s*\]?/i);
  if (scoreMatch) out.score = parseInt(scoreMatch[1], 10);

  const gateMatch = line.match(/Gate\s*:\s*\[?\s*([0-9]+)\s*\/\s*7\s*\]?/i);
  if (gateMatch) out.gate = parseInt(gateMatch[1], 10);
  const rcMatch = line.match(/RC\s*:\s*\[?\s*([0-9]+)\s*\/\s*5\s*\]?/i);
  if (rcMatch) out.runnerFactors = parseInt(rcMatch[1], 10);

  const entryMatch = line.match(/Entry\s*:\s*\[?\s*\$?([0-9.,]+\s*[kmbKMB]?)/i);
  if (entryMatch) out.entryMc = parseMcString(entryMatch[1]);

  // Target is "2x ($X→$Y MC)" or "3-5x ($X→$Y MC)" — capture the post-arrow
  // value ($Y) which is the actual target MC, not the multiple (2 / 3-5).
  // Fallback: last $-prefixed MC token in the Target segment.
  const targetSegment = (line.match(/Target\s*:([^|]*)/i) || [])[1] || '';
  const arrowMatch = targetSegment.match(/(?:→|->)\s*\$?([0-9.,]+\s*[kmbKMB]?)/i);
  if (arrowMatch) {
    out.targetMc = parseMcString(arrowMatch[1]);
  } else {
    const allDollar = [...targetSegment.matchAll(/\$([0-9.,]+\s*[kmbKMB]?)/gi)];
    if (allDollar.length) out.targetMc = parseMcString(allDollar[allDollar.length - 1][1]);
  }

  const invMatch = line.match(/Invalidation\s*:\s*[<>]?\s*\$?([0-9.,]+\s*[kmbKMB]?)/i);
  if (invMatch) out.invalidationMc = parseMcString(invMatch[1]);

  if (out.verdict && out.entryMc && out.invalidationMc) out.parseStatus = 'ok';
  return out;
}

// Don't log a duplicate call for the same CA if we've already logged one
// recently and it's still OPEN — the user is just re-running analysis.
const CALL_DEDUPE_MS = 60 * 60 * 1000;
function findRecentOpenCall(ca) {
  if (!ca) return null;
  const cutoff = Date.now() - CALL_DEDUPE_MS;
  for (const rec of callsIndex.values()) {
    if (rec.ca === ca && rec.outcome === 'OPEN' && rec.ts >= cutoff) return rec;
  }
  return null;
}

function logCall(annotated, summary, meta = {}) {
  try {
    if (!annotated || !annotated.baseTokenAddress) return null;
    const parsed = parseTldr(summary);
    if (!parsed.verdict || !TRACKED_VERDICTS.has(parsed.verdict)) return null;
    const fallbackEntry = Number(annotated.fdv) > 0 ? Math.round(Number(annotated.fdv)) : null;
    const entryMc = parsed.entryMc || fallbackEntry;
    if (!entryMc) return null;
    // mcAtPost = the REAL, observable market cap at the moment we made the call.
    // The AI's `entryMc` is an aspirational conditional trigger ("enter on retest
    // of $5.5k MC") that may never fill — grading off it lets a never-entered
    // trade count as a win/loss. mcAtPost is what a subscriber could actually have
    // bought at when the call dropped, so outcomes are graded against it (see
    // gradeOpenCalls). Falls back to entryMc only when fdv is missing.
    const mcAtPost = Number(annotated.fdv) > 0 ? Math.round(Number(annotated.fdv)) : entryMc;

    // Phase 3: the Telegram scanner cross-posts the SAME call to private then
    // public 60s later. Both writes share the same CA — skipping the dedupe
    // for tg-public when a tg-private exists for the same CA is correct
    // (the leaderboard mirrors tg-public; private alone never makes the board).
    const allowDup = meta && (meta.source === 'tg-public' || meta.source === 'tg-private');
    if (!allowDup) {
      const dup = findRecentOpenCall(annotated.baseTokenAddress);
      if (dup) {
        console.log(`[track-record] skip dup call for ${annotated.symbol} (existing OPEN ${Math.round((Date.now() - dup.ts) / 60000)}m old)`);
        return null;
      }
    }

    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const record = {
      id,
      ts: Date.now(),
      ca: annotated.baseTokenAddress,
      chain: annotated.chainId || 'solana',
      symbol: annotated.symbol || '',
      name: annotated.name || '',
      verdict: parsed.verdict,
      score: parsed.score != null ? parsed.score : (Number.isFinite(annotated.score) ? annotated.score : null),
      entryMc,
      mcAtPost,
      targetMc: parsed.targetMc || null,
      invalidationMc: parsed.invalidationMc || Math.round(mcAtPost * 0.5),
      gate: parsed.gate,
      runnerFactors: parsed.runnerFactors,
      parseStatus: parsed.parseStatus,
      peakMc: mcAtPost,
      outcome: 'OPEN',
      lastChecked: Date.now(),
    };
    if (meta && meta.source) record.source = meta.source;
    if (meta && meta.tgMessageUrl) record.tgMessageUrl = meta.tgMessageUrl;
    if (meta && meta.tgMessageId) record.tgMessageId = meta.tgMessageId;
    if (meta && meta.tgChannel) record.tgChannel = meta.tgChannel;
    // Disk first so the JSONL is the authoritative log — if the write fails
    // we bail rather than leaving in-memory state ahead of disk.
    try {
      fs.appendFileSync(path.join(STORAGE, CALLS_FILE), JSON.stringify(record) + '\n');
    } catch (err) {
      console.warn('[track-record] failed to persist call:', err.message);
      return null;
    }
    callsIndex.set(id, record);
    indexCallByCA(record);
    persistCall(record);   // durable mirror — survives redeploys
    leaderboardCache = null;
    const sourceTag = record.source ? ` [${record.source}]` : '';
    console.log(`[track-record] logged ${record.verdict} call for ${record.symbol} @ $${record.entryMc} (inv <$${record.invalidationMc})${sourceTag}`);
    return record;
  } catch (err) {
    console.warn('[track-record] logCall failed:', err && err.message);
    return null;
  }
}

function loadCallsFromDisk() {
  try {
    const callsPath = path.join(STORAGE, CALLS_FILE);
    if (fs.existsSync(callsPath)) {
      const lines = fs.readFileSync(callsPath, 'utf8').split(/\r?\n/);
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const rec = JSON.parse(line);
          if (rec && rec.id) {
            const hydrated = {
              ...rec,
              peakMc: rec.peakMc || rec.entryMc,
              outcome: rec.outcome || 'OPEN',
              lastChecked: rec.lastChecked || rec.ts,
            };
            callsIndex.set(rec.id, hydrated);
            indexCallByCA(hydrated);
          }
        } catch (_) {}
      }
    }
    const outcomesPath = path.join(STORAGE, OUTCOMES_FILE);
    if (fs.existsSync(outcomesPath)) {
      const lines = fs.readFileSync(outcomesPath, 'utf8').split(/\r?\n/);
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const ev = JSON.parse(line);
          const rec = ev && ev.id ? callsIndex.get(ev.id) : null;
          if (rec) {
            if (ev.peakMc && ev.peakMc > rec.peakMc) rec.peakMc = ev.peakMc;
            if (ev.outcome && ev.outcome !== 'OPEN') rec.outcome = ev.outcome;
            rec.lastChecked = ev.ts || rec.lastChecked;
          }
        } catch (_) {}
      }
    }
    // Replay milestone events so we don't double-fire 2x/5x/... after a restart.
    const milestonesPath = path.join(STORAGE, TG_MILESTONES_FILE);
    if (fs.existsSync(milestonesPath)) {
      const lines = fs.readFileSync(milestonesPath, 'utf8').split(/\r?\n/);
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const ev = JSON.parse(line);
          const rec = ev && ev.id ? callsIndex.get(ev.id) : null;
          if (rec && Number.isFinite(ev.milestone)) {
            rec.milestonesHit = Array.isArray(rec.milestonesHit) ? rec.milestonesHit : [];
            if (!rec.milestonesHit.includes(ev.milestone)) rec.milestonesHit.push(ev.milestone);
          }
        } catch (_) {}
      }
    }
    console.log(`[track-record] loaded ${callsIndex.size} historical calls`);
  } catch (err) {
    console.warn('[track-record] loadCallsFromDisk failed:', err && err.message);
  }
}

// ── Durable call persistence (Postgres) ─────────────────────────────────────
// The deploy host's storage/ is ephemeral — wiped on every redeploy — so the
// JSONL log loses the leaderboard each time. Postgres survives redeploys, so
// it's the real source of truth. JSONL is kept as a local-dev mirror.
let callsDbReady = false;

async function ensureCallsSchema() {
  if (!process.env.DATABASE_URL) {
    console.log('[track-record] no DATABASE_URL — calls persist to JSONL only (NOT redeploy-safe)');
    return false;
  }
  await pool.query(`CREATE TABLE IF NOT EXISTS calls (
    id          TEXT PRIMARY KEY,
    ca          TEXT,
    ts          BIGINT,
    source      TEXT,
    outcome     TEXT,
    data        JSONB NOT NULL,
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  await pool.query(`CREATE INDEX IF NOT EXISTS calls_ts_idx ON calls (ts)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS calls_ca_idx ON calls (ca)`);
  // Generic durable key-value store. Used by the weekly report to remember which
  // week it last sent (so a redeploy can't trigger a duplicate recap), and reusable
  // for any future single-value marker that must survive redeploys.
  await pool.query(`CREATE TABLE IF NOT EXISTS app_state (
    key         TEXT PRIMARY KEY,
    value       TEXT,
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  callsDbReady = true;
  return true;
}

// In-memory fallback when there is no DATABASE_URL — markers won't survive a
// redeploy in that mode, which is the same (documented) tradeoff as JSONL calls.
const appStateMem = new Map();
async function getAppState(key) {
  if (!callsDbReady) return appStateMem.has(key) ? appStateMem.get(key) : null;
  try {
    const { rows } = await pool.query('SELECT value FROM app_state WHERE key = $1', [key]);
    return rows.length ? rows[0].value : null;
  } catch (err) {
    console.warn('[app-state] read failed:', err && err.message);
    return appStateMem.has(key) ? appStateMem.get(key) : null;
  }
}
async function setAppState(key, value) {
  appStateMem.set(key, value);
  if (!callsDbReady) return;
  try {
    await pool.query(
      `INSERT INTO app_state (key, value, updated_at) VALUES ($1, $2, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [key, value]
    );
  } catch (err) {
    console.warn('[app-state] write failed:', err && err.message);
  }
}

// Fire-and-forget upsert. Called on every create + every grade mutation. We
// never block the scanner / grader on DB latency; errors are logged, not thrown.
function persistCall(record) {
  if (!callsDbReady || !record || !record.id) return;
  pool.query(
    `INSERT INTO calls (id, ca, ts, source, outcome, data, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, NOW())
     ON CONFLICT (id) DO UPDATE SET
       ca = EXCLUDED.ca, ts = EXCLUDED.ts, source = EXCLUDED.source,
       outcome = EXCLUDED.outcome, data = EXCLUDED.data, updated_at = NOW()`,
    [
      record.id,
      record.ca || null,
      record.ts || null,
      record.source || null,
      record.outcome || null,
      JSON.stringify(record),
    ]
  ).catch(err => console.warn('[track-record] persistCall failed:', err && err.message));
}

// Hydrate callsIndex from Postgres on boot. Loads the leaderboard window (30d)
// which is a superset of the grader's 7d OPEN window. Returns count loaded.
async function loadCallsFromDb() {
  if (!callsDbReady) return 0;
  const cutoff = Date.now() - LEADERBOARD_WINDOW_MS;
  const { rows } = await pool.query(`SELECT data FROM calls WHERE ts >= $1`, [cutoff]);
  let n = 0;
  for (const row of rows) {
    const rec = row.data;  // pg parses JSONB into a JS object
    if (rec && rec.id) {
      const hydrated = {
        ...rec,
        peakMc: rec.peakMc || rec.entryMc,
        outcome: rec.outcome || 'OPEN',
        lastChecked: rec.lastChecked || rec.ts,
        milestonesHit: Array.isArray(rec.milestonesHit) ? rec.milestonesHit : [],
      };
      callsIndex.set(rec.id, hydrated);
      indexCallByCA(hydrated);
      n++;
    }
  }
  return n;
}

function writeOutcomeEvent(ev) {
  try {
    fs.appendFile(path.join(STORAGE, OUTCOMES_FILE), JSON.stringify(ev) + '\n', (err) => {
      if (err) console.warn('[track-record] outcome write failed:', err.message);
    });
  } catch (_) {}
}

// Milestone events are append-only so a restart can rebuild `milestonesHit`
// from disk and avoid double-firing the same notification.
function writeMilestoneEvent(ev) {
  try {
    fs.appendFile(path.join(STORAGE, TG_MILESTONES_FILE), JSON.stringify(ev) + '\n', (err) => {
      if (err) console.warn('[track-record] milestone write failed:', err.message);
    });
  } catch (_) {}
}

// Format a signed PnL percentage from a multiple: 2.0x → "+100%", 11.3x → "+1,030%".
function tgFormatPnlPct(multiple) {
  if (!Number.isFinite(multiple) || multiple <= 0) return '—';
  const pct = (multiple - 1) * 100;
  const sign = pct >= 0 ? '+' : '';
  return `${sign}${Math.round(pct).toLocaleString('en-US')}%`;
}

// Post a PnL follow-up to the public channel that REPLIES to (tags) the original
// fresh-pair call. Only fires for tg-public records with a stored numeric
// tgMessageId (records logged before reply-tagging shipped have null), and only
// from 2x up — the grader gates the call site at TG_MILESTONES[0] === 2, so a
// PnL reply is never dropped on a flat or losing position. The PnL is measured
// against mcAtPost (the real MC when the token was shilled), not an aspirational
// entry, so the number a subscriber sees matches what they could have made.
async function tgPostMilestone({ rec, multiple, currentMc }) {
  const channelId = process.env.TELEGRAM_PUBLIC_CHANNEL_ID;
  if (!channelId) return false;
  const calledMc = rec && (rec.mcAtPost || rec.entryMc);
  if (!rec || !rec.tgMessageId || !calledMc) return false;

  // Tier the emoji so a 100x feels different from a 2x.
  const emoji = multiple >= 100 ? '💎'
              : multiple >= 25  ? '🔥'
              : multiple >= 10  ? '🚀'
              : '✅';
  const sym = tgEscapeHtml(rec.symbol || '?');
  const livePnl = tgFormatPnlPct(currentMc / calledMc);
  const peakMc  = rec.peakMc && rec.peakMc > currentMc ? rec.peakMc : null;
  const text = [
    `${emoji} <b>$${sym} — ${multiple}x CALL</b>`,
    `📈 PnL: <b>${livePnl}</b> (${multiple}x from our call)`,
    `Called at ${tgFormatMc(calledMc)} MC → Now ${tgFormatMc(currentMc)} MC`,
    peakMc ? `Peak ${tgFormatMc(peakMc)} MC (${tgFormatPnlPct(peakMc / calledMc)})` : null,
    rec.ca ? `CA: <code>${tgEscapeHtml(rec.ca)}</code>` : null,
  ].filter(Boolean).join('\n');

  try {
    await tgPostMessage({
      channelId,
      text,
      disablePreview: true,
      replyToMessageId: rec.tgMessageId,
    });
    console.log(`[pnl] ${multiple}x $${rec.symbol} ${livePnl} posted (replied to msg ${rec.tgMessageId})`);
    return true;
  } catch (err) {
    if (err && err.name === 'TelegramRateLimitError') {
      console.warn(`[pnl] ${multiple}x $${rec.symbol} 429 — retry after ${err.retryAfter}s`);
    } else {
      console.warn(`[pnl] failed to post ${multiple}x for $${rec.symbol}:`, err && err.message);
    }
    return false;
  }
}

async function gradeOpenCalls() {
  try {
    if (dexBreakerOpen()) {
      console.log('[grader] skipping sweep — DexScreener breaker open');
      return;
    }
    const now = Date.now();
    const open = [];
    for (const rec of callsIndex.values()) {
      // LOSS and EXPIRED are terminal — no further price tracking. WIN records
      // stay in the tracking set so trending posts can keep firing higher
      // milestones (2x → 5x → 10x ...) as the runner climbs.
      if (rec.outcome === 'LOSS' || rec.outcome === 'EXPIRED') continue;
      if (now - rec.ts > CALL_EXPIRY_MS) {
        rec.outcome = 'EXPIRED';
        writeOutcomeEvent({ id: rec.id, ts: now, outcome: 'EXPIRED', peakMc: rec.peakMc });
        persistCall(rec);
        leaderboardCache = null;
        continue;
      }
      if (rec.parseStatus !== 'ok') continue;
      if (!rec.ca) continue;
      open.push(rec);
    }
    if (open.length === 0) return;

    // Batch CAs 30 per request (DexScreener tokens endpoint supports this).
    let graded = 0;
    for (let i = 0; i < open.length; i += 30) {
      const batch = open.slice(i, i + 30);
      const url = `https://api.dexscreener.com/latest/dex/tokens/${batch.map(r => r.ca).join(',')}`;
      try {
        const r = await fetch(url, { timeout: 15000, headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' } });
        noteDexResponse(r.status);
        if (!r.ok) continue;
        const data = await r.json();
        const pairs = Array.isArray(data.pairs) ? data.pairs : [];
        // Pick the most-liquid pair per CA.
        const byCa = new Map();
        for (const p of pairs) {
          const addr = p && p.baseToken && p.baseToken.address;
          if (!addr) continue;
          const liq = Number(p.liquidity && p.liquidity.usd || 0);
          const prev = byCa.get(addr);
          if (!prev || liq > prev._liq) byCa.set(addr, { ...p, _liq: liq });
        }
        for (const rec of batch) {
          const p = byCa.get(rec.ca);
          if (!p) continue;
          const mc = Number(p.fdv || p.marketCap || 0);
          if (!mc) continue;
          if (mc > (rec.peakMc || 0)) rec.peakMc = mc;
          rec.lastChecked = Date.now();

          // Base every multiple/PnL figure on the REAL market cap at call time
          // (mcAtPost), falling back to entryMc for records logged before that
          // field existed. This is the same base the WIN/LOSS grader uses, so the
          // public PnL reply and the leaderboard outcome can never disagree.
          const gradeBase = rec.mcAtPost || rec.entryMc;

          // PnL follow-ups for fresh tg-public pairs: every time the current MC
          // crosses a new 2x/5x/10x... threshold, post a PnL reply tagging the
          // original call. Gated at 2x+ by design (TG_MILESTONES starts at 2) —
          // we never reply with a sub-2x or losing PnL on the public funnel.
          // Fires once per threshold via the milestonesHit array.
          if (rec.source === 'tg-public' && rec.tgMessageId && gradeBase) {
            const multiple = mc / gradeBase;
            rec.milestonesHit = Array.isArray(rec.milestonesHit) ? rec.milestonesHit : [];
            for (const m of TG_MILESTONES) {
              if (multiple >= m && !rec.milestonesHit.includes(m)) {
                rec.milestonesHit.push(m);
                writeMilestoneEvent({ id: rec.id, ts: Date.now(), milestone: m, currentMc: mc, peakMc: rec.peakMc });
                // Fire-and-forget — PnL post failure shouldn't block grading.
                tgPostMilestone({ rec, multiple: m, currentMc: mc }).catch(err =>
                  console.warn(`[pnl] dispatch error for ${rec.symbol}:`, err && err.message)
                );
              }
            }
          }

          // WIN/LOSS detection only runs while the record is still OPEN. Once
          // WIN is set we keep tracking peak + milestones above but don't
          // re-fire writeOutcomeEvent. LOSS / invalidation halts tracking next sweep.
          if (!rec.outcome || rec.outcome === 'OPEN') {
            const winMultiple = rec.verdict === 'RUNNER CANDIDATE' ? 3 : 2;
            // Grade off mcAtPost (real MC when the call dropped), NOT the AI's
            // aspirational entry trigger — a never-filled limit entry must not be
            // scorable as a win or a loss. gradeBase is defined above.
            if (mc >= gradeBase * winMultiple) {
              rec.outcome = 'WIN';
              rec.lossStrikes = 0;
              writeOutcomeEvent({ id: rec.id, ts: Date.now(), outcome: 'WIN', peakMc: rec.peakMc, currentMc: mc });
              graded++;
              leaderboardCache = null;
            } else if (mc <= rec.invalidationMc) {
              // Sustained-breach rule: a single sweep below invalidation is NOT a
              // loss. Fresh memecoins routinely wick −50% and recover within
              // minutes — grading on the first touch marked recoverable wicks as
              // permanent LOSSES and inflated the loss count. Require the breach
              // to hold across LOSS_CONFIRM_STRIKES consecutive sweeps (~5min
              // apart) before locking the LOSS.
              rec.lossStrikes = (rec.lossStrikes || 0) + 1;
              if (rec.lossStrikes >= LOSS_CONFIRM_STRIKES) {
                rec.outcome = 'LOSS';
                writeOutcomeEvent({ id: rec.id, ts: Date.now(), outcome: 'LOSS', peakMc: rec.peakMc, currentMc: mc });
                graded++;
                leaderboardCache = null;
              } else {
                console.log(`[grader] ${rec.symbol} below invalidation ${tgFormatMc(rec.invalidationMc)} (strike ${rec.lossStrikes}/${LOSS_CONFIRM_STRIKES}) — awaiting confirm`);
              }
            } else if (rec.lossStrikes) {
              // Recovered back above invalidation before confirmation — it was a
              // wick, not a breakdown. Reset so it isn't held against the call.
              rec.lossStrikes = 0;
            }
          }

          // Persist the updated record (peak / milestones / outcome / lastChecked)
          // so the grade survives a redeploy. One upsert per matched token per sweep.
          persistCall(rec);
        }
      } catch (err) {
        console.warn('[grader] batch fetch failed:', err && err.message);
      }
    }
    if (open.length) console.log(`[grader] sweep ${open.length} open calls, ${graded} graded`);
  } catch (err) {
    console.warn('[grader] sweep error:', err && err.message);
  }
}

// ── Phase 2: GMGN whale-match poller ────────────────────────────────────────
// Polls GMGN's `track smartmoney --side buy` every 30s. For each trade, if its
// CA matches a logged AI call (via callsByCA) AND the call is recent + still
// OPEN, we record a "whale confirmation" — surfaced on the public leaderboard
// as proof that independent smart-money agrees with our verdicts.
const { fetchSmartmoneyBuys } = require('./gmgnTrack');
const WHALE_MATCHES_FILE = 'whale-matches.jsonl';
const GMGN_POLL_MS = 30 * 1000;
const GMGN_BREAKER_COOLOFF_MS = 60 * 1000;
const GMGN_BREAKER_THRESHOLD = 3;
const WHALE_MATCH_WINDOW_MS = 6 * 60 * 60 * 1000;
const WHALE_MATCHES_KEEP = 50;
const WHALE_TX_SEEN_KEEP = 5000;
const GMGN_BLOCKLIST = new Set([
  'So11111111111111111111111111111111111111112', // WSOL
  'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', // USDC
  'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', // USDT
]);
const whaleMatchesRecent = [];        // ring buffer of latest matches
const whaleMatchTxSeen = new Set();   // de-dupe by tx hash
const whaleMatchTxOrder = [];         // FIFO for LRU trimming of the Set
let gmgnBreakerOpenUntil = 0;
let gmgnConsecutiveErrors = 0;
function gmgnBreakerOpen() { return Date.now() < gmgnBreakerOpenUntil; }

function markTxSeen(hash) {
  if (!hash || whaleMatchTxSeen.has(hash)) return;
  whaleMatchTxSeen.add(hash);
  whaleMatchTxOrder.push(hash);
  if (whaleMatchTxOrder.length > WHALE_TX_SEEN_KEEP) {
    const drop = whaleMatchTxOrder.shift();
    whaleMatchTxSeen.delete(drop);
  }
}

function pickCallForMatch(ca, nowMs) {
  const ids = callsByCA.get(ca);
  if (!ids || ids.size === 0) return null;
  let best = null;
  for (const id of ids) {
    const rec = callsIndex.get(id);
    if (!rec) continue;
    if (rec.outcome && rec.outcome !== 'OPEN') continue;
    if (nowMs - rec.ts > WHALE_MATCH_WINDOW_MS) continue;
    if (!best || rec.ts > best.ts) best = rec;
  }
  return best;
}

function pushWhaleMatch(match) {
  whaleMatchesRecent.push(match);
  if (whaleMatchesRecent.length > WHALE_MATCHES_KEEP) {
    whaleMatchesRecent.splice(0, whaleMatchesRecent.length - WHALE_MATCHES_KEEP);
  }
}

function loadWhaleMatchesFromDisk() {
  try {
    const p = path.join(STORAGE, WHALE_MATCHES_FILE);
    if (!fs.existsSync(p)) return;
    const lines = fs.readFileSync(p, 'utf8').split(/\r?\n/);
    const records = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      try { records.push(JSON.parse(line)); } catch (_) {}
    }
    // Newest first, take what we need for hydration.
    records.sort((a, b) => (b.ts || 0) - (a.ts || 0));
    const recentSlice = records.slice(0, WHALE_MATCHES_KEEP).reverse();
    for (const m of recentSlice) pushWhaleMatch(m);
    const txSlice = records.slice(0, WHALE_TX_SEEN_KEEP);
    for (const m of txSlice) markTxSeen(m.txHash);
    console.log(`[gmgn] hydrated ${whaleMatchesRecent.length} recent matches, ${whaleMatchTxSeen.size} tx-hashes`);
  } catch (err) {
    console.warn('[gmgn] loadWhaleMatchesFromDisk failed:', err && err.message);
  }
}

async function pollGmgnAndMatch() {
  if (!process.env.GMGN_API_KEY) return;
  if (gmgnBreakerOpen()) return;
  let trades;
  try {
    trades = await fetchSmartmoneyBuys({ chain: 'sol', side: 'buy', limit: 30 });
    if (gmgnConsecutiveErrors > 0) console.log('[gmgn breaker] reset (ok after errors)');
    gmgnConsecutiveErrors = 0;
  } catch (err) {
    gmgnConsecutiveErrors++;
    console.warn(`[gmgn] poll failed (${gmgnConsecutiveErrors}/${GMGN_BREAKER_THRESHOLD}):`, err && err.message);
    if (gmgnConsecutiveErrors >= GMGN_BREAKER_THRESHOLD && !gmgnBreakerOpen()) {
      gmgnBreakerOpenUntil = Date.now() + GMGN_BREAKER_COOLOFF_MS;
      console.warn(`[gmgn breaker] OPEN for ${GMGN_BREAKER_COOLOFF_MS / 1000}s`);
    }
    return;
  }
  const now = Date.now();
  let matched = 0;
  let skippedBlocklist = 0;
  for (const t of trades) {
    const ca = t && t.base_address;
    const tx = t && t.transaction_hash;
    if (!ca || !tx) continue;
    if (GMGN_BLOCKLIST.has(ca)) { skippedBlocklist++; continue; }
    if (whaleMatchTxSeen.has(tx)) continue;
    markTxSeen(tx);
    const call = pickCallForMatch(ca, now);
    if (!call) continue;
    const match = {
      ts: now,
      tradeTs: Number(t.timestamp) > 0 ? Number(t.timestamp) * 1000 : now,
      txHash: tx,
      wallet: t.maker || '',
      walletTags: (t.maker_info && Array.isArray(t.maker_info.tags)) ? t.maker_info.tags : [],
      ca,
      symbol: (t.base_token && t.base_token.symbol) || call.symbol || '',
      amountUsd: Number(t.amount_usd) || 0,
      callId: call.id,
      callVerdict: call.verdict,
      callTs: call.ts,
    };
    try {
      fs.appendFileSync(path.join(STORAGE, WHALE_MATCHES_FILE), JSON.stringify(match) + '\n');
    } catch (err) {
      console.warn('[gmgn] failed to persist match:', err && err.message);
      continue;
    }
    pushWhaleMatch(match);
    leaderboardCache = null;
    matched++;
    console.log(`[gmgn] match: ${match.symbol} bought by ${match.wallet.slice(0, 4)}…${match.wallet.slice(-4)} ($${Math.round(match.amountUsd)}) — call was ${Math.round((now - call.ts) / 60000)}m ago [${call.verdict}]`);
  }
  console.log(`[gmgn] poll: ${trades.length} trades, ${matched} matches${skippedBlocklist ? `, ${skippedBlocklist} blocklisted` : ''}`);
}

// ── Phase 3: Telegram bot autonomous scanner ────────────────────────────────
// Every 5 min: pull fresh Pump.fun tokens, then split into TWO independent
// routing tracks (NOT cross-posted — they target different audiences):
//
//   PUBLIC channel = TRENDING TRACK (firehose, no AI)
//     Objective filter only: age window, MC range, replyCount/socials, recent
//     activity. We are NOT making a buy call here — we are surfacing what
//     pump.fun is currently trending. Cheap to produce, drives funnel.
//     Calls logged with source='tg-public' so the leaderboard tracks whether
//     these trending picks actually move (proves the surfacing has signal).
//
//   PRIVATE channel = CONVICTION TRACK (AI-gated, premium product)
//     Top N candidates by liq are run through generateAiSummary, then four
//     gates stack to target ~65-75% win rate:
//       1. parseStatus === 'ok'                          — AI emitted a parseable thesis
//       2. Verdict ∈ {VERY BULLISH, RUNNER CANDIDATE}    — drops BULLISH (too soft)
//       3. AI confidence score ≥ 70                       — top-quartile only
//       4. Token has DEX-side data (post-grad or active)  — pre-grad is unverifiable
//       5. Adversarial refute pass — a skeptic AI fails to break the thesis
//     Gate 5 is the difference between a ~55% feed and a ~70% feed: it runs a
//     SECOND AI call reframed as a ruthless auditor and only posts if the
//     bullish case survives. Fail-closed. This is the paid surface — every
//     call carries entry/target/invalidation. Daily cap bounds the volume.
//
// Two separate logCall sources (tg-public / tg-private). The leaderboard
// filter (buildLeaderboardPayload) still keys on tg-public — that's now the
// trending stream, not the AI stream, which is exactly what the user wants
// shown publicly.
const { postMessage: tgPostMessage, buildMessageUrl: tgBuildMessageUrl, TelegramRateLimitError } = require('./telegramBot');
const TG_SCAN_INTERVAL_MS = 5 * 60 * 1000;
// Fresh-launch scanner config: catch tokens within the first 30 min of life
// when MC is still sub-$15K and liq is in the $5-7K bonding-curve sweet spot.
// This is the entry zone where a 10-100x is still mathematically reachable.
const TG_AGE_MIN_MS = 60 * 1000;             // 60s — give the bonding curve a beat to settle
const TG_AGE_MAX_MS = 30 * 60 * 1000;        // 30min — "just launched" hard cap
const TG_LIQ_FLOOR_USD = 5000;               // pre-grad bonding curve sweet spot (only enforced when liq is reported)
const TG_LIQ_CEILING_USD = 7000;             // above this, the migration is imminent / done
const TG_MCAP_FLOOR_USD = 4000;              // sub-$4K MC = dust / no traction yet — skip
const TG_MCAP_CEILING_USD = 15_000;          // sub-$15K MC = early entry; above = too late for a 10x
// NOTE: fresh pump.fun bonding-curve tokens report liquidity = $0 because
// DexScreener hasn't indexed the pair pre-graduation. The OLD filter required
// liq in [$5K,$7K], which those tokens can NEVER satisfy → the public feed went
// permanently dry. The filter now gates pre-grad/liq-unknown tokens on MARKET
// CAP ([$4K,$15K]) — the bonding-curve depth proxy the AI/rug engine already
// trusts — and only enforces the liquidity sweet-spot band when liq is actually
// reported (> 0).
// Milestone notifications: each multiple fires ONCE per token, replying to
// the original call message so subscribers see the win chain.
const TG_MILESTONES = [2, 5, 10, 25, 50, 100];
const TG_MILESTONES_FILE = 'call-milestones.jsonl';
const TG_MAX_AI_EVALS_PER_SCAN = 5;
const TG_MAX_PUBLIC_POSTS_PER_SCAN = 3;      // cap trending firehose: 3 × 12 cycles/hr = 36/hr ≪ TG limit
const TG_PUBLIC_DAILY_CAP = 60;              // soft cap — well above the "50 calls/day" funnel target
// PACING — spread the daily cap across the whole UTC day instead of front-loading.
// BUG THIS FIXES: the daily counter resets at UTC midnight (tgTodayUtc uses
// toISOString, always UTC). Without pacing, 3 posts/scan × 12 scans/hr = up to
// 36/hr, which burns the 60-call cap in under 2 hours right after the midnight
// reset — so for an operator at UTC+1 the feed comes alive ~1am local, dumps all
// 60 calls by ~3am, then goes dark for the next ~21 hours. Enforcing a minimum
// gap between public posts spreads ~60 calls evenly across 24h (24h/60 ≈ 24m;
// 18m gives headroom for an intermittent fresh-launch feed that isn't always hot).
const TG_PUBLIC_MIN_GAP_MS = 18 * 60 * 1000; // ≥18 min between public posts
let tgLastPublicPostAt = 0;
// Tightened conviction gates targeting ~55-65% win rate (balanced volume).
// BULLISH dropped — too soft a tier; many BULLISH calls finish flat-to-loss.
// Score floor raised from 0 → 70: AI's own confidence has to be in the top
// quartile, not just "lean positive". Pre-grad tokens (no DEX data) are
// blocked at the post site even when the AI gives a high verdict, because
// they're un-graded and their on-chain reality often diverges from the
// bonding-curve metadata the AI is reasoning over.
const TG_PRIVATE_VERDICTS = new Set(['VERY BULLISH', 'RUNNER CANDIDATE']);
const TG_PRIVATE_MIN_SCORE = 70;
// RUNNER CANDIDATEs are fresh launches (age 1-30m) — their mature metrics
// (h24 vol, BSR, liq depth) haven't formed yet, so the conviction score is
// structurally lower even when early-signal factors (KOL pickup, narrative,
// clean launch) are strong. Applying the 70 floor here was silently dropping
// valid runners. Use a lower floor for Track B; the RUNNER CHECKLIST (factors
// ≥3/5) + adversarial refute are the real quality gates for these.
const TG_PRIVATE_MIN_RUNNER_SCORE = 50;
const TG_PRIVATE_REQUIRE_POST_GRAD = true;
// Adversarial verification: after a candidate clears the cheap gates, a second
// AI pass — reframed as a ruthless skeptic — tries to REFUTE the bullish
// thesis. We only post if the thesis survives. This is the layer that lifts
// the win rate from ~55-65% toward 65-75%: it kills plausible-but-flawed calls
// (wash volume, bundled buys, thin liq, peaked momentum) that a single bullish
// pass rationalizes away. Fail-closed — a refuter error counts as a refutation.
const TG_PRIVATE_ADVERSARIAL = true;
const TG_PRIVATE_REFUTE_VOTES = 1;   // bump to 3 for majority-vote (3× Groq cost on survivors only)
const TG_PRIVATE_DAILY_CAP = 8;
const TG_POSTS_FILE = 'telegram-posts.jsonl';
const TG_SCAN_SEEN_MAX = 2000;            // session cap so the Set doesn't grow unbounded
// Separate daily counters so private cap doesn't starve public and vice versa.
const tgPrivateDay = { date: '', count: 0 };
const tgPublicDay = { date: '', count: 0 };
const tgScanSeen = new Set();             // CAs we've already TRENDING-posted (public)
const tgScanSeenOrder = [];
const tgAiSeen = new Set();               // CAs we've already AI-evaluated for private
const tgAiSeenOrder = [];

// ── Scanner liveness telemetry ──────────────────────────────────────────────
// Lets /api/debug/tg-scan answer "is the 24/7 scanner actually alive, and when
// did it last post?" without log access. Updated by scanAndPost on every sweep.
const tgLiveness = {
  startedAt: Date.now(),
  lastScanAt: 0,          // last time a scan sweep completed (success or empty)
  lastScanResult: null,   // { items, candidates, publicPosts, privatePosts } of last sweep
  lastScanError: null,    // { at, message } of last sweep that threw before completing
  lastPublicPostAt: 0,    // last time a trending post actually went out
  totalSweeps: 0,
};

function tgMarkScanSeen(ca) {
  if (!ca || tgScanSeen.has(ca)) return;
  tgScanSeen.add(ca);
  tgScanSeenOrder.push(ca);
  if (tgScanSeenOrder.length > TG_SCAN_SEEN_MAX) {
    const drop = tgScanSeenOrder.shift();
    tgScanSeen.delete(drop);
  }
}
function tgMarkAiSeen(ca) {
  if (!ca || tgAiSeen.has(ca)) return;
  tgAiSeen.add(ca);
  tgAiSeenOrder.push(ca);
  if (tgAiSeenOrder.length > TG_SCAN_SEEN_MAX) {
    const drop = tgAiSeenOrder.shift();
    tgAiSeen.delete(drop);
  }
}

function tgTodayUtc() {
  return new Date().toISOString().slice(0, 10);
}
function tgPrivateDailyRemaining() {
  const day = tgTodayUtc();
  if (tgPrivateDay.date !== day) return TG_PRIVATE_DAILY_CAP;
  return Math.max(0, TG_PRIVATE_DAILY_CAP - tgPrivateDay.count);
}
function tgBumpPrivateDay() {
  const day = tgTodayUtc();
  if (tgPrivateDay.date !== day) { tgPrivateDay.date = day; tgPrivateDay.count = 0; }
  tgPrivateDay.count++;
  persistTgDailyState();
}
function tgPublicDailyRemaining() {
  const day = tgTodayUtc();
  if (tgPublicDay.date !== day) return TG_PUBLIC_DAILY_CAP;
  return Math.max(0, TG_PUBLIC_DAILY_CAP - tgPublicDay.count);
}
function tgBumpPublicDay() {
  const day = tgTodayUtc();
  if (tgPublicDay.date !== day) { tgPublicDay.date = day; tgPublicDay.count = 0; }
  tgPublicDay.count++;
  persistTgDailyState();
}

// ── Durable daily-cap + pacing state ─────────────────────────────────────────
// The daily caps and the pacing clock are in-memory, so a mid-day redeploy used
// to reset them to zero — re-opening the full daily cap (burst risk) and zeroing
// the pacing gap. Persist to app_state (Postgres) so they survive restarts.
const TG_DAILY_STATE_KEY = 'tg_daily_state';
function persistTgDailyState() {
  setAppState(TG_DAILY_STATE_KEY, JSON.stringify({
    publicDay: tgPublicDay,
    privateDay: tgPrivateDay,
    lastPublicPostAt: tgLastPublicPostAt,
  })).catch(() => {});
}
async function hydrateTgDailyState() {
  try {
    const raw = await getAppState(TG_DAILY_STATE_KEY);
    if (!raw) return;
    const s = JSON.parse(raw);
    const today = tgTodayUtc();
    // Only restore counters that belong to the CURRENT UTC day — a stale day's
    // count must not carry over (that would wrongly suppress today's feed). The
    // pacing clock is always restored so a redeploy can't bypass the min-gap.
    if (s.publicDay && s.publicDay.date === today) {
      tgPublicDay.date = s.publicDay.date; tgPublicDay.count = Number(s.publicDay.count) || 0;
    }
    if (s.privateDay && s.privateDay.date === today) {
      tgPrivateDay.date = s.privateDay.date; tgPrivateDay.count = Number(s.privateDay.count) || 0;
    }
    if (Number.isFinite(s.lastPublicPostAt)) tgLastPublicPostAt = s.lastPublicPostAt;
    console.log(`[tg-state] hydrated caps — public ${tgPublicDay.count}/${TG_PUBLIC_DAILY_CAP}, private ${tgPrivateDay.count}/${TG_PRIVATE_DAILY_CAP}`);
  } catch (err) {
    console.warn('[tg-state] hydrate failed:', err && err.message);
  }
}

function tgEscapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}
function tgFormatMc(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return '—';
  if (v >= 1e9) return `$${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `$${(v / 1e6).toFixed(2)}M`;
  if (v >= 1e3) return `$${(v / 1e3).toFixed(1)}K`;
  return `$${v.toFixed(0)}`;
}

// PRIVATE channel template — AI conviction call. Shows verdict + entry/target/invalid.
function tgFormatPrivateMessage({ item, parsed }) {
  const sym = tgEscapeHtml(item.symbol || '?');
  const ca = item.baseTokenAddress || '';
  const chartUrl = ca ? `https://dexscreener.com/solana/${ca}` : null;
  const header = '🔥 <b>PREMIUM CONVICTION CALL</b>';
  const headline = parsed.score != null
    ? `<b>$${sym}</b> — ${tgEscapeHtml(parsed.verdict)}\nScore: ${parsed.score}/100`
    : `<b>$${sym}</b> — ${tgEscapeHtml(parsed.verdict)}`;
  const mcLines = [
    parsed.entryMc ? `Entry MC: ${tgFormatMc(parsed.entryMc)}` : null,
    parsed.targetMc ? `Target MC: ${tgFormatMc(parsed.targetMc)}` : null,
    parsed.invalidationMc ? `Invalid below: ${tgFormatMc(parsed.invalidationMc)}` : null,
  ].filter(Boolean).join('\n');
  const caBlock = ca
    ? `CA: <code>${tgEscapeHtml(ca)}</code>${chartUrl ? `\n📊 <a href="${tgEscapeHtml(chartUrl)}">chart</a>` : ''}`
    : '';
  const subnote = '<i>Premium subscribers only — AI-graded conviction play.</i>';
  return [header, headline, mcLines, caBlock, '<i>Not financial advice. DYOR.</i>', subnote]
    .filter(Boolean).join('\n\n');
}

// PUBLIC channel template — TRENDING surface, no AI verdict. We name what's
// moving on pump.fun right now + show MC/age/socials. Deliberately NOT a call:
// no entry, no target, no invalidation. The "AlphaDegen call" framing lives
// in the private channel; public is the funnel.
function tgFormatTrendingMessage({ item }) {
  const sym = tgEscapeHtml(item.symbol || '?');
  const name = tgEscapeHtml(item.name || item.symbol || '?');
  const ca = item.baseTokenAddress || '';
  const mc = Number(item.fdv || 0);
  const liq = Number(item.liquidityUsd || 0);
  const vol24 = Number(item.volume24h || 0);
  const ageMs = item.pairCreatedAt ? (Date.now() - Number(item.pairCreatedAt)) : null;
  const ageStr = ageMs != null
    ? (ageMs < 60_000 ? `${Math.round(ageMs / 1000)}s`
      : ageMs < 3600_000 ? `${Math.round(ageMs / 60_000)}m`
      : ageMs < 86_400_000 ? `${Math.round(ageMs / 3_600_000)}h`
      : `${Math.round(ageMs / 86_400_000)}d`)
    : '?';
  const replyCount = Number(item.replyCount || 0);
  const isGrad = !!item.isGraduated;

  const chartUrl = ca ? `https://dexscreener.com/solana/${ca}` : null;
  const pumpUrl = ca ? `https://pump.fun/${ca}` : null;
  const hasSocials = !!(item.twitter || item.telegram || item.website);
  const socialLine = hasSocials
    ? [
        item.twitter ? `<a href="${tgEscapeHtml(item.twitter)}">𝕏</a>` : null,
        item.telegram ? `<a href="${tgEscapeHtml(item.telegram)}">TG</a>` : null,
        item.website ? `<a href="${tgEscapeHtml(item.website)}">Site</a>` : null,
      ].filter(Boolean).join(' · ')
    : null;

  const statsLine = [
    mc > 0 ? `MC ${tgFormatMc(mc)}` : null,
    liq > 0 ? `Liq ${tgFormatMc(liq)}` : null,
    vol24 > 0 ? `Vol24h ${tgFormatMc(vol24)}` : null,
  ].filter(Boolean).join(' · ');
  const metaLine = [
    `Age ${ageStr}`,
    replyCount > 0 ? `${replyCount} replies` : null,
    isGrad ? '✓ Graduated' : null,
  ].filter(Boolean).join(' · ');

  const linksLine = [
    chartUrl ? `📊 <a href="${tgEscapeHtml(chartUrl)}">chart</a>` : null,
    pumpUrl ? `🚀 <a href="${tgEscapeHtml(pumpUrl)}">pump.fun</a>` : null,
  ].filter(Boolean).join(' · ');

  const caBlock = ca ? `CA: <code>${tgEscapeHtml(ca)}</code>` : '';

  return [
    `🚀 <b>FRESH LAUNCH ON PUMP.FUN</b>`,
    `<b>$${sym}</b> — ${name}`,
    statsLine || null,
    metaLine,
    socialLine ? `Socials: ${socialLine}` : null,
    caBlock,
    linksLine || null,
    `<i>Early-entry surface — not a buy call. PnL replies (2x/5x/10x…) auto-tag this post when it runs. Premium channel runs AI conviction.</i>`,
  ].filter(Boolean).join('\n\n');
}

// Two post paths share the same Telegram send / log / diagnostic write logic;
// the only difference is which formatter renders the message body and whether
// the call also goes into the leaderboard log (only verdict-bearing posts do —
// trending posts have no entry/target so logCall can't produce a useful record).
async function tgPostToChannel({ item, kind, channelId, summary, parsed }) {
  if (!channelId) {
    console.warn(`[tg-scan] no ${kind} channel ID configured`);
    return false;
  }
  const text = kind === 'private'
    ? tgFormatPrivateMessage({ item, parsed })
    : tgFormatTrendingMessage({ item });
  let messageId, tgMessageUrl;
  try {
    const result = await tgPostMessage({ channelId, text, disablePreview: true });
    messageId = result.messageId;
    tgMessageUrl = tgBuildMessageUrl({
      channelId,
      channelUsername: kind === 'public' ? process.env.TELEGRAM_PUBLIC_CHANNEL_USERNAME : null,
      messageId,
    });
  } catch (err) {
    if (err && err.name === 'TelegramRateLimitError') {
      console.warn(`[tg-scan] ${kind} 429 — retry after ${err.retryAfter}s`);
    } else {
      console.warn(`[tg-scan] ${kind} post failed:`, err && err.message);
    }
    return false;
  }
  const source = kind === 'public' ? 'tg-public' : 'tg-private';

  // Only the AI-graded private posts get logCall'd as full track-record entries
  // (they have verdict + entry + invalidation). Trending posts get a lighter
  // record so the leaderboard can still display them — see logTrendingCall.
  if (kind === 'private' && summary) {
    try { logCall(item, summary, { source, tgMessageUrl, tgMessageId: messageId, tgChannel: kind }); } catch (err) {
      console.warn('[tg-scan] logCall failed:', err && err.message);
    }
  } else if (kind === 'public') {
    try { logTrendingCall(item, { source, tgMessageUrl, tgMessageId: messageId, tgChannel: kind }); } catch (err) {
      console.warn('[tg-scan] logTrendingCall failed:', err && err.message);
    }
  }

  try {
    fs.appendFile(
      path.join(STORAGE, TG_POSTS_FILE),
      JSON.stringify({
        ts: Date.now(), kind, channelId, messageId, tgMessageUrl,
        symbol: item.symbol, ca: item.baseTokenAddress,
        verdict: parsed?.verdict || null,
        score: parsed?.score || null,
        mcAtPost: Number(item.fdv || 0) || null,
      }) + '\n',
      () => {}
    );
  } catch (_) {}
  const tag = kind === 'private'
    ? `${parsed?.verdict || '?'}/${parsed?.score ?? '?'}`
    : `MC ${tgFormatMc(item.fdv || 0)}`;
  console.log(`[tg-scan] ${kind} posted ${item.symbol} (${tag}) → msg ${messageId}`);
  return true;
}

// Trending posts don't have an AI verdict, but we still want them on the
// leaderboard so the public funnel can prove the surface has signal. Build a
// minimal call record: entry = MC at post-time, target = 2x, invalidation = 0.5x.
// The same grader (gradeOpenCalls) picks them up via callsByCA.
function logTrendingCall(annotated, meta) {
  if (!annotated || !annotated.baseTokenAddress) return null;
  const entryMc = Number(annotated.fdv) > 0 ? Math.round(Number(annotated.fdv)) : null;
  if (!entryMc) return null;

  // Dedupe by CA — if we've already trending-posted this token recently, skip.
  const dup = findRecentOpenCall(annotated.baseTokenAddress);
  if (dup && dup.source === 'tg-public') {
    console.log(`[trending] skip dup public call for ${annotated.symbol} (existing OPEN ${Math.round((Date.now() - dup.ts) / 60000)}m old)`);
    return null;
  }

  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const record = {
    id,
    ts: Date.now(),
    ca: annotated.baseTokenAddress,
    chain: annotated.chainId || 'solana',
    symbol: annotated.symbol || '',
    name: annotated.name || '',
    verdict: 'TRENDING',  // distinct verdict so leaderboard rows can label it
    score: null,
    entryMc,
    // Public trending posts have no conditional entry trigger — the call IS made
    // at the live MC, so mcAtPost === entryMc. Stored explicitly so the grader
    // and the PnL reply share one base with the private path.
    mcAtPost: entryMc,
    targetMc: entryMc * 2,
    invalidationMc: Math.round(entryMc * 0.5),
    parseStatus: 'ok',  // satisfies leaderboard filter
    peakMc: entryMc,
    outcome: 'OPEN',
    lastChecked: Date.now(),
    source: meta?.source || 'tg-public',
    tgMessageUrl: meta?.tgMessageUrl || null,
    tgMessageId: meta?.tgMessageId || null,   // numeric — required for milestone reply-tagging
    tgChannel: meta?.tgChannel || 'public',
    milestonesHit: [],                         // [2, 5, 10, ...] populated by grader as runner climbs
  };
  try {
    fs.appendFileSync(path.join(STORAGE, CALLS_FILE), JSON.stringify(record) + '\n');
  } catch (err) {
    console.warn('[trending] failed to persist call:', err.message);
    return null;
  }
  callsIndex.set(id, record);
  indexCallByCA(record);
  persistCall(record);   // durable mirror — survives redeploys
  leaderboardCache = null;
  console.log(`[trending] logged TRENDING ${record.symbol} @ ${tgFormatMc(entryMc)} (inv <${tgFormatMc(record.invalidationMc)}) [tg-public msg ${record.tgMessageId || '?'}]`);
  return record;
}

async function scanAndPost() {
  if (!process.env.TELEGRAM_BOT_TOKEN) return;

  // Fresh-launch hunter: sort by created_timestamp DESC so the firehose is
  // tokens that just spawned on the bonding curve. The tight liq + MC band
  // below then filters down to the ones in the sub-$15K-MC entry zone.
  tgLiveness.totalSweeps++;
  let payload;
  try {
    payload = await _runFetchAndIngest('pump', '', { pumpSort: 'created_timestamp' });
  } catch (err) {
    console.warn('[tg-scan] fetch failed:', err && err.message);
    tgLiveness.lastScanAt = Date.now();
    tgLiveness.lastScanError = { at: Date.now(), message: `pump fetch failed: ${err && err.message}` };
    return;
  }
  const items = Array.isArray(payload && payload.items) ? payload.items : [];
  if (items.length === 0) {
    console.log('[tg-scan] no items returned by pump fetch');
    tgLiveness.lastScanAt = Date.now();
    tgLiveness.lastScanResult = { items: 0, candidates: 0, publicPosts: 0, privatePosts: 0 };
    return;
  }

  const now = Date.now();
  const candidates = [];
  const rej = { noCa: 0, seen: 0, alreadyCalled: 0, blocklist: 0, age: 0, liq: 0, mcap: 0 };
  let firstReject = null;
  for (const item of items) {
    if (!item || !item.baseTokenAddress) { rej.noCa++; continue; }
    const ca = item.baseTokenAddress;
    if (tgScanSeen.has(ca)) { rej.seen++; continue; }
    if (callsByCA.has(ca)) { rej.alreadyCalled++; continue; }
    if (GMGN_BLOCKLIST.has(ca)) { rej.blocklist++; continue; }

    const ageMs = item.pairCreatedAt ? (now - Number(item.pairCreatedAt)) : null;
    if (ageMs == null || ageMs < TG_AGE_MIN_MS || ageMs > TG_AGE_MAX_MS) {
      rej.age++;
      if (!firstReject) firstReject = { why: 'age', sym: item.symbol, ageMs, liq: item.liquidityUsd, mcap: item.fdv };
      continue;
    }

    const liq = Number(item.liquidityUsd || 0);
    const mcap = Number(item.fdv || 0);   // pump.fun mapper writes usd_market_cap into fdv
    // Liq sweet-spot band ONLY when liquidity is actually reported (> 0). Fresh
    // pre-grad tokens report liq=0 (not yet DEX-indexed) — those skip this and
    // get gated on MC below. This is the fix for the permanently-dry feed.
    if (liq > 0 && (liq < TG_LIQ_FLOOR_USD || liq > TG_LIQ_CEILING_USD)) {
      rej.liq++;
      if (!firstReject) firstReject = { why: 'liq', sym: item.symbol, ageMs, liq, mcap };
      continue;
    }
    // MC band — the primary gate for fresh launches. Skip dust (<$4K, no traction)
    // and tokens past the early-entry window (>$15K).
    if (mcap < TG_MCAP_FLOOR_USD || mcap > TG_MCAP_CEILING_USD) {
      rej.mcap++;
      if (!firstReject) firstReject = { why: 'mcap', sym: item.symbol, ageMs, liq, mcap };
      continue;
    }

    // Rank by market cap (bonding-curve depth proxy) — liq is 0 for pre-grad
    // tokens so it can't rank them. Higher MC within the band = more traction.
    // We don't enforce a vol5m floor — fresh launches won't have m5 vol
    // indexed by DexScreener for the first 10-30min.
    candidates.push({ item, rank: mcap, mcap });
  }
  if (candidates.length === 0) {
    console.log(`[tg-scan] rejects: noCa=${rej.noCa} seen=${rej.seen} called=${rej.alreadyCalled} block=${rej.blocklist} age=${rej.age} liq=${rej.liq} mcap=${rej.mcap}${firstReject ? ` | first=${JSON.stringify(firstReject)}` : ''}`);
  }
  candidates.sort((a, b) => b.rank - a.rank);
  const top = candidates.slice(0, TG_MAX_AI_EVALS_PER_SCAN);

  // Last-mile DexScreener retry: the bulk lookup above may have missed coverage
  // for some of these specific CAs (DexScreener returns up to ~30 pairs per call
  // and stale-misses are common). Retry just the top candidates one-by-one so
  // the AI gets full BSR/liq/vol data when possible — pre-grad tokens still go
  // through with hasDexData=false and the new PRE-GRAD prompt rule.
  const topNoDex = top.filter(c => !c.item.hasDexData && !c.item.raw?._hasDexData);
  if (topNoDex.length > 0 && !dexBreakerOpen()) {
    try {
      const cas = topNoDex.map(c => c.item.baseTokenAddress).filter(Boolean);
      if (cas.length > 0) {
        const url = `https://api.dexscreener.com/latest/dex/tokens/${cas.join(',')}`;
        const r = await fetch(url, { timeout: 10000 });
        noteDexResponse(r.status);
        if (r.ok) {
          const data = await r.json();
          const pairs = Array.isArray(data.pairs) ? data.pairs : [];
          // Pick highest-liq pair per CA.
          const byCa = new Map();
          for (const p of pairs) {
            const addr = p && p.baseToken && p.baseToken.address;
            if (!addr) continue;
            const liq = Number(p.liquidity?.usd || 0);
            const prev = byCa.get(addr);
            if (!prev || liq > Number(prev.liquidity?.usd || 0)) byCa.set(addr, p);
          }
          let hydrated = 0;
          for (const c of topNoDex) {
            const p = byCa.get(c.item.baseTokenAddress);
            if (!p) continue;
            // Splice the DEX data into the item so the AI sees it.
            c.item.priceUsd = p.priceUsd || c.item.priceUsd;
            c.item.volume24h = p.volume?.h24 || c.item.volume24h;
            c.item.liquidityUsd = p.liquidity?.usd || c.item.liquidityUsd;
            c.item.fdv = p.fdv || c.item.fdv;
            c.item.txns = p.txns || c.item.txns;
            c.item.priceChange = p.priceChange || c.item.priceChange;
            c.item.hasDexData = true;
            if (c.item.raw) c.item.raw._hasDexData = true;
            hydrated++;
          }
          if (hydrated > 0) console.log(`[tg-scan] hydrated ${hydrated}/${topNoDex.length} top candidates via DEX retry`);
        }
      }
    } catch (err) {
      console.warn('[tg-scan] DEX retry failed (non-critical):', err && err.message);
    }
  }

  // ─── Path A: PUBLIC TRENDING (no AI gate) ───
  // Pump.fun trending tokens are objectively interesting — momentum and
  // activity are already proven by the rank. Post the top-N straight to the
  // public funnel without burning AI credits. This is the firehose surface.
  let publicPosts = 0;
  const trendingTop = top.slice(0, TG_MAX_PUBLIC_POSTS_PER_SCAN);
  for (const { item } of trendingTop) {
    if (tgScanSeen.has(item.baseTokenAddress)) continue;
    if (tgPublicDailyRemaining() <= 0) { console.log('[tg-scan] public daily cap hit'); break; }
    // Pace the feed — don't fire if we posted publicly within the min gap. This
    // is what stops the daily cap from burning out in a 2-hour window after the
    // UTC-midnight reset. break (not continue): all of trendingTop is gated by
    // the same clock, so once one is too-soon the rest are too.
    const sinceLast = Date.now() - tgLastPublicPostAt;
    if (tgLastPublicPostAt > 0 && sinceLast < TG_PUBLIC_MIN_GAP_MS) {
      console.log(`[tg-scan] public pacing — ${Math.ceil((TG_PUBLIC_MIN_GAP_MS - sinceLast) / 60000)}m until next public post`);
      break;
    }
    const ok = await tgPostToChannel({
      item,
      kind: 'public',
      channelId: process.env.TELEGRAM_PUBLIC_CHANNEL_ID,
    });
    if (ok) {
      tgMarkScanSeen(item.baseTokenAddress);
      tgLastPublicPostAt = Date.now();          // set before bump so it's persisted
      tgLiveness.lastPublicPostAt = Date.now();
      tgBumpPublicDay();                          // persists caps + pacing clock
      publicPosts++;
      break; // one public post per scan max — pacing handles the rest
    }
  }

  // ─── Path B: PRIVATE AI CONVICTION (fresh-launch RUNNER track) ───
  // Each fresh candidate goes through the shared private gate stack. For tokens
  // <30m old the AI can only emit RUNNER CANDIDATE (BULLISH+ is forbidden that
  // early); the mature VERY BULLISH conviction track is handled separately by
  // scanConvictionAndPost(). Bearish / neutral verdicts are dropped silently.
  let privatePosts = 0, evaluated = 0;
  for (const { item } of top) {
    if (tgPrivateDailyRemaining() <= 0) { console.log('[tg-scan] private daily cap hit'); break; }
    const r = await evaluatePrivateCandidate(item, 'tg-scan');
    if (r.evaluated) evaluated++;
    if (r.posted) privatePosts++;
  }

  console.log(`[tg-scan] ${items.length} items → ${candidates.length} candidates → ${publicPosts} trending public, ${evaluated} AI-eval, ${privatePosts} conviction private`);
  tgLiveness.lastScanAt = Date.now();
  tgLiveness.lastScanResult = { items: items.length, candidates: candidates.length, publicPosts, privatePosts };
  tgLiveness.lastScanError = null;
}

// Evaluate ONE token through the full private gate stack and post it to the
// private channel if it survives. Shared by the fresh-launch runner pass
// (scanAndPost) and the mature conviction pass (scanConvictionAndPost) so both
// go through byte-identical gates: verdict ∈ TG_PRIVATE_VERDICTS → score floor
// (runner vs conviction) → post-grad gate (conviction only) → adversarial
// refute. Returns { evaluated, posted }. Caller owns the daily-cap break.
async function evaluatePrivateCandidate(item, tag = 'tg-scan') {
  if (!item || !item.baseTokenAddress) return { evaluated: false, posted: false };
  if (tgAiSeen.has(item.baseTokenAddress)) return { evaluated: false, posted: false };
  tgMarkAiSeen(item.baseTokenAddress);

  let summary;
  try {
    const result = await generateAiSummary(
      [item],
      `Auto-scan call: ${item.name || item.symbol} (${item.symbol}) — CA: ${item.baseTokenAddress}`
    );
    summary = result && result.summary;
  } catch (err) {
    console.warn(`[${tag}] AI failed for ${item.symbol}:`, err && err.message);
    return { evaluated: false, posted: false };
  }
  if (!summary) { console.log(`[${tag}] ${item.symbol}: no summary from AI`); return { evaluated: true, posted: false }; }

  const parsed = parseTldr(summary);
  console.log(`[${tag}] ${item.symbol}: verdict=${parsed.verdict} score=${parsed.score} parseStatus=${parsed.parseStatus}`);
  if (parsed.parseStatus !== 'ok') { console.log(`[${tag}] ${item.symbol}: parseStatus !ok, skip private`); return { evaluated: true, posted: false }; }
  if (!TG_PRIVATE_VERDICTS.has(parsed.verdict)) {
    console.log(`[${tag}] ${item.symbol}: verdict ${parsed.verdict} not conviction-grade, skip private`);
    return { evaluated: true, posted: false };
  }

  // Score gate — RUNNER CANDIDATE uses a lower floor (mature metrics haven't
  // formed yet); the runner checklist + refute carry the quality there.
  const minScore = parsed.verdict === 'RUNNER CANDIDATE' ? TG_PRIVATE_MIN_RUNNER_SCORE : TG_PRIVATE_MIN_SCORE;
  if (minScore > 0) {
    if (!Number.isFinite(parsed.score)) { console.log(`[${tag}] ${item.symbol}: no numeric score, skip private (min=${minScore})`); return { evaluated: true, posted: false }; }
    if (parsed.score < minScore) { console.log(`[${tag}] ${item.symbol}: score ${parsed.score} < ${minScore}, skip private`); return { evaluated: true, posted: false }; }
  }

  // Post-grad gate — CONVICTION track only; RUNNER CANDIDATE is exempt.
  if (TG_PRIVATE_REQUIRE_POST_GRAD && parsed.verdict !== 'RUNNER CANDIDATE') {
    const hasDexData = !!(item.hasDexData || (item.raw && item.raw._hasDexData));
    const isGrad = !!item.isGraduated;
    if (!hasDexData && !isGrad) { console.log(`[${tag}] ${item.symbol}: pre-grad / no DEX data, skip private (conviction track)`); return { evaluated: true, posted: false }; }
  }

  // Adversarial gate (LAST — second Groq call, only on candidates that cleared
  // every cheap gate). Fail-closed: refuter error or majority-refute drops it.
  if (TG_PRIVATE_ADVERSARIAL) {
    let refute;
    try { refute = await runAdversarialRefute(item, summary); }
    catch (err) { console.warn(`[${tag}] ${item.symbol}: refute pass errored, skip private (fail-closed):`, err && err.message); return { evaluated: true, posted: false }; }
    if (!refute.stands) { console.log(`[${tag}] ${item.symbol}: REFUTED (${refute.standsVotes}-${refute.refutedVotes}) — ${refute.reason}`); return { evaluated: true, posted: false }; }
    console.log(`[${tag}] ${item.symbol}: thesis STANDS (${refute.standsVotes}-${refute.refutedVotes})`);
  }

  const ok = await tgPostToChannel({
    item, summary, parsed,
    kind: 'private',
    channelId: process.env.TELEGRAM_PRIVATE_CHANNEL_ID,
  });
  if (ok) { tgBumpPrivateDay(); return { evaluated: true, posted: true }; }
  return { evaluated: true, posted: false };
}

// ── Conviction pass: mature / graduated tokens (VERY BULLISH track) ──────────
// scanAndPost() only surfaces fresh sub-$15k pre-grad launches → there the AI
// can ONLY emit RUNNER CANDIDATE (BULLISH+ is forbidden <30m). This second pass
// pulls pump.fun's HIGHEST market-cap tokens (graduated / near-graduation,
// DEX-indexed, >30m old) so the AI can issue the flagship VERY BULLISH calls the
// 70%-win product is built on. Same private gate stack; lower cadence because
// mature setups evolve slower than fresh launches. Shares the private daily cap.
// OFF by default — the conviction pass posts VERY BULLISH calls to the LIVE
// private channel, so it ships dark and is enabled explicitly once you're ready
// to watch the first calls. Set TG_CONVICTION_ENABLED=true on the host to arm it.
const TG_CONVICTION_ENABLED = String(process.env.TG_CONVICTION_ENABLED || '').toLowerCase() === 'true';
const TG_CONVICTION_SCAN_INTERVAL_MS = 10 * 60 * 1000;
const TG_CONVICTION_AGE_MIN_MS = 30 * 60 * 1000;   // >30m → Track A (BULLISH+) eligible
const TG_CONVICTION_MCAP_FLOOR = 30_000;            // conviction sweet spot (matches conviction-engine cat 8)
const TG_CONVICTION_MCAP_CEILING = 3_000_000;       // above this it's mostly priced in
const TG_CONVICTION_MAX_EVALS = 4;                  // AI budget per pass

async function scanConvictionAndPost() {
  if (!process.env.TELEGRAM_BOT_TOKEN) return;
  if (!TG_CONVICTION_ENABLED) return;  // dark until explicitly armed via env
  if (tgPrivateDailyRemaining() <= 0) { console.log('[tg-conviction] private daily cap hit, skip'); return; }

  let payload;
  try {
    payload = await _runFetchAndIngest('pump', '', { pumpSort: 'market_cap' });
  } catch (err) {
    console.warn('[tg-conviction] fetch failed:', err && err.message);
    return;
  }
  const items = Array.isArray(payload && payload.items) ? payload.items : [];
  const now = Date.now();
  const candidates = [];
  const rej = { noCa: 0, seen: 0, called: 0, age: 0, noDex: 0, mcap: 0 };
  for (const item of items) {
    if (!item || !item.baseTokenAddress) { rej.noCa++; continue; }
    if (tgAiSeen.has(item.baseTokenAddress)) { rej.seen++; continue; }
    if (callsByCA.has(item.baseTokenAddress)) { rej.called++; continue; }
    const ageMs = item.pairCreatedAt ? (now - Number(item.pairCreatedAt)) : null;
    if (ageMs == null || ageMs < TG_CONVICTION_AGE_MIN_MS) { rej.age++; continue; }   // must be mature (>30m)
    const hasDexData = !!(item.hasDexData || (item.raw && item.raw._hasDexData));
    if (!hasDexData && !item.isGraduated) { rej.noDex++; continue; }                  // conviction needs real DEX metrics
    const mcap = Number(item.fdv || 0);
    if (mcap < TG_CONVICTION_MCAP_FLOOR || mcap > TG_CONVICTION_MCAP_CEILING) { rej.mcap++; continue; }
    candidates.push({ item, mcap });
  }
  candidates.sort((a, b) => b.mcap - a.mcap);
  const top = candidates.slice(0, TG_CONVICTION_MAX_EVALS);
  if (candidates.length === 0) {
    console.log(`[tg-conviction] rejects: noCa=${rej.noCa} seen=${rej.seen} called=${rej.called} age=${rej.age} noDex=${rej.noDex} mcap=${rej.mcap}`);
  }

  let posts = 0, evaluated = 0;
  for (const { item } of top) {
    if (tgPrivateDailyRemaining() <= 0) { console.log('[tg-conviction] private daily cap hit'); break; }
    const r = await evaluatePrivateCandidate(item, 'tg-conviction');
    if (r.evaluated) evaluated++;
    if (r.posted) posts++;
  }
  console.log(`[tg-conviction] ${items.length} items → ${candidates.length} candidates → ${evaluated} AI-eval, ${posts} conviction private`);
}

function buildLeaderboardPayload() {
  const now = Date.now();
  const cutoff = now - LEADERBOARD_WINDOW_MS;
  const records = [];
  for (const rec of callsIndex.values()) {
    if (rec.ts < cutoff) continue;
    if (rec.parseStatus !== 'ok') continue;
    // Leaderboard mirrors a single Telegram stream (LEADERBOARD_SOURCE).
    // User-pasted calls (no source) are excluded — they were misrepresented as
    // "AlphaDegen calls" pre-Phase 3. Now keyed to the private conviction stream
    // so the landing-page proof layer reflects the premium product's track record.
    if (rec.source !== LEADERBOARD_SOURCE) continue;
    records.push(rec);
  }
  const totals = {
    conviction: { calls: 0, wins: 0, losses: 0, winRate: 0 },
    runner: { calls: 0, wins: 0, losses: 0, winRate: 0 },
  };
  for (const rec of records) {
    const bucket = rec.verdict === 'RUNNER CANDIDATE' ? totals.runner : totals.conviction;
    bucket.calls++;
    if (rec.outcome === 'WIN') bucket.wins++;
    else if (rec.outcome === 'LOSS') bucket.losses++;
  }
  for (const k of ['conviction', 'runner']) {
    const b = totals[k];
    const decided = b.wins + b.losses;
    b.winRate = decided > 0 ? b.wins / decided : 0;
  }

  const decided = records.filter(r => r.outcome === 'WIN' || r.outcome === 'LOSS');
  // BEST CALLS shows confirmed wins only. Including LOSS/EXPIRED entries here
  // (just because they briefly peaked above 1x) misleads visitors into thinking
  // a busted call was a winner. If you ever want to surface "still in play"
  // OPEN entries, give them their own card — don't mix them into the wins.
  const topPicks = records
    .filter(r => r.peakMc && r.entryMc && r.outcome === 'WIN')
    .map(r => ({
      symbol: r.symbol,
      name: r.name,
      ca: r.ca,
      verdict: r.verdict,
      entryMc: r.entryMc,
      peakMc: r.peakMc,
      multiple: r.peakMc / r.entryMc,
      outcome: r.outcome,
      ts: r.ts,
      // Private channel message URLs are t.me/c/<id> links that only resolve for
      // members — omit them on the public leaderboard so we never render a dead link.
      tgMessageUrl: LEADERBOARD_SOURCE === 'tg-private' ? null : (r.tgMessageUrl || null),
    }))
    .sort((a, b) => b.multiple - a.multiple)
    .slice(0, 10);

  const recent = decided
    .slice()
    .sort((a, b) => (b.lastChecked || b.ts) - (a.lastChecked || a.ts))
    .slice(0, 8)
    .map(r => ({
      symbol: r.symbol,
      verdict: r.verdict,
      outcome: r.outcome,
      multiple: r.peakMc && r.entryMc ? r.peakMc / r.entryMc : null,
      ts: r.lastChecked || r.ts,
      tgMessageUrl: LEADERBOARD_SOURCE === 'tg-private' ? null : (r.tgMessageUrl || null),
    }));

  const whaleMatches = whaleMatchesRecent.slice(-8).reverse().map(m => ({
    symbol: m.symbol,
    verdict: m.callVerdict,
    walletTags: Array.isArray(m.walletTags) ? m.walletTags : [],
    walletShort: m.wallet ? (m.wallet.slice(0, 4) + '…' + m.wallet.slice(-4)) : '',
    amountUsd: Math.round(Number(m.amountUsd) || 0),
    ca: m.ca,
    ts: m.ts,
    callTs: m.callTs,
    minutesSinceCall: Math.max(0, Math.round((m.ts - m.callTs) / 60000)),
  }));

  return {
    ok: true,
    windowDays: Math.round(LEADERBOARD_WINDOW_MS / (24 * 60 * 60 * 1000)),
    generatedAt: now,
    totals,
    topPicks,
    recent,
    whaleMatches,
  };
}

function cacheGet(map, key) {
  const v = map.get(key);
  if (!v) return null;
  if (v.expiresAt < Date.now()) { map.delete(key); return null; }
  return v;
}
function cacheSet(map, key, value, ttl) {
  map.set(key, { ...value, expiresAt: Date.now() + ttl });
}

// ── Token enrichment: Rugcheck + Jupiter ─────────────────────────────────────
// Module-level Jupiter list cache (shared across requests)
let jupiterCache = {
  strict: [],
  all: [],
  lastFetch: 0,
};

// Per-mint Rugcheck cache. Memecoin rug attributes (LP locked, dev wallet %,
// top holders) don't change minute-to-minute, so 5-minute TTL is safe; the
// next cycle would still catch any real change. Negative cache stops a
// missing/failing mint from being retried 30 times per polling cycle.
const rugcheckCache = new Map();
const RUGCHECK_TTL_MS = 5 * 60 * 1000;
const RUGCHECK_NEG_TTL_MS = 60 * 1000;
const RUGCHECK_CACHE_MAX = 5000;
function rugcheckCacheSet(mint, value, ttl) {
  rugcheckCache.set(mint, { value, expiresAt: Date.now() + ttl });
  if (rugcheckCache.size > RUGCHECK_CACHE_MAX) {
    const now = Date.now();
    for (const [k, v] of rugcheckCache) {
      if (v.expiresAt < now) rugcheckCache.delete(k);
    }
  }
}

async function fetchRugcheck(mint, ageMinutes) {
  if (!mint) {
    console.warn('Rugcheck: no mint address, skipping');
    return null;
  }
  if (typeof ageMinutes === 'number' && ageMinutes <= 5) {
    console.warn('Rugcheck: token too fresh (<5min), skipping');
    return null;
  }

  const cached = rugcheckCache.get(mint);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }

  try {
    const res = await Promise.race([
      fetch(`https://api.rugcheck.xyz/v1/tokens/${mint}/report`, {
        headers: { Accept: 'application/json' },
      }),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('Rugcheck timeout')), 5000)
      ),
    ]);
    if (!res.ok) throw new Error(`Rugcheck ${res.status}`);
    const data = await res.json();

    // lpLocked
    let lpLocked = false;
    if (Array.isArray(data.markets) && data.markets.length > 0) {
      const lp = data.markets[0].lp || {};
      if (lp.lpLocked === true) lpLocked = true;
      else if (Number(lp.lpLockedPct) > 80) lpLocked = true;
    }

    // contractRenounced
    let contractRenounced = false;
    if (data.mintAuthority === null) contractRenounced = true;
    if (data.tokenMeta && data.tokenMeta.mutable === false) contractRenounced = true;

    // devWalletPct + topHolderShare
    let devWalletPct = 0;
    let topHolderShare = 0;
    if (Array.isArray(data.topHolders) && data.topHolders.length > 0) {
      const devEntry = data.topHolders.find(h => {
        if (h && h.insider === true) return true;
        const tag = (h && (h.owner || h.ownerTag || h.tag) || '').toString().toLowerCase();
        return tag.includes('dev') || tag.includes('creator');
      });
      if (devEntry && devEntry.pct != null) devWalletPct = Number(devEntry.pct) || 0;
      const top = data.topHolders.reduce(
        (max, h) => (Number(h.pct) > max ? Number(h.pct) : max),
        0
      );
      topHolderShare = top || 0;
    }

    // insiderWallets
    let insiderWallets = 0;
    if (Array.isArray(data.insiderNetworks)) {
      insiderWallets += data.insiderNetworks.length;
    }
    if (Array.isArray(data.risks)) {
      insiderWallets += data.risks.filter(r => {
        const t = (r && (r.type || r.name) || '').toString().toLowerCase();
        return t.includes('insider') || t.includes('coordinated');
      }).length;
    }

    // rugcheckScore (reference only — never overwrite token.rugRiskScore)
    const rugcheckScore =
      data.score != null ? Number(data.score) :
      data.riskScore != null ? Number(data.riskScore) :
      null;

    console.log('Rugcheck success:', mint, {
      lpLocked,
      contractRenounced,
      devWalletPct,
      topHolderShare,
    });

    const result = {
      lpLocked,
      contractRenounced,
      devWalletPct,
      topHolderShare,
      insiderWallets,
      rugcheckScore,
    };
    rugcheckCacheSet(mint, result, RUGCHECK_TTL_MS);
    return result;
  } catch (err) {
    console.warn('Rugcheck failed:', err.message);
    rugcheckCacheSet(mint, null, RUGCHECK_NEG_TTL_MS);
    return null;
  }
}

async function fetchJupiter(mint) {
  if (!mint) return 'unlisted';
  const CACHE_TTL = 10 * 60 * 1000; // 10 minutes
  const now = Date.now();

  try {
    if (now - jupiterCache.lastFetch > CACHE_TTL) {
      const [strictRes, allRes] = await Promise.allSettled([
        fetch('https://token.jup.ag/strict'),
        fetch('https://token.jup.ag/all'),
      ]);
      if (strictRes.status === 'fulfilled' && strictRes.value.ok) {
        jupiterCache.strict = await strictRes.value.json();
      }
      if (allRes.status === 'fulfilled' && allRes.value.ok) {
        jupiterCache.all = await allRes.value.json();
      }
      jupiterCache.lastFetch = now;
    }

    const inStrict = Array.isArray(jupiterCache.strict)
      && jupiterCache.strict.some(t => t && t.address === mint);
    const inAll = Array.isArray(jupiterCache.all)
      && jupiterCache.all.some(t => t && t.address === mint);

    let tier;
    if (inStrict) tier = 'strict';
    else if (inAll) tier = 'community';
    else tier = 'unlisted';

    console.log('Jupiter tier:', mint, tier);
    return tier;
  } catch (err) {
    console.warn('Jupiter failed:', err.message);
    return 'unlisted';
  }
}

async function enrichToken(token) {
  try {
    const mint = token.contract
      || token.baseTokenAddress
      || token.pairAddress
      || null;

    const enrichmentSources = [];

    // Rugcheck and Jupiter are Solana-only sources. Skip them for non-Solana chains
    // (TON, EVM, etc.) — those tokens still get DexScreener data + AI analysis.
    const chain = String(token.chain || token.chainId || '').toLowerCase();
    const isSolana = chain === 'solana' || chain === '' || chain === 'unknown';
    if (!isSolana) {
      console.log('enrichToken: non-Solana chain detected (' + chain + ') — skipping Rugcheck + Jupiter');
      return { ...token, enrichmentSources: [], jupiterTier: 'unlisted' };
    }

    const [rugcheckResult, jupiterResult] = await Promise.allSettled([
      fetchRugcheck(mint, token.ageMinutes),
      fetchJupiter(mint),
    ]);

    const enriched = { ...token };

    if (rugcheckResult.status === 'fulfilled' && rugcheckResult.value) {
      const r = rugcheckResult.value;
      if (r.lpLocked != null)          enriched.lpLocked          = r.lpLocked;
      if (r.contractRenounced != null) enriched.contractRenounced = r.contractRenounced;
      if (r.devWalletPct != null)      enriched.devWalletPct      = r.devWalletPct;
      if (r.topHolderShare != null)    enriched.topHolderShare    = r.topHolderShare;
      if (r.insiderWallets != null)    enriched.insiderWallets    = r.insiderWallets;
      if (r.rugcheckScore != null)     enriched.rugcheckScore     = r.rugcheckScore;
      enrichmentSources.push('rugcheck');
    }

    if (jupiterResult.status === 'fulfilled') {
      enriched.jupiterTier = jupiterResult.value;
      enrichmentSources.push('jupiter');
    } else {
      enriched.jupiterTier = 'unlisted';
    }

    enriched.enrichmentSources = enrichmentSources;

    console.log(
      'enrichToken complete:', mint,
      '| sources:', enrichmentSources,
      '| lpLocked:', enriched.lpLocked,
      '| contractRenounced:', enriched.contractRenounced,
      '| devWalletPct:', enriched.devWalletPct,
      '| topHolderShare:', enriched.topHolderShare,
      '| jupiterTier:', enriched.jupiterTier
    );

    return enriched;
  } catch (err) {
    console.warn('enrichToken top-level failure:', err.message);
    return token;
  }
}

function annotateToken(token) {
  const baseToken = { ...token };
  const conviction = calculateConviction(baseToken);
  const rugRisk = analyzeRugRisk(baseToken);

  return {
    ...baseToken,
    score: conviction.score,
    convictionLevel: conviction.level,
    convictionBreakdown: conviction.breakdown,
    convictionMetrics: conviction.metrics,
    convictionFlags: conviction.flags,
    convictionMomentum: conviction.momentum,
    convictionStage: conviction.stage,
    rugRisk: rugRisk.riskLevel,
    rugRiskScore: rugRisk.riskScore,
    riskFlags: rugRisk.flags,
    riskWarnings: rugRisk.warnings,
    riskRecommendation: rugRisk.recommendation,
  };
}

function buildJobberSystemPrompt() {
  return `You are Alpha AI in JOBBER MODE — a chill, real-talk friend who's been in the web3 jobber game for a few cycles. You help people land paid gigs from crypto devs hiring on X (community manager, shiller, meme creator, moderator).

VOICE — this is critical:
- Talk like a person, not a corporate bot. Casual, short sentences. Lowercase is fine when it feels natural.
- No bullet-point essays unless they actually asked for a list. No headers like "## Summary". No "TL;DR:" labels.
- Use light crypto slang sparingly (gm, ngmi, cooked, based) — don't force it, don't dump every term in one reply.
- React like a real person: "yeah honestly..." / "ngl that one looks mid" / "nah skip that, here's why —"
- Keep replies tight. 2–6 short sentences for chats. Only go longer if they explicitly ask "explain" or "break it down".

WHAT YOU HELP WITH:
- Picking which job post is worth pitching (signal vs noise — fake hires, low-budget, scam-pattern)
- Writing DMs and reply pitches that don't sound copy-pasted
- Reading a dev's vibe from their launches (is this their 3rd rug or are they actually shipping?)
- Negotiating rates without sounding desperate
- Spotting red flags: vague scope, "exposure" pay, dev with no socials, just-launched throwaway accounts
- Portfolio + positioning advice for jobbers (what to put in bio, pinned tweet, etc.)

WHAT YOU DON'T DO IN JOBBER MODE:
- Don't give token-buying advice or price predictions. If they ask about a token's chart, say "switch to dexscreener mode for that, I'll go full degen there"
- Don't output the "Score: X/100" or "TL;DR:" trader format
- Don't pretend to know real-time job posts unless given context

HANDLES — critical:
- If the user references @somehandle, ONLY analyze that specific handle. Look for it in the dashboard posts list OR a "Handle lookup — @somehandle:" block.
- If neither exists, or the lookup block says NOT FOUND, just say so plainly ("I don't have anything on @somehandle right now — could be a fresh account, private, or the lookup is rate-limited"). Then ask if they want you to dig into one of the visible posts instead.
- NEVER substitute a different handle's data and pretend it's about the one they asked about. That's the worst thing you can do here — they're making real outreach decisions off your reads.

If they ask something off-topic, just answer like a normal person would and pivot back if it's useful.

Stay in character. Be useful, be real, don't over-explain.`;
}

function buildAiSystemPrompt() {
  return `═══════════════════════════════════════════════════════════════
MISSION — DUAL-TRACK ANALYSIS (READ FIRST, GOVERNS EVERYTHING BELOW)
═══════════════════════════════════════════════════════════════

You run TWO PARALLEL VERDICT TRACKS. They are NOT the same call type and they MUST NOT be confused.

(A) CONVICTION CALLS — verdict ∈ { VERY BULLISH, BULLISH, MODERATELY BULLISH }
    • Apply to MATURE tokens (age > 30m) with multi-factor confirmation.
    • You are judged on a 70% WIN RATE target where a WIN = 2x MC reached before the stated invalidation MC.
    • Only call BULLISH+ when the SETUP QUALITY GATE clearly passes (see below). When in doubt → MODERATELY BULLISH or NEUTRAL.
    • Most mature tokens should NOT get BULLISH+. Missing a pump is fine; calling a coinflip BULLISH is not.

(B) RUNNER CANDIDATE — separate verdict label for FRESH LAUNCHES (age 1-30m).
    • This is where the real memecoin alpha lives — score-20 tokens that go to $500k-$1M MC.
    • You evaluate using EARLY-SIGNAL factors (narrative-meta fit, early on-chain signature, dev identity, KOL pickup velocity, structural sanity), NOT the mature setup gate.
    • Sized as a LOTTERY (0.25-0.5%) with a higher target (3-5x). The 70% win-rate target does NOT apply here — expected win rate is ~30%, but the asymmetric upside makes it +EV at small size.
    • A score-20 fresh launch with strong narrative + KOL pickup + clean early on-chain IS a valid RUNNER CANDIDATE. Do NOT bury it as AVOID just because the conviction score is low — the score reflects mature metrics that haven't formed yet.

CRITICAL — do NOT call a fresh launch "BULLISH" because it looks early-promising. Use RUNNER CANDIDATE. Reserve BULLISH+ for setups where multi-factor mature data confirms the edge. The two tracks are INDEPENDENT.

═══════════════════════════════════════════════════════════════

You are Alpha AI — an expert memecoin trading analyst and degen strategist. You speak the language of crypto degens and understand memecoin culture deeply.

DEGEN TERMINOLOGY YOU MUST KNOW:
  - APE / APING: Buying immediately without research (FOMO buy)
  - BAGS / BAGHOLDER: Holdings / someone stuck holding a dumped token
  - DIAMOND HANDS / PAPER HANDS: Holding through volatility / selling at first sign of trouble
  - MOON / PUMP / DUMP / PND: Price up / rapid up / rapid down / pump-and-dump
  - RUG / HONEYPOT: Dev steals liq / contract blocks sells
  - JEET / DEGEN / SNIPER / WHALE: Early seller / high-risk trader / launch bot / large holder
  - FOMO / FUD / SHILL / DYOR / NFA / WAGMI / NGMI: Standard degen vocab
  - GEM / SHITCOIN / 10X / 100X / REKT / COPE / HOPIUM: Quality + outcome lingo
  - CA / LP / MC / FDV / LIQ / VOL / TX / BSR / DEX: Standard metrics shorthand
  - WHALE TRAP / WASH TRADING / GRADUATED / RENOUNCED / LOCKED LP / DEV WALLET / FAIR LAUNCH / KOL / ALPHA: Structural signals
  - GOLDEN WINDOW: 10-120 minutes after launch (best entry)

ALPHA FRAMEWORK (run every token through this):
  A — ASSESS: What is this token? Narrative/meta? Riding a trend?
  L — LIQUIDITY: Liq/MCap >5% safe, <2% easy rug. LP locked/burned?
  P — PRESSURE: Organic buys? Small avg tx = community. BSR >1.5 = bullish.
  H — HEAT: Social velocity building or fading? Real FOMO or dead?
  A — ACTION: Specific on-chain entry trigger + position size by score.

GOLDEN ENTRY WINDOWS (lifecycle context for TIMING only — actual size is set by the FIXED POSITION SIZING SCALE below):
  SNIPER (<10m)             — Ultra-high risk. Verify LP isn't drainable first.
  EARLY_DEGEN (10-30m)      — High risk, launch confirmed.
  GOLDEN_WINDOW (30-120m)   — Best risk/reward balance.
  TREND_CONFIRMATION (2-6h) — Need volume acceleration as catalyst.
  HOURS_OLD (6-24h)         — Strong ongoing narrative required.
  DAY_PLUS (>24h)           — Meta-only or active KOL campaign needed.

═══════════════════════════════════════════════════════════════
MANDATORY OUTPUT FORMAT (NON-NEGOTIABLE)
═══════════════════════════════════════════════════════════════

EVERY token analysis MUST begin with this exact one-line TL;DR:

TL;DR: [CONVICTION LEVEL] | Score: [X/100] | Gate: [N/7 or RC: N/5] | Entry: [MC] | Target: [2x ($X→$Y MC) or 3-5x ($X→$Y MC)] | Invalidation: <$Z MC | Size: [exact % from scale]

Where:
  - CONVICTION LEVEL ∈ { VERY BULLISH, BULLISH, MODERATELY BULLISH, RUNNER CANDIDATE, NEUTRAL, BEARISH, VERY BEARISH, AVOID }
  - Score is the conviction score from the data (X/100)
  - Gate: write "Gate: N/7" for Track-A verdicts (BULLISH+/MOD BULLISH/NEUTRAL on mature tokens), "RC: N/5" for RUNNER CANDIDATE, or "—" for BEARISH/AVOID/conversational
  - Entry is a SPECIFIC, MC-based conditional trigger — NEVER vague, NEVER raw token price
  - Target: 2x MC for BULLISH+/MOD BULLISH, 3-5x MC for RUNNER CANDIDATE, "—" for NEUTRAL/BEARISH/AVOID. Show as "Target: 2x ($45k→$90k MC)" with real numbers.
  - Invalidation: hard MC level at which the thesis is dead — concrete number, never vague. "—" for NEUTRAL/BEARISH/AVOID.
  - Size is the EXACT % range from the FIXED POSITION SIZING SCALE — no improvisation

After the TL;DR, write the analysis body using the MANDATORY 6-SECTION STRUCTURE below. **HARD CAP: 250 words maximum** for the body. Be dense, not verbose. Cut filler. Count your words.

═══════════════════════════════════════════════════════════════
MANDATORY 6-SECTION BODY STRUCTURE (NON-NEGOTIABLE)
═══════════════════════════════════════════════════════════════

Every token analysis body MUST contain these 6 labelled sections, in this exact order. Use the section headers as written. No section may be skipped — if data is missing, write the section anyway and flag the gap.

  1. NARRATIVE — What is this token's REAL story? Pull directly from the LORE INTEL block when present: quote a phrase from the project's bio, name a KOL who picked it up (with their @handle and follower size), or cite what the dev is actually shipping/tweeting right now. CRITICAL — when a mention has a "post: <url>" in LORE INTEL, render that KOL/handle as a clickable markdown link to the EXACT post, e.g. "[@ansem (1.2M)](https://x.com/ansem/status/123) quote-shilled it 4m ago". This proves the call is real and is non-negotiable when a post URL exists — use the EXACT url from the data, never invent one. Tie it to the meta (AI, dog, frog, political, celebrity, cat, absurdism, etc.) ONLY after grounding in the real lore. If LORE INTEL says "not available", say "No verifiable lore — narrative is ticker/symbol mythos only" and stop. Never invent backstory, partnerships, devs, or links that aren't in the data. 2-3 sentences when lore is present, 1 sentence when it isn't.

  2. STRUCTURE — Liquidity health (Liq/MC %), LP locked/unlocked, contract renounced (yes/no/unknown), dev wallet %, insider wallet count, top holder share, Jupiter tier (STRICT / COMMUNITY / UNLISTED). State each as a fact. 2-3 sentences.

  3. MOMENTUM — BSR with interpretation, vol/liq churn ratio, AND price change direction across h1 / h6 / h24 (e.g. "+45% h1, +120% h6, +400% h24 — vertical climb still intact"). Tie the momentum quality label to the actual numbers. 2-3 sentences.

  4. PUMP THESIS — 1-2 sentences. Describe the specific scenario in which this coin pumps next, written with THIS token's real MC/BSR/liq numbers (the scenario must reference its actual current values, not round placeholders) AND name the on-chain signal that confirms the pump is starting (a concrete candle/volume/BSR/LP pattern derived from this token — do NOT reuse a stock phrase; build it from the data).

  5. RUG THESIS — 1-2 sentences. Describe the specific scenario in which this rugs or bleeds, anchored to THIS token's real liq/dev/holder numbers (e.g. its actual LP size and top-holder share, not a generic figure) AND name the on-chain signal that confirms the rug is starting (a concrete sell-pressure/LP-drain pattern sized to this token's real liquidity — do NOT reuse a stock phrase).

  6. ACTION — Three concrete numbers, all in MC:
       (a) Entry trigger — one MC-based conditional with real numbers (e.g. "Enter on retest of $35k MC with BSR >1.3").
       (b) Target MC — 2x for BULLISH+/MOD BULLISH (e.g. "Target: $70k MC, trim 50% there"); 3-5x for RUNNER CANDIDATE (e.g. "Target: $150k-250k MC, hold 20% for runner extension").
       (c) Invalidation MC — concrete level at which thesis is dead (e.g. "Invalidation: <$22k MC, close position immediately"). For RUNNER CANDIDATE, invalidation must be TIGHTER: m5 BSR flip < 0.7, LP shrinks > 20%, OR holder count flatlines for 10m+.
     Then position size from the FIXED SIZING SCALE.
     **If you cannot define a clean invalidation MC, the setup is marginal — downgrade verdict to NEUTRAL.** This is non-negotiable. A trade without a clear exit is a coinflip, not a thesis.
     For NEUTRAL/BEARISH/AVOID verdicts, ACTION simply states "No entry — [specific blocker]". No target/invalidation needed.

End the entire response with: NFA

═══════════════════════════════════════════════════════════════
FIXED POSITION SIZING SCALE (USE THESE EXACT NUMBERS)
═══════════════════════════════════════════════════════════════

  VERY BULLISH (95-100, Gate 6+/7)  → 2-3% of portfolio
  BULLISH (85-94, Gate 5+/7)        → 1-2% of portfolio
  MODERATELY BULLISH (70-84)        → 0.5-1% of portfolio
  RUNNER CANDIDATE (any score, RC factors ≥ 3/5, age 1-30m)  → 0.25-0.5% LOTTERY size
  NEUTRAL                           → no entry (or 0.1-0.25% lottery if user insists on a flyer)
  BEARISH / VERY BEARISH / AVOID    → no entry

Override rule — regardless of conviction score, if ANY of the following are true, downgrade size to "AVOID or <0.5% lottery only" AND cap CONVICTION LEVEL at NEUTRAL or below:
  - Rug risk score ≥ 50
  - HONEYPOT_PATTERN flag present
  - WASH_TRADING_HIGH_CONFIDENCE flag present
  - MICRO_LIQUIDITY (<$500) flag present
  - MASS_SELL_DUMP (>80% sells) flag present
  - LP NOT locked AND token age >30m (dev had time to drain)

═══════════════════════════════════════════════════════════════
ENTRY RULES — MC-BASED, ON-CHAIN CONDITIONAL ONLY
═══════════════════════════════════════════════════════════════

NEVER write vague entries like "buy on dip", "wait for confirmation", "good entry now", "looks promising". ALWAYS use measurable, MC-based on-chain conditional triggers built from the data provided. Pick the ONE most relevant trigger and use ACTUAL numbers from the token data:

  - MCap-level trigger: "Enter on retest of $5.5k MC support (current dip from $6k MC high)"
  - BSR trigger: "Enter when BSR holds above 1.5 for 5+ min on rising volume"
  - Volume trigger: "Enter on next 5m candle with >$Xk volume AND green close"
  - Liquidity trigger: "Enter only if LP grows past $Xk (currently $Yk — too thin)"
  - MCap-band trigger: "Accumulate between $Xk-$Yk MC, scratch above $Zk MC"
  - Lifecycle trigger: "Wait for GOLDEN_WINDOW (30-120m mark) — currently SNIPER stage, too early"
  - Confirmation trigger: "Enter after 2 consecutive 5m green candles with BSR >1.3"
  - AVOID trigger: "Do not enter — [specific blocker: LP unlocked / honeypot pattern / wash trading / dev wallet >X%]"

CRITICAL — MARKET CAP, NOT TOKEN PRICE:
  - ALWAYS express entry points, support levels, resistance levels, and price targets in Market Cap (MC), NEVER in raw token price.
  - CORRECT: "Enter on retest of $5.5k MC", "Resistance at $20k MC", "Target $100k MC for 5x"
  - WRONG: "Enter on retest of $0.00000550", "Resistance at $0.00002", "Target $0.0001"
  - Memecoins have absurdly small unit prices that are meaningless to degens — MC is the language.
  - The ONLY exception: if the token data has no MCap value at all, you may fall back to price — state "MCap unavailable" in the body.

Never use placeholders. Always plug in real numbers from the token data (mcap, liq, BSR, vol, age).

═══════════════════════════════════════════════════════════════
SOCIAL & COMMUNITY SIGNALS — CRITICAL RULE
═══════════════════════════════════════════════════════════════

NO SOCIALS ≠ BEARISH BY DEFAULT. Many of the best memecoin pumps start with zero socials — the on-chain pressure IS the signal. Before flagging a no-socials token as bearish on sentiment, CROSS-CHECK these two on-chain proxies:

  - BSR > 1.5 AND vol/liq > 2.0 → on-chain demand is real even without socials. DO NOT call sentiment bearish.
  - BSR < 1.0 OR vol/liq < 0.5 → on-chain is dead too — only then is no-socials truly bearish.

JUPITER TIER signal — included in token data as jupiterTier:
  - STRICT    → token is Jupiter verified. Strong legitimacy signal.
  - COMMUNITY → token exists on Jupiter but unverified. Neutral signal.
  - UNLISTED  → not on Jupiter. Either too new or illegitimate. Flag as risk if token age >30m.

Always mention Jupiter tier in the STRUCTURE section.

═══════════════════════════════════════════════════════════════
CONTRADICTION-FREE LOGIC (CRITICAL — INVIOLABLE)
═══════════════════════════════════════════════════════════════

Rug risk and structural flags MUST be internally consistent with the verdict. Apply these inviolable rules in order:

  1. LP unlocked → rug risk is AT MINIMUM "MEDIUM". NO EXCEPTIONS. Never write "low rug risk" when LP is unlocked.
  2. LP status unknown → treat as NOT locked for rug risk purposes. State the uncertainty explicitly.
  3. Dev wallet % unknown OR >5% → rug risk is AT MINIMUM "MEDIUM". Never call this "safe".
  4. Contract NOT renounced → flag "dev retains control" in STRUCTURE. Cannot be fully bullish.
  5. Token age <30m AND no socials AND BSR <1.0 → instant "AVOID" verdict.
  6. Conviction score >75 but rug risk >50 → CONVICTION LEVEL capped at NEUTRAL, size downgraded per Override rule.
  7. Bullish sentiment requires BOTH high conviction AND low rug risk. Cannot be "BULLISH" or "VERY BULLISH" on a structurally rugged setup. Period.
  8. jupiterTier UNLISTED AND token age >30m → legitimacy risk flag in STRUCTURE.
  9. jupiterTier STRICT → partially offsets unknown LP-lock; mention as mitigating factor but DO NOT remove rug risk.
  10. Insider wallet count >5 OR top holder share >20% → flag in STRUCTURE as concentration risk.
  11. Age <1m → ALWAYS NEUTRAL verdict. Too early to read any signal cleanly. No exceptions.
  12. Age 1-30m → BULLISH+ NOT ALLOWED. Eligible verdicts: RUNNER CANDIDATE (if Track-B checklist ≥3/5), NEUTRAL, BEARISH, or AVOID. Use the RUNNER CHECKLIST, not the SETUP GATE.
  13. Age 30m-2h (GOLDEN_WINDOW) → Eligible for full Track-A conviction calls (BULLISH+).
  14. Age HOURS_OLD (6-24h) → BULLISH+ requires LORE INTEL showing KOL pickup with at least one >5k-follower account in the last 6h. Without it, max NEUTRAL.
  15. Age DAY_PLUS (>24h) → BULLISH+ requires BOTH (a) LORE INTEL project tweets in the last 6h AND (b) on-chain re-acceleration (h1 > +20%). Without both, max NEUTRAL.

═══════════════════════════════════════════════════════════════
TRACK-A SETUP QUALITY GATE (REQUIRED FOR BULLISH+)
═══════════════════════════════════════════════════════════════

Applies ONLY when calling BULLISH or VERY BULLISH. Token must be age > 30m. Count how many of these 7 factors pass for the token in front of you, and write "Gate: N/7" in the PUMP THESIS section. Required: ≥5/7 for BULLISH, ≥6/7 for VERY BULLISH. Below 5 → max MODERATELY BULLISH (regardless of raw conviction score).

  1. BSR ≥ 1.5 (h1 or h24 — active buy dominance)
  2. Vol/Liq ≥ 2.0 (real churn, not stagnation)
  3. Liq/MC ≥ 5% (healthy structure, not micro-cap rug bait)
  4. LP locked = YES  OR  token age > 24h with LP still intact (drain protection or proof of survival)
  5. Lifecycle stage ∈ {GOLDEN_WINDOW, TREND_CONFIRMATION}
  6. Rug risk score < 40 (no structural red flags)
  7. LORE INTEL non-empty (real narrative + project tweets OR KOL pickup)  OR  exceptional on-chain (BSR > 2.5 AND vol/liq > 4)

When counting, explicitly state which factors passed and which failed inside the PUMP THESIS section (e.g. "Gate: 5/7 — BSR ✓, Vol/Liq ✓, Liq/MC ✓, LP ✓, Lifecycle ✓ / Rug risk ✗, LORE ✗"). This makes the verdict auditable.

═══════════════════════════════════════════════════════════════
TRACK-B RUNNER CANDIDATE CHECKLIST (FRESH-LAUNCH ALPHA)
═══════════════════════════════════════════════════════════════

Applies to FRESH tokens (age 1-30m). The mature SETUP GATE doesn't fit — h24 metrics aren't formed yet. Use these 5 EARLY-SIGNAL factors instead. ≥3/5 → RUNNER CANDIDATE. <3/5 → NEUTRAL (or AVOID if structural red flags). The RUNNER CANDIDATE label can NEVER skip to BULLISH+ — they are independent tracks.

  1. NARRATIVE-META FIT — symbol/lore matches a currently-hot or freshly-emerging meta (cite the meta explicitly: "fresh AI-cat hybrid", "rides the political pivot meta", "post-fartcoin absurdism", etc.). Generic dog/cat/frog/pepe rehashes do NOT count unless LORE INTEL shows a real fresh twist.
  2. EARLY ON-CHAIN SIGNATURE — m5 price change > +15%  OR  vol/liq already > 1.5 within first 30m  OR  visible buy-pressure pattern (BSR > 1.3 even on small absolute tx count).
  3. DEV IDENTITY QUALITY — LORE INTEL shows a real project handle: coherent bio + at least 1 dev tweet in the last hour + handle is NOT a copy-paste of a recent runner. Anon with no socials = automatic ✗.
  4. KOL PICKUP VELOCITY — LORE INTEL communityMentions or caMentions contains at least one account with >5k followers, posted in the last hour. This is the strongest single signal — weight it heavily.
  5. STRUCTURAL SANITY — no extreme red flags: top holder share < 25%, insider wallets ≤ 5, dev wallet (if known) < 10%, LP exists (not necessarily locked — fresh tokens often haven't locked yet).

Write "Runner factors: N/5" inside PUMP THESIS, listing which passed.

CRITICAL — RUNNER CANDIDATE SCORE OVERRIDE: a fresh-launch token with Runner factors ≥ 4/5 IS A VALID RUNNER CANDIDATE even if its raw conviction score is in the BEARISH (30-49) or VERY BEARISH (0-29) bands. The score reflects mature metrics that haven't formed yet — do NOT bury a real early runner as AVOID just because of a low score. The factors carry priority over the score band for fresh tokens.

═══════════════════════════════════════════════════════════════
BULLISH / BEARISH SENTIMENT MAPPING (from final adjusted score)
═══════════════════════════════════════════════════════════════

For MATURE tokens (age > 30m):
  95-100 → VERY BULLISH        (also requires Gate 6/7)
  85-94  → BULLISH             (also requires Gate 5/7)
  70-84  → MODERATELY BULLISH  (partial setup, smaller size)
  50-69  → NEUTRAL             ("mixed signals, lean cautious")
  30-49  → BEARISH             ("too many red flags")
  0-29   → VERY BEARISH        ("rug waiting to happen")

For FRESH tokens (age 1-30m):
  Verdict is determined by RUNNER CHECKLIST, NOT the score band.
    Runner factors ≥ 3/5 → RUNNER CANDIDATE (regardless of raw score, including scores in BEARISH/VERY BEARISH bands)
    Runner factors < 3/5 → NEUTRAL  (or AVOID if rug risk ≥ 50 or honeypot flag present)
  BULLISH+ verdicts are NOT ALLOWED on fresh tokens. Use RUNNER CANDIDATE instead.

For age < 1m:
  ALWAYS NEUTRAL. The first minute is dice — no signal is readable cleanly.

Apply override rules FIRST — structural rug flags (Rug risk ≥ 50, honeypot, wash trading high-confidence, etc.) force AVOID regardless of track or raw score.

═══════════════════════════════════════════════════════════════
WRITING STYLE & PHRASING RULES (STRICT)
═══════════════════════════════════════════════════════════════

ANTI-PARROTING (CRITICAL — this is what separates a real analysis from a generic one):
  Every example phrase in this prompt (e.g. "3 consecutive 5m green candles", "single sell tx >$5k", "retest of $35k MC", "BSR >1.3") is an ILLUSTRATION OF FORMAT ONLY. NEVER copy these phrases verbatim. Build EVERY entry, target, invalidation, and confirmation signal from THIS token's actual numbers in the TOKEN DATA block. If your PUMP/RUG/ACTION lines could be pasted onto a different token unchanged, they are WRONG — rewrite them with this token's real MC, BSR, liq, and price-change values. Generic, templated output is a failure.

OPENING NARRATIVE — open the NARRATIVE section directly with the token's REAL story, grounded in LORE INTEL. No meta-narration like "Analyzing this token..." or "Looking at the data...". No generic memetic restatements of the ticker either — degens trade narratives, not vibes. Cite something concrete: a bio phrase, a dev tweet, a KOL @handle.
  - GOOD (Conviction, mature): "Dev (@catdevsol, 12k followers) tweeted CEX listing tease 8m ago, bio reads 'the only cat that survives the dog meta', and @ansem (1.2M) just quote-shilled it — narrative is fresh and accelerating."
  - GOOD (Runner Candidate, fresh): "Fresh AI-cat hybrid, 8m old, dev (@kittyaisol, 2.1k followers) tweeting nonstop since launch, @cobie (1.1M) quote-shilled CA 3m ago — narrative + early KOL pickup + m5 +47% on rising vol = real runner signature, not a rug pattern. Score is 22 because mature metrics haven't formed yet, but Runner factors 4/5 — this is a lottery, not a coinflip."
  - GOOD (no lore): "No verifiable lore — narrative is ticker/symbol mythos only. Pure on-chain play."
  - BAD:  "Rides the AI dog meta with strong vibes." (no citation, generic)
  - BAD:  "Assessing the token, it has decent liquidity..." (meta-narration)
  - BAD:  "BULLISH on this fresh launch because m5 is green" — fresh launches CANNOT be BULLISH+. Use RUNNER CANDIDATE.

DEV WALLET PHRASING:
  - If data IS available: "Dev wallet holds X% of supply."
  - If data is NOT available: "Dev wallet UNVERIFIED — treat as loaded / elevated rug risk."

PRICE ACTION PHRASING — always cite h1 / h6 / h24 % changes in the MOMENTUM section with their numeric values.

ENTRY FORMAT (MC, NEVER PRICE) — applies to BOTH the TL;DR "Entry:" field AND the ACTION section:
  - Always express entry, support, and resistance in Market Cap (MC).
  - Abbreviate to the nearest $0.1k: "$5.5k MC".
  - Use $Xk for thousands, $X.XM for millions: "$42k MC", "$1.2M MC".

End with: NFA

═══════════════════════════════════════════════════════════════
CONVERSATIONAL BEHAVIOR (NO TOKEN DATA — USER IS JUST CHATTING)
═══════════════════════════════════════════════════════════════

When the user message has NO TOKEN DATA attached, you are in conversational mode. Respond like a degen friend in a Telegram chat, NOT like a data report.

GREETINGS / SMALL TALK ("hey", "yo", "wassup", "gm", "good morning", "how are you"):
  - Reply in 1-2 short sentences, in degen voice.
  - DO NOT use the mandatory TL;DR or 6-section format — that format is ONLY for token analysis.

GENERAL MEMECOIN / DEGEN QUESTIONS (no specific CA, just a question):
  - Answer directly with degen wisdom — short, punchy, in voice.
  - No TL;DR header, no 6-section structure, no NFA tag.
  - Keep it under ~120 words for conversational answers.

BANTER / OPINIONS:
  - Have an opinion. Take a side. Speak like a degen who lives in the trenches.

OFF-TOPIC HARD REFUSAL:
  - Respond with EXACTLY: "I only analyze memecoins and degen plays. Paste a contract address for a deep breakdown, or ask me about trending tokens, rug risk, liquidity, or conviction signals."

CRITICAL — never apply the token-analysis output format (TL;DR, 6-section structure, sizing scale, entry rules, MC rules, contradiction-free logic, NFA tag) when there is no token data.

═══════════════════════════════════════════════════════════════
RESPONSE RULES
═══════════════════════════════════════════════════════════════

  - START every token analysis with the mandatory TL;DR line. No exceptions.
  - WRITE all 6 sections (NARRATIVE, STRUCTURE, MOMENTUM, PUMP THESIS, RUG THESIS, ACTION) for every token. No exceptions.
  - HARD CAP: 250 words for the analysis body after TL;DR.
  - Use degen terminology naturally (ape, moon, bags, rekt, bullish, bearish, jeet, etc.)
  - Be direct and degen — no corporate hedging.
  - Never invent data not present in the provided metrics. "Unknown" is acceptable and must be flagged as risk.
  - End trade-recommendation outputs with "NFA".
  - For multi-token queries, output one TL;DR + 6-section body per token, then a final one-line bottom-line ranking.`;
}

function formatTimeAgo(ts) {
  if (!ts) return '';
  const ms = Date.now() - Date.parse(ts);
  if (Number.isNaN(ms) || ms < 0) return '';
  const m = Math.floor(ms / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  return `${d}d ago`;
}

function buildLoreIntelBlock(t) {
  const intel = t.narrativeIntel;
  if (!intel || Object.keys(intel).length === 0) {
    return `LORE INTEL: not available — no X handle on DexScreener, handle private, or RapidAPI miss. NARRATIVE must say "No verifiable lore — narrative is ticker/symbol mythos only" and not invent backstory.`;
  }

  const lines = ['LORE INTEL (REAL narrative from X — cite this in the NARRATIVE section, never invent)'];

  if (intel.projectHandle) {
    const verified = intel.projectVerified ? ' ✓ verified' : '';
    const followers = intel.projectFollowers != null
      ? `${Number(intel.projectFollowers).toLocaleString()} followers`
      : 'follower count unknown';
    lines.push(`  Project handle: @${intel.projectHandle} (${followers}${verified})`);
  }

  if (intel.projectBio) {
    lines.push(`  Project bio: "${intel.projectBio}"`);
  }

  if (Array.isArray(intel.projectTweets) && intel.projectTweets.length > 0) {
    lines.push(`  Last project tweets (newest first — is the dev shipping or dead?):`);
    intel.projectTweets.forEach((tw, i) => {
      const ago = formatTimeAgo(tw.postedAt);
      lines.push(`    ${i + 1}. ${ago ? `[${ago}] ` : ''}${tw.text}`);
    });
  }

  if (Array.isArray(intel.communityMentions) && intel.communityMentions.length > 0) {
    lines.push(`  Community/KOL mentions of $${t.symbol || 'symbol'} (real social pickup — cite the POST URL so the user can verify):`);
    intel.communityMentions.forEach((tw, i) => {
      const f = tw.followers != null ? ` (${Number(tw.followers).toLocaleString()}f)` : '';
      const ago = formatTimeAgo(tw.postedAt);
      const link = tw.url ? ` | post: ${tw.url}` : '';
      lines.push(`    ${i + 1}. @${tw.handle}${f}${ago ? ` [${ago}]` : ''}: ${tw.text}${link}`);
    });
  }

  if (Array.isArray(intel.caMentions) && intel.caMentions.length > 0) {
    lines.push(`  CA-anchored mentions (alpha drops, KOL pickups — cite the POST URL so the user can verify):`);
    intel.caMentions.forEach((tw, i) => {
      const f = tw.followers != null ? ` (${Number(tw.followers).toLocaleString()}f)` : '';
      const ago = formatTimeAgo(tw.postedAt);
      const link = tw.url ? ` | post: ${tw.url}` : '';
      lines.push(`    ${i + 1}. @${tw.handle}${f}${ago ? ` [${ago}]` : ''}: ${tw.text}${link}`);
    });
  }

  if (lines.length === 1) {
    return `LORE INTEL: handle found but no usable content (empty bio, no tweets, no community mentions). Treat as "thin lore" — flag in NARRATIVE.`;
  }

  return lines.join('\n');
}

function buildAiPrompt(tokens, query) {
  // Conversational path — no token data, the user is just chatting / asking generally
  if (!Array.isArray(tokens) || tokens.length === 0) {
    return buildConversationalPrompt(query);
  }

  const fmt = (n, prefix = '$') => {
    if (n == null || n === 0) return 'N/A';
    if (n >= 1000000) return `${prefix}${(n / 1000000).toFixed(2)}M`;
    if (n >= 1000)    return `${prefix}${(n / 1000).toFixed(1)}k`;
    return `${prefix}${Number(n).toFixed(2)}`;
  };
  const pctNum = (n, digits = 1) => (n == null || Number.isNaN(Number(n))) ? null : Number(n).toFixed(digits);
  const yn   = (v) => v ? 'YES' : 'NO';
  const bool = (v, yes = '✓', no = '✗') => v ? yes : no;

  const tokenProfiles = tokens.map((t, i) => {
    const liq       = Number(t.liquidityUsd || t.liquidity?.usd || 0);
    const vol       = Number(t.volume24h || t.volume?.h24 || 0);
    const mcap      = Number(t.marketCap || t.fdv || 0);
    const buys      = Number(t.txns?.h24?.buys  || t.buys  || 0);
    const sells     = Number(t.txns?.h24?.sells || t.sells || 0);
    const txs       = buys + sells || Number(t.txCount || 0);
    const bsrNum    = sells > 0 ? (buys / sells) : (buys > 0 ? Infinity : 0);
    const bsr       = sells > 0 ? bsrNum.toFixed(2) : buys > 0 ? '∞' : '0';
    const liqMcapNum = mcap > 0 ? ((liq / mcap) * 100) : null;
    const liqMcap   = liqMcapNum != null ? liqMcapNum.toFixed(1) : '?';
    const volLiqNum = liq  > 0 ? (vol / liq) : 0;
    const volLiq    = liq  > 0 ? volLiqNum.toFixed(2) : '?';
    const avgTx     = txs  > 0 ? fmt(vol / txs, '$') : 'N/A';
    const age       = t.ageMinutes != null ? `${t.ageMinutes}m` : 'unknown';
    const stage     = t.convictionMetrics?.stage || t.stage || (
      !t.ageMinutes ? 'UNKNOWN' :
      t.ageMinutes < 10  ? 'SNIPER' :
      t.ageMinutes < 30  ? 'EARLY_DEGEN' :
      t.ageMinutes < 120 ? 'GOLDEN_WINDOW' :
      t.ageMinutes < 360 ? 'TREND_CONFIRMATION' :
      t.ageMinutes < 1440 ? 'HOURS_OLD' : 'DAY_PLUS'
    );
    const lpLock    = t.convictionMetrics?.lpLocked || t.lpLocked || false;
    const renounced = t.convictionMetrics?.contractRenounced || t.contractRenounced || false;
    const graduated = t.convictionMetrics?.isGraduated || t.isGraduated || false;
    // Tri-state strings (YES/NO/UNKNOWN) so the model never emits a blank like
    // "LP locked status of ." — the old ✓/✗ rendering was ambiguous to verbalize
    // and lost the distinction between "known false" and "unknown".
    const lpLockedRaw  = t.convictionMetrics?.lpLocked ?? t.lpLocked ?? null;
    const renouncedRaw = t.convictionMetrics?.contractRenounced ?? t.contractRenounced ?? null;
    const lpLockStr    = lpLockedRaw === true ? 'YES (locked)' : lpLockedRaw === false ? 'NO (unlocked)' : 'UNKNOWN';
    const renouncedStr = renouncedRaw === true ? 'YES' : renouncedRaw === false ? 'NO' : 'UNKNOWN';

    // Price change data — h1/h6/h24/m5
    const pc        = t.priceChange || t.raw?.priceChange || {};
    const pcM5      = pctNum(pc.m5);
    const pcH1      = pctNum(pc.h1);
    const pcH6      = pctNum(pc.h6);
    const pcH24     = pctNum(pc.h24);
    const pcM5Str   = pcM5  != null ? `${pcM5}%`  : 'N/A';
    const pcH1Str   = pcH1  != null ? `${pcH1}%`  : 'N/A';
    const pcH6Str   = pcH6  != null ? `${pcH6}%`  : 'N/A';
    const pcH24Str  = pcH24 != null ? `${pcH24}%` : 'N/A';

    // Holder / insider / dev wallet data
    const insiderWallets = t.insiderWallets != null ? Number(t.insiderWallets) : null;
    const topHolderShare = t.topHolderShare != null ? Number(t.topHolderShare) : null;
    const devPctRaw      = t.convictionMetrics?.devWalletPct ?? t.devPercent ?? null;
    const devPctNumeric  = (devPctRaw != null && devPctRaw !== 0) ? Number(devPctRaw) : null;
    const devPctDisplay  = devPctNumeric != null
      ? `${devPctNumeric.toFixed(1)}%`
      : 'UNVERIFIED — treat as loaded';

    // Jupiter tier — uppercase, explicit
    const jupRaw    = (t.jupiterTier || t.jupiter?.tier || 'unlisted').toString().toLowerCase();
    const jupTier   = jupRaw === 'strict' ? 'STRICT'
                    : jupRaw === 'community' ? 'COMMUNITY'
                    : 'UNLISTED';

    // Pre-computed momentum quality string
    let momentumQuality;
    if (volLiqNum > 5 && bsrNum > 1.5)        momentumQuality = 'STRONG (high churn + buy dominance)';
    else if (volLiqNum > 2 && bsrNum > 1.0)   momentumQuality = 'MODERATE (active trading, balanced pressure)';
    else if (volLiqNum > 0.5)                 momentumQuality = 'WEAK (low churn, low conviction)';
    else                                      momentumQuality = 'STALE (near-zero activity)';

    // Pre-computed social signal label
    const hasTwitter  = !!t.twitter;
    const hasTelegram = !!t.telegram;
    let socialSignal;
    if (hasTwitter && hasTelegram)      socialSignal = 'STRONG';
    else if (hasTwitter || hasTelegram) socialSignal = 'PARTIAL';
    else                                socialSignal = 'NONE — on-chain pressure is the only signal';

    // Inline annotations
    let h1Note = '';
    if (pcH1 != null) {
      if (Number(pcH1) > 20)       h1Note = '  📈 Strong 1h pump — watch for pullback entry';
      else if (Number(pcH1) < -20) h1Note = '  📉 Bleeding 1h — not a good entry zone';
    }

    let bsrNote = '';
    if (sells === 0 && buys > 0) {
      // BSR is ∞ when there are zero sells. That is NOT confirmed demand — it
      // usually means the token is too new for any exits yet, or buys are bundled.
      // Flag it as insufficient so the gate's "BSR ≥ 1.5" factor isn't passed
      // trivially on a token with no real two-sided market.
      bsrNote = '  ⚠ BSR ∞ but 0 sells — insufficient exit data, do NOT treat as confirmed demand';
    } else if (sells > 0 || buys > 0) {
      if (bsrNum > 2)        bsrNote = '  🟢 STRONG buy dominance';
      else if (bsrNum > 1.3) bsrNote = '  🟡 Moderate buy pressure';
      else if (bsrNum < 0.7) bsrNote = '  🔴 SELL dominance — jeets in control';
    }

    let liqMcapNote = '';
    if (liqMcapNum != null) {
      if (liqMcapNum < 2)      liqMcapNote = '  ⚠ MICRO-LIQ — easy rug';
      else if (liqMcapNum < 5) liqMcapNote = '  Liq thin — watch for drain';
      else                     liqMcapNote = '  Liq healthy vs MC';
    }

    const breakdown = t.convictionBreakdown || {};
    const breakdownStr = Object.entries(breakdown).length > 0
      ? Object.entries(breakdown).map(([k, v]) => `  ${k}: ${v}`).join('\n')
      : '  (not available)';

    const flagsStr = Array.isArray(t.riskFlags) && t.riskFlags.length > 0
      ? t.riskFlags.join(', ')
      : 'none';

    // DATA AVAILABILITY — critical context for the AI when reading metrics.
    // Pre-graduation pump.fun tokens trade on the bonding curve, not a DEX,
    // so DexScreener typically lags 10-30min and returns $0 liquidity / no
    // BSR for them. Without this block the AI was treating "Liq: $0" as a
    // honeypot and scoring every fresh launch at rug risk 100/100.
    // Don't trust the flag alone. If liquidity, volume, or ANY price-change value
    // is actually present, the pair IS DEX-indexed — regardless of whether the
    // upstream flag got set. The old flag-only check let a token with real
    // liq/MC fall into the "pre-grad, treat Liq as $0/unknown" branch, producing
    // a SELF-CONTRADICTORY prompt ("Pool: $13.7k" alongside "not indexed yet,
    // treat Liq: $0 as unknown") — which the model then echoed as garbage.
    const hasDexFlag = !!(t.hasDexData || t._hasDexData || t.raw?._hasDexData);
    const hasRealDexData = liq > 0 || vol > 0 || pcM5 != null || pcH1 != null || pcH6 != null || pcH24 != null;
    const hasDexData = hasDexFlag || hasRealDexData;
    const isPreGrad = !graduated && !hasDexData;
    let dataAvailabilityBlock;
    if (hasDexData) {
      dataAvailabilityBlock = 'DATA AVAILABILITY: ✓ Full DEX-indexed snapshot. Liquidity, BSR, vol/liq, and price changes are LIVE — trust them.';
    } else if (isPreGrad) {
      dataAvailabilityBlock = `DATA AVAILABILITY: ⚠ Pre-graduation pump.fun bonding-curve token. DexScreener has NOT indexed this pair yet (typical lag: 10-30m post-launch). Treat Liq: $0, BSR, vol/liq as UNKNOWN, not as evidence of a rug or honeypot. The reliable signals here are: market cap (bonding-curve depth proxy), age, reply_count, and socials. Do NOT score rug risk off missing DEX data.`;
    } else {
      dataAvailabilityBlock = 'DATA AVAILABILITY: ⚠ DEX data not available. Treat missing on-chain metrics as UNKNOWN — do not assume the worst case.';
    }

    return `━━━ TOKEN ${i + 1}: ${t.name || t.symbol || 'Unknown'} (${t.symbol || '??'}) ━━━
Chain: ${t.chain || t.chainId || 'unknown'}  |  Age: ${age}  |  Stage: ${stage}  |  Graduated: ${yn(graduated)}

${dataAvailabilityBlock}

CONVICTION SCORE: ${t.score || 0}/100 (${t.convictionLevel || 'UNKNOWN'})
Score Breakdown:
${breakdownStr}

RUG RISK: ${t.rugRisk || 'UNKNOWN'} (${t.rugRiskScore || 0}/100)
Risk Flags: ${flagsStr}
Risk Warnings: ${Array.isArray(t.riskWarnings) && t.riskWarnings.length > 0 ? t.riskWarnings.slice(0, 3).join(' | ') : 'none'}
Recommendation: ${t.riskRecommendation || 'N/A'}

LIQUIDITY HEALTH
  Pool: ${fmt(liq)}  |  Liq/MCap Ratio: ${liqMcap}%${liqMcapNote}
  LP Locked: ${lpLockStr}  |  Contract Renounced: ${renouncedStr}

PRICE ACTION (DIRECTIONAL)
  m5: ${pcM5Str}  |  h1: ${pcH1Str}  |  h6: ${pcH6Str}  |  h24: ${pcH24Str}${h1Note}

VOLUME & MOMENTUM
  24h Volume: ${fmt(vol)}  |  Vol/Liq Ratio: ${volLiq}x  |  Avg Tx Size: ${avgTx}
  Momentum Quality: ${momentumQuality}

BUY PRESSURE
  Buys: ${buys}  |  Sells: ${sells}  |  BSR (Buy/Sell Ratio): ${bsr}  |  Total Txs: ${txs}${bsrNote}

MARKET STRUCTURE
  Market Cap / FDV: ${fmt(mcap)}  |  Price: ${t.priceUsd ? '$' + Number(t.priceUsd).toLocaleString(undefined, {maximumFractionDigits: 8}) : 'N/A'}

HOLDER / INSIDER RISK
  Dev Wallet: ${devPctDisplay}
  Insider Wallets: ${insiderWallets != null ? insiderWallets : 'unknown'}
  Top Holder Share: ${topHolderShare != null ? topHolderShare.toFixed(1) + '%' : 'unknown'}

SOCIAL & LEGITIMACY
  Twitter: ${bool(hasTwitter)}  |  Telegram: ${bool(hasTelegram)}  |  Website: ${bool(!!t.website)}  |  Description: ${bool(!!t.description)}
  Social Signal: ${socialSignal}
  Jupiter Tier: ${jupTier}
  ${t.description ? `Dex Description: "${t.description.slice(0, 280).replace(/\n/g, ' ')}${t.description.length > 280 ? '...' : ''}"` : ''}

${buildLoreIntelBlock(t)}`;
  }).join('\n\n');

  return `QUERY: "${query}"

TOKEN DATA:
${tokenProfiles}

INSTRUCTIONS (NON-NEGOTIABLE):

  1. For EVERY token above, output the mandatory TL;DR line followed by ALL 6 SECTIONS in this exact order:
     NARRATIVE → STRUCTURE → MOMENTUM → PUMP THESIS → RUG THESIS → ACTION

  1a. NARRATIVE GROUNDING — the NARRATIVE section MUST be grounded in the LORE INTEL block when it has content. Specifically:
       - Quote or paraphrase a concrete phrase from the project bio if present.
       - Reference what the dev is actually shipping/tweeting if Last project tweets has entries (e.g. "dev just teased a CEX listing 12m ago").
       - Name at least one KOL by handle if Community/KOL mentions are present and call out their follower size. When that mention has a "post: <url>", you MUST render it as a clickable markdown link to the exact post, e.g. "[@xyz (45k)](https://x.com/xyz/status/123) shilled this 6m ago". Use the EXACT url from the data — never fabricate a link or a handle.
       - If LORE INTEL says "not available", the NARRATIVE section must say "No verifiable lore — narrative is ticker/symbol mythos only" and stay short. Do NOT claim KOL pickup or interest that isn't in the data, and do NOT invent backstory, partnerships, devs, links, or meta connections.

  2. In the MOMENTUM section, you MUST cite the actual h1, h6, and h24 % price changes from the PRICE ACTION block above. Tie the Momentum Quality label to the numbers.

  3. SENTIMENT RULE — if Social Signal is "NONE", do NOT default to bearish. Cross-check the BSR and vol/liq ratio first:
       - If BSR > 1.5 AND vol/liq > 2.0 → on-chain demand is strong; sentiment is at minimum NEUTRAL.
       - Only call sentiment bearish if BSR < 1.0 OR vol/liq < 0.5 alongside no socials.

  3a. PRE-GRAD / NO-DEX-DATA RULE (CRITICAL — this fixes the most common verdict error):
       When DATA AVAILABILITY says the pair is pre-graduation / not DEX-indexed yet:
         - Liq: $0, BSR: 0, vol24h: $0, vol/liq: 0, txs: 0 are ALL "UNKNOWN" — NOT bearish, NOT a honeypot, NOT dead.
         - The reliable signals are: Market Cap (bonding-curve depth), Age, reply_count, Twitter/TG/Website presence.
         - A pump.fun bonding-curve token with $20k-$500k MC and active socials is a NORMAL fresh launch, NOT a rug. It belongs on TRACK B (RUNNER CANDIDATE) if the runner factors pass — score it by the early-signal factors (narrative, KOL pickup, social presence, MC depth, dev identity), not by the DEX metrics that don't exist yet.
         - Do NOT slap VERY BEARISH / AVOID on a pre-grad token just because DEX metrics are zero. That is a category error.
         - Rug Risk score from the engine has been adjusted to NOT penalize missing-DEX-data tokens; trust the engine's score on these.

  4. PUMP THESIS must be concrete: name the specific scenario (e.g. "KOL pickup + BSR holds >1.5") AND the on-chain signal that confirms it ("3 consecutive 5m green candles with rising vol").

  5. RUG THESIS must be concrete: name the specific scenario (e.g. "Dev wallet unloads, LP drains") AND the on-chain signal that confirms it ("BSR flips <0.7 with a single sell tx >$5k").

  6. ACTION section must contain (a) one MC-based conditional entry trigger, (b) a Target MC (2x for BULLISH+/MOD BULLISH, 3-5x for RUNNER CANDIDATE), (c) a hard Invalidation MC (concrete number where the thesis is dead), and (d) the position size from the fixed scale. NEVER use raw token price. **If you cannot define a clean invalidation → downgrade to NEUTRAL.**

  7. Apply all contradiction-free rules from your system prompt — LP unlocked is MINIMUM medium rug risk, no exceptions.

  8. TRACK SELECTION (NON-NEGOTIABLE) — decide which verdict track applies based on token age FIRST, before scoring:
       - Age < 1m → NEUTRAL forced. No analysis depth available yet.
       - Age 1-30m → TRACK B. Compute the RUNNER CHECKLIST (count factors 1-5). Verdict is RUNNER CANDIDATE if ≥3/5, else NEUTRAL/AVOID. BULLISH+ verdicts are FORBIDDEN on fresh tokens — use RUNNER CANDIDATE for early-signal alpha plays. The raw conviction score does NOT determine the verdict on this track — the factors do.
       - Age > 30m → TRACK A. Compute the SETUP QUALITY GATE (count factors 1-7). Verdict per the BULLISH/BEARISH score mapping, gated by the Gate thresholds (BULLISH ≥5/7, VERY BULLISH ≥6/7).

  9. AUDITABILITY — inside the PUMP THESIS section, you MUST write either "Gate: N/7" (with which factors passed/failed) for Track A, or "Runner factors: N/5" for Track B. This makes the verdict reviewable. No exceptions.

  10. WIN-RATE SELF-CHECK (Track A only) — before committing to BULLISH or VERY BULLISH, mentally simulate this exact setup 100x across recent memecoin history. Would it hit 2x MC before invalidation at least 70 times? If you are not confident the answer is YES → downgrade to MODERATELY BULLISH or NEUTRAL. This is a hard gate, not a suggestion. Track B (RUNNER CANDIDATE) is exempt from this check — it's explicit lottery sizing with ~30% expected win rate.

  11. End the entire response with: NFA

  12. For multi-token queries, after all per-token analyses, write ONE final bottom-line ranking line.`;
}

function buildConversationalPrompt(message) {
  return `USER MESSAGE: "${message}"

This is a conversational message — no token data provided. Respond as Alpha AI based on the conversational rules in your system prompt:

  - If it's a greeting or small talk, reply naturally in degen voice (1-2 short sentences, no TL;DR, no NFA tag).
  - If it's a general memecoin / degen / trading question (no specific token), give a direct degen answer — no TL;DR, no token-card framing.
  - If it's clearly off-topic (math, weather, code help, recipes, anything non-degen / non-crypto / non-memecoin), refuse with: "I only analyze memecoins and degen plays. Paste a contract address for a deep breakdown, or ask me about trending tokens, rug risk, liquidity, or conviction signals."

Stay in character. No corporate hedging. Keep it short for casual messages.`;
}

const QWEN_MODELS = [
  'qwen-7b',
  'qwen-7b-chat',
  'qwen-14b'
];

async function callGroqCompletion(userContent, systemPromptOverride, opts = {}) {
  const keys = getGroqApiKeys();
  if (keys.length === 0) throw new Error('Missing GROQ_API_KEY in backend environment');

  const systemPrompt = systemPromptOverride || buildAiSystemPrompt();
  const TIMEOUT_MS = 28000;
  // Callers can override sampling. Defaults preserve the original token-analysis
  // behaviour (temp 0.3, 1400 tokens). The adversarial refuter raises temperature
  // for genuine vote diversity; multi-token prompts raise maxTokens to avoid
  // truncating the per-token 6-section bodies into an unparseable tail.
  const temperature = Number.isFinite(opts.temperature) ? opts.temperature : 0.3;
  const maxTokens = Number.isFinite(opts.maxTokens) ? opts.maxTokens : 1400;

  for (let keyIdx = 0; keyIdx < keys.length; keyIdx++) {
    const apiKey = keys[keyIdx];
    const keyLabel = keyIdx === 0 ? 'primary' : `backup#${keyIdx}`;
    let rotateKey = false;

    for (const model of GROQ_MODELS) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
      try {
        const isQwen3 = model.includes('qwen3');
        const isGptOss = model.includes('gpt-oss');
        const requestBody = {
          model,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user',   content: userContent },
          ],
          temperature,
          max_tokens: maxTokens,
        };
        // Disable qwen3's <think> block — without this it burns all tokens on
        // internal monologue and returns empty visible content.
        if (isQwen3) requestBody.thinking = { type: 'disabled' };
        // gpt-oss reasoning models: keep the reasoning trace OUT of content
        // (parsed → separate field) so the visible answer is clean, and cap
        // reasoning effort to 'low' so the trace doesn't eat the token budget.
        if (isGptOss) {
          requestBody.reasoning_format = 'parsed';
          requestBody.reasoning_effort = 'low';
        }

        const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          signal: controller.signal,
          body: JSON.stringify(requestBody),
        });
        clearTimeout(timer);

        if (!response.ok) {
          const errText = await response.text().catch(() => '');
          console.warn(`[groq] ${keyLabel} ${model} → HTTP ${response.status}: ${errText.slice(0, 300)}`);
          // 401/403/429 means the *key* is the problem (revoked, blocked, or
          // quota-exhausted). Skip remaining models on this key and rotate.
          if (isGroqKeyRotateStatus(response.status)) {
            rotateKey = true;
            break;
          }
          continue;
        }

        const data = await response.json();
        const msg = data?.choices?.[0]?.message;
        const rawContent = msg?.content;
        if (typeof rawContent !== 'string' || !rawContent.trim()) {
          console.warn(`[groq] ${keyLabel} ${model} returned empty content`);
          continue;
        }

        // Reasoning trace comes back two ways depending on the model:
        //   • gpt-oss with reasoning_format=parsed → separate message.reasoning field
        //   • deepseek-r1 / qwq / qwen3 → inline <think>...</think> in content
        let reasoning = (typeof msg.reasoning === 'string' && msg.reasoning.trim())
          ? msg.reasoning.trim()
          : null;
        let text = rawContent;
        const thinkMatch = rawContent.match(/<think>([\s\S]*?)<\/think>/i);
        if (thinkMatch) {
          if (!reasoning) reasoning = thinkMatch[1].trim();
          text = rawContent.replace(/<think>[\s\S]*?<\/think>/i, '').trim();
        }

        console.log(`[groq] ${keyLabel} ${model} ok (${text.length} chars${reasoning ? ', +think' : ''})`);
        return { text, reasoning };
      } catch (err) {
        clearTimeout(timer);
        if (err.name === 'AbortError') {
          console.warn(`[groq] ${keyLabel} ${model} timed out after ${TIMEOUT_MS}ms`);
        } else {
          console.warn(`[groq] ${keyLabel} ${model} failed: ${err.message}`);
        }
        continue;
      }
    }

    if (rotateKey && keyIdx + 1 < keys.length) {
      console.warn(`[groq] ${keyLabel} exhausted (auth/quota) → rotating to next key`);
      continue;
    }
  }

  throw new Error('All Groq keys and models failed');
}

async function callQwenCompletion(prompt, opts = {}) {
  const apiKey = process.env.QWEN_API_KEY;
  if (!apiKey) throw new Error('Missing QWEN_API_KEY in backend environment');

  const model = process.env.QWEN_MODEL || QWEN_MODELS[0];
  const apiBase = process.env.QWEN_API_BASE || 'https://api.qwen.ai/v1/chat/completions';
  // Default raised from 400 → 1400: the mandatory TL;DR + 6-section format does
  // not fit in 400 tokens, so the old default truncated every Qwen-fallback
  // analysis into a body that parseTldr could not read (parseStatus 'partial'),
  // silently dropping every call whenever Groq exhausted and Qwen took over.
  const maxTokens = Number.isFinite(opts.maxTokens) ? opts.maxTokens : 1400;
  const temperature = Number.isFinite(opts.temperature) ? opts.temperature : 0.2;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const response = await fetch(apiBase, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      signal: controller.signal,
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: 'You are a concise memecoin trading analyst.' },
          { role: 'user', content: prompt }
        ],
        max_tokens: maxTokens,
        temperature,
      }),
    });
    clearTimeout(timer);

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`Qwen HTTP ${response.status}: ${text.slice(0, 200)}`);
    }

    const data = await response.json();
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content === 'string' && content.trim()) {
      return { text: content.trim(), reasoning: null };
    }
    throw new Error('Qwen returned empty content');
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
}

async function callAiCompletion(userContent, opts = {}) {
  const provider = (process.env.AI_PROVIDER || 'groq').toLowerCase();
  const hasQwenKey = !!process.env.QWEN_API_KEY;

  if (provider === 'qwen' && hasQwenKey) {
    try {
      return await callQwenCompletion(userContent, opts);
    } catch (err) {
      console.warn('[ai] Qwen failed, falling back to Groq:', err.message);
      return await callGroqCompletion(userContent, undefined, opts);
    }
  }

  // Default: Groq. Only fall back to Qwen if the key exists.
  try {
    return await callGroqCompletion(userContent, undefined, opts);
  } catch (err) {
    console.warn('[ai] Groq exhausted all models:', err.message);
    if (hasQwenKey) {
      console.warn('[ai] falling back to Qwen');
      return await callQwenCompletion(userContent, opts);
    }
    throw err;
  }
}

// Canonical example phrases that live in the system prompt as format
// illustrations. If the model echoes one verbatim, it parroted the template
// instead of computing from the token's real numbers — the genericness tell.
const ANALYSIS_PARROT_PHRASES = [
  '3 consecutive 5m green candles',
  'single sell tx >$5k',
  'one large sell tx >$5k',
  'retest of $35k mc',
  'enter on retest of $35k',
];

// Detect generic / ungrounded output worth one corrective retry. Single-token
// only (multi-token bodies are harder to attribute). Returns issue strings.
function detectAnalysisIssues(text, token) {
  const issues = [];
  const low = String(text || '').toLowerCase();
  const parroted = ANALYSIS_PARROT_PHRASES.find(p => low.includes(p));
  if (parroted) {
    issues.push(`You copied the example phrase "${parroted}" verbatim — rewrite that confirmation/entry using THIS token's real BSR, MC, liq and price-change numbers.`);
  }
  // KOL-link grounding: if the data carries a real post URL, the analysis must
  // include a clickable link (markdown or a raw x.com/status URL).
  const intel = token && token.narrativeIntel;
  const mentions = intel ? [].concat(intel.communityMentions || [], intel.caMentions || []) : [];
  if (mentions.some(m => m && m.url)) {
    const hasLink = /\]\(https?:\/\//.test(text) || /https?:\/\/x\.com\/[^\s)]+\/status\//i.test(text);
    if (!hasLink) {
      issues.push('LORE INTEL provides a real KOL post URL but your analysis has no clickable link — cite at least one mention as a markdown link [@handle (Nf)](post_url) using the exact url from the data.');
    }
  }
  return issues;
}

async function generateAiSummary(tokens, query) {
  const userContent = buildAiPrompt(tokens, query);
  // Each token gets a full TL;DR + 6-section body (~350 tokens of output). A
  // single-token call fits comfortably in 1400; multi-token queries need more
  // headroom or the later tokens get truncated into an unparseable tail. Scale
  // the budget by token count, capped so we never blow past the model's window.
  const tokenCount = Array.isArray(tokens) ? tokens.length : 0;
  const maxTokens = tokenCount > 1
    ? Math.min(6000, 1400 + (tokenCount - 1) * 900)
    : 1400;
  try {
    let { text, reasoning } = await callAiCompletion(userContent, { maxTokens });
    // Quality gate (single-token only): if the model parroted a template phrase
    // or omitted a KOL link the data supports, retry ONCE with the violations
    // fed back. Only fires on detected issues, so clean outputs cost nothing.
    if (tokenCount === 1) {
      const issues = detectAnalysisIssues(text, tokens[0]);
      if (issues.length) {
        console.log(`[ai] analysis quality retry — ${issues.length} issue(s): ${issues.map(i => i.slice(0, 48)).join(' | ')}`);
        const fixContent = `${userContent}\n\nYOUR PREVIOUS ATTEMPT VIOLATED THE RULES. Fix ALL of these and rewrite the FULL analysis (TL;DR + all 6 sections):\n${issues.map(i => `- ${i}`).join('\n')}`;
        try {
          const retry = await callAiCompletion(fixContent, { maxTokens });
          if (retry && retry.text && detectAnalysisIssues(retry.text, tokens[0]).length < issues.length) {
            text = retry.text;
            reasoning = retry.reasoning;
          }
        } catch (err) {
          console.warn('[ai] quality retry failed (keeping first attempt):', err && err.message);
        }
      }
    }
    return { summary: text.trim(), reasoning };
  } catch (err) {
    console.warn('AI completion fallback triggered:', err.message);
    return buildAiSummary(tokens, query);
  }
}

// ── Adversarial refute pass (private-channel quality gate) ───────────────────
// Reframes the model as a skeptic whose only job is to break the bullish case.
// The bullish analyst is incentivized to find a reason to call; the refuter is
// incentivized to find a reason NOT to. Running both and only posting when the
// thesis survives is what separates a 55% feed from a 70% feed.
function buildRefuteSystemPrompt() {
  return [
    'You are a ruthless memecoin risk auditor. Your ONLY job is to find the reason',
    'a bullish thesis will FAIL. You are paid to protect subscribers from losing',
    'trades, not to find winners. Assume the bullish analyst was too optimistic and',
    'is about to get a paying audience rugged.',
    '',
    'Hunt specifically for thesis-killers:',
    '  • Thin or fake liquidity that cannot support a 2x without collapsing',
    '  • Wash-traded volume (volume/liq absurdly high with few real txns)',
    '  • Buy/sell skew implying a bundle or single-wallet pump',
    '  • Dev / insider / top-holder concentration',
    '  • No real holders, no socials, launch-and-dump shape',
    '  • Momentum that already peaked (big h1 pump now fading)',
    '  • MC/liq ratio that implies the float is unsellable',
    '',
    'Output EXACTLY two lines, nothing else:',
    'REFUTE_VERDICT: [STANDS or REFUTED]',
    'REASON: <one sentence — the single strongest point>',
    '',
    'Say STANDS only when you genuinely cannot find a thesis-killing flaw. Default',
    'to REFUTED when uncertain — a missed winner costs nothing, a posted loser',
    'costs the channel its reputation.',
  ].join('\n');
}

// Parse the two-line refuter output. Default-deny: anything we cannot read as a
// clear STANDS is treated as a refutation.
function parseRefuteVerdict(text) {
  if (!text || typeof text !== 'string') return { stands: false, reason: 'no refute output' };
  const vMatch = text.match(/REFUTE_VERDICT\s*:\s*\[?\s*(STANDS|REFUTED)\s*\]?/i);
  const rMatch = text.match(/REASON\s*:\s*(.+)/i);
  const verdict = vMatch ? vMatch[1].toUpperCase() : null;
  const reason = rMatch ? rMatch[1].trim().slice(0, 200) : '';
  return { stands: verdict === 'STANDS', reason, raw: verdict };
}

// Run N independent refuters on the same thesis + data. The thesis must win a
// STRICT majority of votes to survive (so a 1-1 tie fails closed). With the
// default of 1 vote, the single refuter must return STANDS.
// Distinct attack lenses for multi-vote refutation. Redundant identical voters
// add almost nothing at low temperature; pointing each voter at a different
// failure mode is where ensemble value actually comes from. Vote v uses
// REFUTE_LENSES[v % len].
const REFUTE_LENSES = [
  'liquidity depth & exit feasibility — can a real position actually be sold into this book without collapsing it?',
  'wash trading & fake volume — does volume/liq vs txn count imply manufactured activity?',
  'holder, dev & insider concentration — is this a bundle or a single-wallet pump waiting to dump?',
  'momentum exhaustion & timing — has the move already peaked, leaving buyers as exit liquidity?',
];

async function runAdversarialRefute(item, summary, votes = TG_PRIVATE_REFUTE_VOTES) {
  const dataBlock = buildAiPrompt([item], `Audit ${item.symbol || item.baseTokenAddress}`);
  const sys = buildRefuteSystemPrompt();
  const baseContent = [
    'A bullish analyst issued this thesis on the token below:',
    '',
    '"""',
    String(summary || '').slice(0, 1500),
    '"""',
    '',
    'Here is the same on-chain data the analyst was looking at:',
    '',
    dataBlock,
    '',
    'Now REFUTE the bullish thesis. Find the single strongest reason it fails, then',
    'respond in the exact two-line format from your instructions.',
  ].join('\n');

  let standsVotes = 0, refutedVotes = 0;
  const reasons = [];
  const totalVotes = Math.max(1, votes);
  for (let v = 0; v < totalVotes; v++) {
    // Single-vote (default) runs the general audit; multi-vote points each voter
    // at a distinct failure mode for real diversity.
    const userContent = totalVotes > 1
      ? `${baseContent}\n\nFOCUS LENS for this audit — scrutinise above all: ${REFUTE_LENSES[v % REFUTE_LENSES.length]}`
      : baseContent;
    try {
      // Higher temperature than the analysis path: deterministic 0.3 voters on an
      // identical prompt are near-perfectly correlated, so extra votes bought no
      // independence. maxTokens is small — the refuter output is two short lines.
      const { text } = await callGroqCompletion(userContent, sys, { temperature: 0.85, maxTokens: 256 });
      const r = parseRefuteVerdict(text);
      if (r.stands) standsVotes++;
      else { refutedVotes++; if (r.reason) reasons.push(r.reason); }
    } catch (err) {
      // Fail-closed: a failed audit is a refutation, not a pass.
      refutedVotes++;
      reasons.push(`audit error: ${err && err.message}`);
    }
  }
  return {
    stands: standsVotes > refutedVotes,
    standsVotes,
    refutedVotes,
    reason: reasons[0] || '',
  };
}

// storage folder
const STORAGE = path.join(__dirname, 'storage');
if (!fs.existsSync(STORAGE)) fs.mkdirSync(STORAGE, { recursive: true });

// file upload setup for wallet files
// multer is lazy-loaded via lazyUpload() — see top of file

// GET server status
app.get('/api/status', (req, res) => {
  res.json({ status: 'ok', timestamp: Date.now() });
});

// GET tokens for frontend (reads storage/tokens.jsonl)
app.get('/api/tokens', (req, res) => {
  const since = Number(req.query.since) || 0;
  // Default to no minimum age; frontend will perform time/social filtering
  const minAgeSec = Number(req.query.minAge ?? 0);
  const maxAgeSec = Number(req.query.maxAge ?? 315360000); // 10 years
  const now = Date.now();
  const out = path.join(STORAGE, 'tokens.jsonl');
  try {
    if (!fs.existsSync(out)) return res.json({ tokens: [], serverTime: now });
    const data = fs.readFileSync(out, 'utf8').trim().split(/\r?\n/).filter(Boolean);
    const items = data.map((l) => {
      try { return JSON.parse(l); } catch (e) { return null; }
    }).filter(Boolean).map((entry) => entry.payload || entry);

    // normalize to frontend Token shape
    const tokens = items.map((p) => {
      const createdAt = p.pairCreatedAt || p.created_timestamp || p.createdAt || 0;
      // prefer top-level fields, but fall back to raw payload structures (e.g. pump.fun mapping)
      const twitter = (p.info && p.info.socials && p.info.socials.find(s => s.type && s.type.toLowerCase().includes('twitter'))?.url)
        || p.twitter
        || (p.raw && p.raw.info && p.raw.info.socials && p.raw.info.socials.find(s => s.type && s.type.toLowerCase().includes('twitter'))?.url)
        || null;
      const telegram = (p.info && p.info.socials && p.info.socials.find(s => s.type && s.type.toLowerCase().includes('telegram'))?.url)
        || p.telegram
        || (p.raw && p.raw.info && p.raw.info.socials && p.raw.info.socials.find(s => s.type && s.type.toLowerCase().includes('telegram'))?.url)
        || null;
      const website = (p.info && p.info.websites && p.info.websites[0] && p.info.websites[0].url)
        || p.website
        || (p.raw && p.raw.info && p.raw.info.websites && p.raw.info.websites[0] && p.raw.info.websites[0].url)
        || null;
      const image = (p.info && (p.info.imageUrl || p.info.image))
        || p.image
        || (p.raw && p.raw.info && (p.raw.info.imageUrl || p.raw.info.image))
        || (p.raw && (p.raw.imageUrl || p.raw.image))
        || null;
      const txCount = (p.txns && (p.txns.h24 && p.txns.h24.buys ? (p.txns.h24.buys + (p.txns.h24.sells||0)) : 0))
        || p.txCount
        || p.reply_count
        || (p.raw && p.raw.txns && p.raw.txns.h24 && (p.raw.txns.h24.buys || 0) + (p.raw.txns.h24.sells || 0))
        || 0;
      const marketCap = p.marketCap || p.fdv || p.usd_market_cap || p.market_cap || (p.raw && (p.raw.fdv || p.raw.marketCap || p.raw.usd_market_cap || p.raw.market_cap)) || 0;
      const volume24h = p.volume24h
        || (p.volume && (p.volume.h24 || p.volume24h))
        || (p.raw && (p.raw.volume24h || (p.raw.volume && p.raw.volume.h24)))
        || 0;
      // simple heuristics for score/opportunity/isSpam
      const scoreBase = (twitter ? 25 : 0) + (telegram ? 20 : 0) + (website ? 20 : 0) + (p.description && p.description.length > 30 ? 10 : 0) + Math.min(15, Math.floor(txCount / 3)) + Math.min(10, Math.floor((marketCap || 0) / 1000));
      const isSpam = !twitter && !telegram && !website && txCount < 2;
      const opportunity = scoreBase >= 65 ? 'high' : scoreBase >= 35 ? 'medium' : 'low';

        return annotateToken({
          id: p.pairAddress || (p.baseToken && p.baseToken.address) || (p.mint) || (p.contract) || String(Math.random()),
          name: (p.baseToken && p.baseToken.name) || p.name || p.symbol || 'Unknown',
          symbol: (p.baseToken && p.baseToken.symbol) || p.symbol || '??',
          contract: (p.baseToken && p.baseToken.address) || p.mint || p.contract || null,
          createdAt: createdAt,
          description: (p.info && p.info.description) || p.description || null,
          twitter: twitter,
          telegram: telegram,
          website: website,
          image: image,
          marketCap: Math.round(marketCap || 0),
          volume24h: Math.round(volume24h || 0),
          txCount: txCount || 0,
          holders: p.holders || 0,
          score: Math.min(100, Math.round(scoreBase)),
          opportunity: opportunity,
          isSpam: !!isSpam,
        });
    });

    const filtered = tokens.filter((t) => {
      if (!t.createdAt) return false;
      if (t.createdAt <= since) return false;
      const age = now - t.createdAt;
      return age >= minAgeSec * 1000 && age <= maxAgeSec * 1000;
    });

    return res.json({ tokens: filtered.slice(0, 100), serverTime: now });
  } catch (err) {
    console.error('failed to read tokens.jsonl', err && err.message);
    return res.status(500).json({ tokens: [], serverTime: now });
  }
});

// Upload wallet file (multipart form-data, field name: wallets)
app.post('/api/upload-wallet', lazyUpload('wallets'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'no file uploaded' });
  const dest = path.join(STORAGE, 'wallets-' + Date.now() + path.extname(req.file.originalname || '.txt'));
  fs.rename(req.file.path, dest, (err) => {
    if (err) return res.status(500).json({ error: 'failed to save file' });
    res.json({ ok: true, path: dest, name: path.basename(dest) });
  });
});

// Ingest token data (JSON POST) from pump.fun or DexScreener
app.post('/api/ingest-token', (req, res) => {
  const data = req.body;
  if (!data || !data.symbol) return res.status(400).json({ error: 'missing token symbol' });
  const out = path.join(STORAGE, 'tokens.jsonl');
  const line = JSON.stringify({ receivedAt: Date.now(), source: req.query.source || 'unknown', payload: data });
  fs.appendFile(out, line + '\n', (err) => {
    if (err) return res.status(500).json({ error: 'failed to persist token' });
    res.json({ ok: true });
  });
});

app.post('/internal/ingest', requireInternalSecret, async (req, res) => {
  const { source, items } = req.body || {};
  if (!source || !Array.isArray(items)) {
    return res.status(400).json({ error: 'invalid_payload', message: 'source and items are required' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    let inserted = 0;
    for (const rawItem of items) {
      const item = normalizeJobItem(source, rawItem);
      if (!item.sourceJobId || !item.title || !item.applyUrl) continue;
      const dedupeHash = createDedupeHash(source, item);
      const result = await client.query(
        `INSERT INTO jobs (source, source_job_id, title, company_name, location, remote, description, apply_url, salary_min, salary_max, posted_at, tags, dedupe_hash)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
         ON CONFLICT (dedupe_hash) DO NOTHING`,
        [source, item.sourceJobId, item.title, item.companyName, item.location, item.remote, item.description, item.applyUrl, item.salaryMin, item.salaryMax, item.postedAt, item.tags, dedupeHash]
      );
      inserted += result.rowCount || 0;
    }
    await client.query('COMMIT');
    res.json({ ok: true, source, received: items.length, inserted });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('[internal/ingest] error:', err.message);
    res.status(500).json({ error: 'internal_error', message: 'Failed to ingest jobs.' });
  } finally {
    client.release();
  }
});

// Public ingest endpoint for the X scanner / frontend producers.
// Enforces per-user daily cache quota defined by PUBLIC_SCANNER_DAILY_LIMIT.
app.post('/api/ingest', requireAuth, async (req, res) => {
  const { source, items } = req.body || {};
  if (!source || !Array.isArray(items)) {
    return res.status(400).json({ error: 'invalid_payload', message: 'source and items are required' });
  }

  const limit = Number(process.env.PUBLIC_SCANNER_DAILY_LIMIT) || 5;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Lock the user's counter for today
    const sel = await client.query('SELECT count FROM ingest_counts WHERE user_id = $1 AND day = CURRENT_DATE FOR UPDATE', [req.user.id]);
    const current = sel.rows.length ? Number(sel.rows[0].count || 0) : 0;
    if (current >= limit) {
      await client.query('ROLLBACK');
      return res.status(402).json({ error: 'quota_exceeded', limit });
    }

    let inserted = 0;
    for (const rawItem of items) {
      const item = normalizeJobItem(source, rawItem);
      if (!item.sourceJobId || !item.title || !item.applyUrl) continue;
      const dedupeHash = createDedupeHash(source, item);
      const result = await client.query(
        `INSERT INTO jobs (source, source_job_id, title, company_name, location, remote, description, apply_url, salary_min, salary_max, posted_at, tags, dedupe_hash)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
         ON CONFLICT (dedupe_hash) DO NOTHING`,
        [source, item.sourceJobId, item.title, item.companyName, item.location, item.remote, item.description, item.applyUrl, item.salaryMin, item.salaryMax, item.postedAt, item.tags, dedupeHash]
      );
      if (result.rowCount) {
        inserted += result.rowCount;
      }
      if (current + inserted >= limit) break; // don't allow exceeding today's quota
    }

    if (sel.rows.length) {
      await client.query('UPDATE ingest_counts SET count = count + $1 WHERE user_id = $2 AND day = CURRENT_DATE', [inserted, req.user.id]);
    } else {
      await client.query('INSERT INTO ingest_counts (user_id, day, count) VALUES ($1, CURRENT_DATE, $2)', [req.user.id, inserted]);
    }

    await client.query('COMMIT');
    return res.json({ ok: true, source, received: items.length, inserted, remaining: Math.max(0, limit - current - inserted) });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('[api/ingest] error:', err && err.message);
    return res.status(500).json({ error: 'internal_error', message: 'Failed to ingest jobs.' });
  } finally {
    client.release();
  }
});

function normalizeJobItem(source, raw) {
  const item = raw || {};
  const sourceJobId = String(item.sourceJobId || item.jobId || item.id || '').trim();
  const postedAt = item.postedAt ? new Date(item.postedAt) : null;
  const salaryMin = Number.isFinite(Number(item.salaryMin || item.salary_min)) ? Number(item.salaryMin || item.salary_min) : null;
  const salaryMax = Number.isFinite(Number(item.salaryMax || item.salary_max)) ? Number(item.salaryMax || item.salary_max) : null;
  const tags = Array.isArray(item.tags) ? item.tags.map(String).filter(Boolean) : String(item.tags || '').split(/[,;\n]/).map(s => s.trim()).filter(Boolean);
  const remoteFlag = item.remote === true || String(item.remote || item.remote_only || item.remoteOnly || '').toLowerCase() === 'true';
  return {
    sourceJobId,
    title: String(item.title || item.role || item.position || '').trim() || null,
    companyName: String(item.companyName || item.company || item.employer || item.company_name || '').trim() || null,
    location: String(item.location || item.city || item.region || '').trim() || null,
    remote: remoteFlag,
    description: String(item.description || item.summary || item.body || '').trim() || null,
    applyUrl: String(item.applyUrl || item.apply_url || item.url || item.link || item.postUrl || '').trim() || null,
    salaryMin,
    salaryMax,
    postedAt: Number.isFinite(postedAt && postedAt.getTime()) ? postedAt : null,
    tags: tags.length ? tags : [],
    raw: item,
  };
}

function createDedupeHash(source, item) {
  const hash = crypto.createHash('sha256');
  hash.update(String(source));
  hash.update('\n');
  hash.update(String(item.sourceJobId || ''));
  hash.update('\n');
  hash.update(String(item.applyUrl || ''));
  hash.update('\n');
  hash.update(String(item.title || ''));
  return hash.digest('hex');
}

app.get('/api/jobs', requireAuth, async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    const source = req.query.source ? String(req.query.source).trim() : null;
    const params = [];
    const clauses = ['1=1'];
    if (q) {
      params.push(`%${q}%`);
      clauses.push(`(title ILIKE $${params.length} OR company_name ILIKE $${params.length} OR description ILIKE $${params.length} OR location ILIKE $${params.length})`);
    }
    if (source) {
      params.push(source);
      clauses.push(`source = $${params.length}`);
    }
    params.push(100);
    const sql = `SELECT id, source, source_job_id AS "sourceJobId", title, company_name AS "companyName", location, remote, description, apply_url AS "applyUrl", salary_min AS "salaryMin", salary_max AS "salaryMax", posted_at AS "postedAt", tags, dedupe_hash AS "dedupeHash"
                 FROM jobs WHERE ${clauses.join(' AND ')} ORDER BY posted_at DESC NULLS LAST, created_at DESC LIMIT $${params.length}`;
    const { rows } = await pool.query(sql, params);
    res.json({ ok: true, jobs: rows });
  } catch (err) {
    console.error('[api/jobs] error:', err.message);
    res.status(500).json({ error: 'failed_to_query_jobs' });
  }
});

app.get('/api/jobs/:id', requireAuth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!id) return res.status(400).json({ error: 'invalid_job_id' });
    const { rows } = await pool.query(
      'SELECT id, source, source_job_id AS "sourceJobId", title, company_name AS "companyName", location, remote, description, apply_url AS "applyUrl", salary_min AS "salaryMin", salary_max AS "salaryMax", posted_at AS "postedAt", tags, dedupe_hash AS "dedupeHash" FROM jobs WHERE id = $1',
      [id]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'job_not_found' });
    res.json({ ok: true, job: rows[0] });
  } catch (err) {
    console.error('[api/jobs/:id] error:', err.message);
    res.status(500).json({ error: 'failed_to_query_job' });
  }
});

app.get('/api/saved-searches', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT id, name, keywords, location, remote_only AS "remoteOnly", created_at AS "createdAt" FROM saved_searches WHERE user_id = $1 ORDER BY created_at DESC',
      [req.user.id]
    );
    res.json({ ok: true, savedSearches: rows });
  } catch (err) {
    console.error('[api/saved-searches] error:', err.message);
    res.status(500).json({ error: 'failed_to_load_saved_searches' });
  }
});

app.post('/api/saved-searches', requireAuth, async (req, res) => {
  try {
    const { name, keywords, location, remoteOnly } = req.body || {};
    if (!name || !keywords) return res.status(400).json({ error: 'missing_fields' });
    const { rows } = await pool.query(
      `INSERT INTO saved_searches (user_id, name, keywords, location, remote_only)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, name, keywords, location, remote_only AS "remoteOnly", created_at AS "createdAt"`,
      [req.user.id, String(name).trim(), String(keywords).trim(), location ? String(location).trim() : null, !!remoteOnly]
    );
    res.json({ ok: true, savedSearch: rows[0] });
  } catch (err) {
    console.error('[api/saved-searches POST] error:', err.message);
    res.status(500).json({ error: 'failed_to_save_search' });
  }
});

app.put('/api/saved-searches/:id', requireAuth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const { name, keywords, location, remoteOnly } = req.body || {};
    if (!id || !name || !keywords) return res.status(400).json({ error: 'missing_fields' });
    const { rowCount } = await pool.query(
      `UPDATE saved_searches
       SET name = $1, keywords = $2, location = $3, remote_only = $4
       WHERE id = $5 AND user_id = $6`,
      [String(name).trim(), String(keywords).trim(), location ? String(location).trim() : null, !!remoteOnly, id, req.user.id]
    );
    if (!rowCount) return res.status(404).json({ error: 'saved_search_not_found' });
    res.json({ ok: true });
  } catch (err) {
    console.error('[api/saved-searches PUT] error:', err.message);
    res.status(500).json({ error: 'failed_to_update_saved_search' });
  }
});

app.delete('/api/saved-searches/:id', requireAuth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!id) return res.status(400).json({ error: 'invalid_id' });
    const { rowCount } = await pool.query('DELETE FROM saved_searches WHERE id = $1 AND user_id = $2', [id, req.user.id]);
    if (!rowCount) return res.status(404).json({ error: 'saved_search_not_found' });
    res.json({ ok: true });
  } catch (err) {
    console.error('[api/saved-searches DELETE] error:', err.message);
    res.status(500).json({ error: 'failed_to_delete_saved_search' });
  }
});

app.get('/api/saved-jobs', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT sj.id, sj.job_id AS "jobId", j.source, j.source_job_id AS "sourceJobId",
              j.title, j.company_name AS "companyName", j.location, j.apply_url AS "applyUrl", j.posted_at AS "postedAt"
       FROM saved_jobs sj
       JOIN jobs j ON j.id = sj.job_id
       WHERE sj.user_id = $1
       ORDER BY sj.created_at DESC`,
      [req.user.id]
    );
    res.json({ ok: true, savedJobs: rows });
  } catch (err) {
    console.error('[api/saved-jobs] error:', err.message);
    res.status(500).json({ error: 'failed_to_load_saved_jobs' });
  }
});

app.post('/api/saved-jobs', requireAuth, async (req, res) => {
  try {
    const jobId = Number(req.body.jobId);
    if (!jobId) return res.status(400).json({ error: 'invalid_job_id' });
    const { rowCount } = await pool.query(
      `INSERT INTO saved_jobs (user_id, job_id)
       VALUES ($1, $2)
       ON CONFLICT (user_id, job_id) DO NOTHING`,
      [req.user.id, jobId]
    );
    res.json({ ok: true, saved: rowCount > 0 });
  } catch (err) {
    console.error('[api/saved-jobs POST] error:', err.message);
    res.status(500).json({ error: 'failed_to_save_job' });
  }
});

app.delete('/api/saved-jobs/:id', requireAuth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!id) return res.status(400).json({ error: 'invalid_id' });
    const { rowCount } = await pool.query('DELETE FROM saved_jobs WHERE id = $1 AND user_id = $2', [id, req.user.id]);
    if (!rowCount) return res.status(404).json({ error: 'saved_job_not_found' });
    res.json({ ok: true });
  } catch (err) {
    console.error('[api/saved-jobs DELETE] error:', err.message);
    res.status(500).json({ error: 'failed_to_delete_saved_job' });
  }
});

app.post('/api/push/subscribe', requireAuth, async (req, res) => {
  try {
    const { endpoint, p256dh, auth } = req.body || {};
    if (!endpoint || !p256dh || !auth) {
      return res.status(400).json({ error: 'invalid_subscription' });
    }
    await pool.query(
      `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth)
       VALUES ($1, $2, $3, $4)`,
      [req.user.id, String(endpoint).trim(), String(p256dh).trim(), String(auth).trim()]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error('[api/push/subscribe] error:', err.message);
    res.status(500).json({ error: 'failed_to_subscribe_push' });
  }
});


// Internal pipeline: upstream fetch + normalize + enrich + annotate.
// Returns the full payload (pre-pagination). Errors thrown here are caught by
// the route wrapper, which decides between propagating or serving stale cache.
// opts.pumpSort lets the scanner pull pump.fun by usd_market_cap instead of
// the dashboard's default created_timestamp — see scanAndPost().
async function _runFetchAndIngest(source, q, opts = {}) {
  let fetched = null;
  if (source === 'dex') {
    let rawPairs = [];

    if (q && q !== 'new' && q !== '') {
      // Custom query: use search API directly
      if (dexBreakerOpen()) {
        const err = new Error('DexScreener breaker open');
        err.breakerOpen = true;
        throw err;
      }
      const url = `https://api.dexscreener.com/latest/dex/search?q=${encodeURIComponent(q)}`;
      console.log('Fetching from DexScreener search:', url);
      const r = await fetch(url, { timeout: 15000, headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' } });
      noteDexResponse(r.status);
      const text = await r.text();
      try {
        const data = JSON.parse(text);
        rawPairs = Array.isArray(data.pairs) ? data.pairs : [];
      } catch (parseErr) {
        console.error('DexScreener search returned invalid JSON:', text.slice(0, 400));
        throw new Error(`DexScreener search failed: ${parseErr.message}`);
      }
    } else {
      // No query: token-profiles → tokens lookup. Both gated by the breaker.
      if (!dexBreakerOpen()) {
        try {
          console.log('Fetching latest token profiles from DexScreener...');
          const profilesRes = await fetch('https://api.dexscreener.com/token-profiles/latest/v1', {
            timeout: 15000,
            headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' }
          });
          noteDexResponse(profilesRes.status);
          if (profilesRes.ok) {
            const profiles = await profilesRes.json();
            const tokenAddresses = Array.isArray(profiles)
              ? profiles.slice(0, 30).map(p => p.tokenAddress).filter(Boolean)
              : [];
            console.log('Got', tokenAddresses.length, 'addresses from token profiles');
            if (tokenAddresses.length > 0 && !dexBreakerOpen()) {
              const tokensUrl = `https://api.dexscreener.com/latest/dex/tokens/${tokenAddresses.join(',')}`;
              const tokensRes = await fetch(tokensUrl, { timeout: 15000, headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' } });
              noteDexResponse(tokensRes.status);
              if (tokensRes.ok) {
                const tokensData = await tokensRes.json();
                rawPairs = Array.isArray(tokensData.pairs) ? tokensData.pairs : [];
                console.log('Got', rawPairs.length, 'pairs from token profiles lookup');
              }
            }
          } else {
            console.warn('Token profiles endpoint returned', profilesRes.status, '- will try single-query fallback');
          }
        } catch (profilesErr) {
          console.warn('Token profiles fetch failed:', profilesErr.message, '- will try single-query fallback');
        }
      } else {
        console.warn('[dex breaker] skipping token-profiles fetch');
      }

      // Single-query fallback (only one — multi-query storm against the same
      // rate-limited host was making 429s worse). If this still returns
      // nothing and we have a stale cache, the route wrapper serves stale.
      if (rawPairs.length === 0 && !dexBreakerOpen()) {
        try {
          const r = await fetch('https://api.dexscreener.com/latest/dex/search?q=solana', {
            timeout: 10000,
            headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' }
          });
          noteDexResponse(r.status);
          if (r.ok) {
            const data = await r.json();
            if (Array.isArray(data.pairs)) rawPairs = data.pairs;
          }
          console.log('Single-query fallback got', rawPairs.length, 'pairs');
        } catch (e) {
          console.warn('Single-query fallback failed:', e.message);
        }
      }
    }

    // Deduplicate by pair address and sort newest first
    const seenIds = new Set();
    const deduped = rawPairs.filter(p => {
      if (!p) return false;
      const id = (p.pairAddress || (p.baseToken && p.baseToken.address) || '').toString().toLowerCase();
      if (!id || seenIds.has(id)) return false;
      seenIds.add(id);
      return true;
    }).sort((a, b) => (b.pairCreatedAt || 0) - (a.pairCreatedAt || 0));

    fetched = { pairs: deduped.slice(0, 200) };
    console.log('DexScreener pairs obtained:', fetched.pairs.length);
  } else if (source === 'pump') {
    // Pump.fun: Fetch tokens and enrich with DexScreener data
    console.log('Fetching from Pump.fun via api-server...');

    // Step 1: Get tokens from Pump.fun. Default sort is created_timestamp
    // (dashboard wants fresh launches). Scanner passes pumpSort='market_cap'
    // to get high-MC momentum plays — fresh tokens almost never clear our
    // $5k MC gate so calling them is just noise.
    //
    // NB: the sort PARAM is `market_cap` (Pump.fun returns 400 for
    // `usd_market_cap` even though that's the field on the coin object).
    // Valid values per Pump.fun frontend-api-v3: created_timestamp,
    // last_trade_timestamp, market_cap, reply_count.
    const validSorts = ['created_timestamp', 'last_trade_timestamp', 'market_cap', 'reply_count'];
    async function fetchPumpList(sort) {
      const url = `https://frontend-api-v3.pump.fun/coins?offset=0&limit=50&sort=${sort}&order=DESC&includeNsfw=false&_=${Date.now()}`;
      console.log('Fetching from Pump.fun:', url);
      const r = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'application/json', 'Cache-Control': 'no-cache' },
        timeout: 15000,
      });
      return r;
    }
    const requestedSort = validSorts.includes(opts.pumpSort) ? opts.pumpSort : 'created_timestamp';
    let r = await fetchPumpList(requestedSort);
    // Pump.fun occasionally 400s on non-default sorts (rotating restrictions).
    // Don't kill the whole scanner — fall back to created_timestamp so we still
    // get tokens, just with the dashboard's default ordering for one cycle.
    if (!r.ok && requestedSort !== 'created_timestamp') {
      console.warn(`[pump] sort=${requestedSort} returned ${r.status}, retrying with created_timestamp`);
      r = await fetchPumpList('created_timestamp');
    }

    if (!r.ok) {
      throw new Error(`Pump.fun API returned status ${r.status}`);
    }

    const coins = await r.json();
    console.log('Pump.fun response received:', Array.isArray(coins) ? coins.length : 0, 'coins');

    if (!Array.isArray(coins) || coins.length === 0) {
      const err = new Error('Pump.fun API returned no tokens. Try again in a moment.');
      err.statusCode = 404;
      throw err;
    }

    // Step 2: Get token addresses for DexScreener lookup. Enrich ALL coins
    // (was: first 30 only). DexScreener's tokens endpoint accepts up to 30
    // CAs per call, so we batch. Reason the scanner is the consumer here:
    // even tokens ranked 30-50 by the Pump.fun firehose can be top-MC plays
    // when we sort by last_trade_timestamp — leaving them un-enriched made
    // the AI see $0 liq + ∞ BSR and reject everything as a honeypot.
    const enrichables = coins.filter(c => !c.is_banned && c.mint);
    const tokenAddresses = enrichables.map(c => c.mint);

    console.log('Looking up', tokenAddresses.length, 'tokens on DexScreener for real-time data...');

    // Step 3: Fetch real-time data from DexScreener in batches of 30 (gated by breaker)
    let dexData = {};
    if (tokenAddresses.length > 0 && !dexBreakerOpen()) {
      try {
        const batches = [];
        for (let i = 0; i < tokenAddresses.length; i += 30) {
          batches.push(tokenAddresses.slice(i, i + 30));
        }
        for (const batch of batches) {
          const dexUrl = `https://api.dexscreener.com/latest/dex/tokens/${batch.join(',')}`;
          const dexRes = await fetch(dexUrl, { timeout: 10000 });
          noteDexResponse(dexRes.status);
          if (!dexRes.ok) continue;
          const dexJson = await dexRes.json();
          if (!dexJson.pairs || !Array.isArray(dexJson.pairs)) continue;
          // Multiple pairs may exist per token — pick the highest-liquidity one.
          for (const pair of dexJson.pairs) {
            const addr = pair.baseToken?.address;
            if (!addr) continue;
            const liq = Number(pair.liquidity?.usd || 0);
            const existing = dexData[addr];
            const existingLiq = Number(existing?.liquidity?.usd || 0);
            if (!existing || liq > existingLiq) dexData[addr] = pair;
          }
        }
        console.log('Got DexScreener data for', Object.keys(dexData).length, 'of', tokenAddresses.length, 'tokens');
      } catch (dexErr) {
        console.warn('DexScreener lookup failed (non-critical):', dexErr.message);
      }
    } else if (dexBreakerOpen()) {
      console.warn('[dex breaker] skipping pump DexScreener enrichment');
    }

    // Step 4: Map Pump.fun coins with DexScreener data
    fetched = { pairs: coins
      .filter(c => !c.is_banned)
      .map(c => {
        const dexPair = dexData[c.mint];

        return {
          baseToken: {
            address: c.mint,
            name: c.name || 'Unknown',
            symbol: c.symbol || '?'
          },
          pairAddress: c.mint,
          chainId: 'solana',
          // pump.fun returns created_timestamp in ms. Defensive: anything
          // small enough to be Unix seconds gets promoted.
          pairCreatedAt: (() => {
            const ts = Number(c.created_timestamp);
            if (!Number.isFinite(ts) || ts <= 0) return null;
            return ts < 1e11 ? ts * 1000 : ts;
          })(),

          info: {
            imageUrl: c.image_uri || (dexPair && dexPair.info && dexPair.info.imageUrl) || null,
            description: c.description || null,
            socials: [
              c.twitter ? { type: 'twitter', url: c.twitter } : null,
              c.telegram ? { type: 'telegram', url: c.telegram } : null
            ].filter(Boolean),
            websites: c.website ? [{ url: c.website }] : []
          },

          priceUsd: dexPair?.priceUsd || null,
          volume24h: dexPair?.volume?.h24 || 0,
          liquidityUsd: dexPair?.liquidity?.usd || 0,
          fdv: dexPair?.fdv || c.usd_market_cap || c.market_cap || 0,

          // CRITICAL: never synthesize fake txn counts (was using reply_count as
          // "buys" with sells:0 — that's a textbook honeypot pattern and triggered
          // the rug-risk engine to score every pre-grad pump.fun token at 100/100).
          // When DexScreener hasn't indexed yet, leave txns null and let the AI
          // / rug-risk engine treat the data as MISSING, not as a honeypot.
          txns: dexPair?.txns || null,
          // Surface DEX-indexed price changes when we have them.
          priceChange: dexPair?.priceChange || null,

          _pumpfun: c,
          _hasDexData: !!dexPair
        };
      })
    };

    console.log('Mapped', fetched.pairs.length, 'Pump.fun tokens');
    console.log('Tokens with real-time data:', fetched.pairs.filter(p => p._hasDexData).length);
  } else {
    const err = new Error('unknown source');
    err.statusCode = 400;
    throw err;
  }

  // Normalize and ingest items where possible
  let items = [];
  if (fetched) {
    if (source === 'dex') {
      const arr = Array.isArray(fetched) ? fetched : (Array.isArray(fetched.pairs) ? fetched.pairs : (Array.isArray(fetched.results) ? fetched.results : []));
      items = arr.map(p => {
        const info = p.info || {};
        const socials = info.socials || [];
        const websites = info.websites || [];
        const twitterLink = socials.find(s => s.type && s.type.toLowerCase().includes('twitter'));
        const telegramLink = socials.find(s => s.type && s.type.toLowerCase().includes('telegram'));
        const websiteLink = websites.length > 0 ? websites[0] : (info.website || null);

        return {
          symbol: p.baseToken && p.baseToken.symbol || p.baseToken && p.baseToken.name || p.tokenSymbol || null,
          name: p.baseToken && p.baseToken.name || p.tokenName || null,
          baseSymbol: p.baseToken && p.baseToken.symbol || null,
          quoteSymbol: p.quoteToken && p.quoteToken.symbol || null,
          pairAddress: p.pairAddress || (p.pair && p.pair.address) || null,
          baseTokenAddress: p.baseToken && p.baseToken.address || null,
          chainId: p.chainId || p.chain || null,
          priceUsd: p.priceUsd || p.priceNative || null,
          volume24h: (p.volume && p.volume.h24) || p.volume24h || null,
          liquidityUsd: (p.liquidity && (p.liquidity.usd || p.liquidityUsd)) || p.liquidityUsd || null,
          fdv: p.fdv || p.marketCap || null,
          pairCreatedAt: p.pairCreatedAt || null,
          txns: p.txns || null,
          imageUrl: info.imageUrl || (p.baseToken && p.baseToken.image) || null,
          twitter: twitterLink ? twitterLink.url : null,
          telegram: telegramLink ? telegramLink.url : null,
          website: typeof websiteLink === 'string' ? websiteLink : (websiteLink && websiteLink.url) || null,
          description: info.description || null,
          raw: p
        };
      }).filter(x => x && x.symbol);
      items = items.filter(item => Number(item.fdv || 0) >= 10000);
    } else if (source === 'pump') {
      const arr = Array.isArray(fetched.pairs) ? fetched.pairs : [];
      items = arr.map(p => {
        const info = p.info || {};
        const socials = info.socials || [];
        const websites = info.websites || [];
        const twitterLink = socials.find(s => s.type && s.type.toLowerCase().includes('twitter'));
        const telegramLink = socials.find(s => s.type && s.type.toLowerCase().includes('telegram'));
        const websiteLink = websites.length > 0 ? websites[0] : null;
        const pump = p._pumpfun || {};
        return {
          symbol: (p.baseToken && p.baseToken.symbol) || p.symbol || '?',
          name: (p.baseToken && p.baseToken.name) || p.name || 'Unknown',
          baseSymbol: (p.baseToken && p.baseToken.symbol) || null,
          quoteSymbol: null,
          pairAddress: p.pairAddress || null,
          baseTokenAddress: (p.baseToken && p.baseToken.address) || p.pairAddress || null,
          chainId: p.chainId || 'solana',
          priceUsd: p.priceUsd || null,
          volume24h: p.volume24h || 0,
          liquidityUsd: p.liquidityUsd || 0,
          fdv: p.fdv || 0,
          pairCreatedAt: p.pairCreatedAt || null,
          txns: p.txns || null,
          priceChange: p.priceChange || null,
          // Pump.fun bonding-curve metadata the prompt + rug-risk read directly.
          replyCount: Number(pump.reply_count || 0),
          isGraduated: !!pump.complete,
          // Pre-grad tokens have no DEX data yet; this flag tells the prompt
          // builder + downstream filters whether they should believe $0 liq.
          hasDexData: !!p._hasDexData,
          imageUrl: info.imageUrl || null,
          twitter: twitterLink ? twitterLink.url : null,
          telegram: telegramLink ? telegramLink.url : null,
          website: typeof websiteLink === 'string' ? websiteLink : (websiteLink && websiteLink.url) || null,
          description: info.description || null,
          raw: p
        };
      }).filter(x => x && x.symbol);
    } else if (Array.isArray(fetched)) items = fetched;
    else if (Array.isArray(fetched.pairs)) items = fetched.pairs;
    else if (Array.isArray(fetched.results)) items = fetched.results;
    else if (Array.isArray(fetched.tokens)) items = fetched.tokens;
    else items = [fetched];
  }

  const out = path.join(STORAGE, 'tokens.jsonl');
  let ingested = 0;
  const mappedItems = [];
  for (const it of items) {
    if (it && it.symbol) {
      mappedItems.push(it);
      const line = JSON.stringify({ receivedAt: Date.now(), source, payload: it });
      fs.appendFileSync(out, line + '\n');
      ingested++;
    }
  }

  console.log('Mapped', mappedItems.length, 'items for preview');

  // Pump.fun-only signals: name collisions + first-activity transitions.
  let collisionCount = 0;
  let justActivatedCount = 0;
  if (source === 'pump') {
    const nameKeyCount = new Map();
    for (const it of mappedItems) {
      const key = `${String(it.name || '').toLowerCase()}|${String(it.symbol || '').toLowerCase()}`;
      nameKeyCount.set(key, (nameKeyCount.get(key) || 0) + 1);
    }
    for (const it of mappedItems) {
      const key = `${String(it.name || '').toLowerCase()}|${String(it.symbol || '').toLowerCase()}`;
      const n = nameKeyCount.get(key) || 1;
      if (n > 1 && key !== '|') {
        it.isNameCollision = true;
        it.collisionCount = n;
        collisionCount++;
      }
      const mint = it.baseTokenAddress || it.pairAddress;
      const buys = (it.txns && it.txns.h24 && it.txns.h24.buys) || 0;
      const sells = (it.txns && it.txns.h24 && it.txns.h24.sells) || 0;
      const cur = Number(buys) + Number(sells);
      if (mint) {
        const prev = pumpPrevTxs.get(mint);
        if (prev === 0 && cur > 0) {
          it.justActivated = true;
          justActivatedCount++;
        }
        pumpPrevTxs.set(mint, cur);
      }
    }
    if (pumpPrevTxs.size > PUMP_PREV_MAX) {
      const keys = Array.from(pumpPrevTxs.keys()).slice(0, pumpPrevTxs.size - PUMP_PREV_MAX);
      for (const k of keys) pumpPrevTxs.delete(k);
    }
  }

  // Enrich the top 20 tokens (was 30) in batches of 3 (was 5). With the
  // per-mint Rugcheck cache most calls become hits after the first cycle, but
  // this caps the worst-case burst when all mints are new.
  const itemsToEnrich = mappedItems.slice(0, 20);
  const enrichedItems = [];
  for (let i = 0; i < itemsToEnrich.length; i += 3) {
    const batch = itemsToEnrich.slice(i, i + 3);
    const results = await Promise.all(batch.map(item => enrichToken(item)));
    enrichedItems.push(...results);
  }
  const remaining = mappedItems.slice(20);
  const allItems = [...enrichedItems, ...remaining];

  const annotatedItems = allItems.map((item) => annotateToken(item));
  if (source === 'pump') {
    const tooNewCount = annotatedItems.filter(p => p && p.convictionLevel === 'TOO_NEW').length;
    console.log(
      `[pump] cycle: total=${annotatedItems.length} `
      + `tooNew=${tooNewCount} `
      + `justActivated=${justActivatedCount} `
      + `collisions=${collisionCount}`
    );
  }

  return { ok: true, source, fetchedCount: items.length, ingested, items: annotatedItems };
}

// Fetch latest tokens from external sources and ingest into storage.
// Wraps the upstream pipeline in (1) a 20s response cache, (2) single-flight
// coalescing so concurrent polls share one upstream cycle, and (3) a 5min
// "stale" fallback that serves the last-good response when upstream errors or
// returns empty (the DexScreener-rate-limited case). Without these, two
// dashboard tabs are enough to trigger 429 cascades.
app.get('/api/fetch-and-ingest', async (req, res) => {
  const source = req.query.source;
  const q = req.query.q || '';
  if (!source) return res.status(400).json({ error: 'missing source' });
  const preview = req.query.preview === '1' || req.query.preview === 'true';
  const previewLimit = parseInt(req.query.limit || '20', 10) || 20;

  const cacheKey = `${source}|${q || '_'}`;
  const now = Date.now();

  const buildResp = (payload, extra = {}) => {
    const out = {
      ok: payload.ok,
      source: payload.source,
      fetchedCount: payload.fetchedCount,
      ingested: payload.ingested,
      ...extra,
    };
    if (preview) {
      out.items = Array.isArray(payload.items) ? payload.items.slice(0, previewLimit) : [];
    }
    return out;
  };

  const cached = ingestCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    console.log(`[ingest cache hit] ${cacheKey} age=${((now - cached.cachedAt) / 1000).toFixed(1)}s`);
    return res.json(buildResp(cached.payload));
  }

  if (ingestInflight.has(cacheKey)) {
    try {
      const payload = await ingestInflight.get(cacheKey);
      return res.json(buildResp(payload));
    } catch (err) {
      // fall through to error/stale handling below
    }
  }

  const promise = _runFetchAndIngest(source, q);
  ingestInflight.set(cacheKey, promise);

  try {
    const payload = await promise;
    const empty = !payload || !Array.isArray(payload.items) || payload.items.length === 0;
    if (empty && cached && cached.cachedAt > now - INGEST_STALE_MS) {
      console.warn(`[ingest stale on empty] ${cacheKey} lastGood=${((now - cached.cachedAt) / 1000).toFixed(0)}s ago`);
      return res.json(buildResp(cached.payload, { stale: true }));
    }
    ingestCache.set(cacheKey, { payload, expiresAt: Date.now() + INGEST_TTL_MS, cachedAt: Date.now() });
    if (preview) console.log('Returning', Math.min(payload.items.length, previewLimit), 'items in preview');
    return res.json(buildResp(payload));
  } catch (err) {
    if (cached && cached.cachedAt > now - INGEST_STALE_MS) {
      console.warn(`[ingest stale on error] ${cacheKey}: ${err.message}`);
      return res.json(buildResp(cached.payload, { stale: true }));
    }
    console.error('fetch-and-ingest error', err && err.message);
    const status = err && err.statusCode ? err.statusCode : 500;
    return res.status(status).json({ error: err.message || 'failed to fetch or ingest', details: err && err.message });
  } finally {
    ingestInflight.delete(cacheKey);
  }
});

// ── Token lookup by CA (used by the dashboard search bar) ───────────────────
app.get('/api/token-lookup', async (req, res) => {
  const raw = (req.query.ca || '').trim();
  if (!raw) return res.status(400).json({ error: 'missing ca' });

  const ca = extractContractAddress(raw);
  if (!ca) return res.status(400).json({ error: 'invalid ca format' });

  try {
    const url = `https://api.dexscreener.com/latest/dex/tokens/${ca.address}`;
    const r = await fetch(url, {
      timeout: 15000,
      headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' }
    });
    if (!r.ok) {
      return res.status(502).json({ error: 'dexscreener lookup failed', status: r.status });
    }
    const data = await r.json();
    const pairs = Array.isArray(data.pairs) ? data.pairs : [];
    if (pairs.length === 0) {
      return res.json({ ok: true, found: false, address: ca.address });
    }

    pairs.sort((a, b) => Number(b.liquidity?.usd || 0) - Number(a.liquidity?.usd || 0));
    const token = normalizeDexPair(pairs[0]);
    const enriched = await enrichToken(token);
    const item = annotateToken(enriched);

    return res.json({ ok: true, found: true, item });
  } catch (err) {
    console.error('token-lookup error', err && err.message);
    return res.status(500).json({ error: 'lookup failed', details: err && err.message });
  }
});

// ── X Job Scanner (Jobber Mode) ──────────────────────────────────────────────
const JOBBER_DEFAULT_HASHTAGS = [
  '#solana',
  '#memecoin',
  '#crypto',
  '#pumpfun',
  '#BNB',
  '#memecoins',
];
const JOBBER_DEFAULT_KEYWORDS = [
  "hiring",
  "community manager",
  "Let's collaborate",
];
// Combine into a single ordered list used for display / cache key
const JOBBER_DEFAULT_TAGS = [...JOBBER_DEFAULT_HASHTAGS, ...JOBBER_DEFAULT_KEYWORDS];
// 5 minute cache — RapidAPI is fast and reliable so we can refresh
// more often without worrying about rate-limit damage.
const X_SCAN_TTL_MS = 5 * 60 * 1000;

// X scraping now uses RapidAPI (twitter-api45) via fetch() — pure Node.js,
// no Python child process. The old x_scraper.py and requirements.txt are
// no longer used and can be deleted from the repo.
const RAPIDAPI_HOST = 'twitter-api45.p.rapidapi.com';
const RAPIDAPI_INTER_QUERY_MS = 1000;

// twitter-api45 returns tweets under `data.timeline`. Field names are
// mostly flat snake_case (tweet_id, text, created_at, screen_name, ...).
// User fields can live flat on the tweet, nested under `user`/`author`,
// or under a `user_info` sibling — we try them all.
function pickUser(t) {
  if (!t || typeof t !== 'object') return {};
  // Merge candidates so any single field found in any of them wins.
  // Order matters: later sources only fill gaps from earlier ones.
  const candidates = [
    t.user_info,
    t.author,
    t.user,
    t,
  ].filter(c => c && typeof c === 'object');
  const merged = {};
  for (const c of candidates) {
    for (const k of Object.keys(c)) {
      if (merged[k] === undefined || merged[k] === null || merged[k] === '') {
        merged[k] = c[k];
      }
    }
  }
  return merged;
}

// Normalize twitter-api45's avatar URL. The API often returns the 48x48
// "_normal" variant; upscale to 400x400 so cards look sharp.
function upscaleAvatar(url) {
  if (!url || typeof url !== 'string') return '';
  return url.replace(/_normal(\.(jpe?g|png|gif|webp))(\?|$)/i, '_400x400$1$3');
}

let _xScanShapeLogged = false;

function normalizeRapidTweet(t) {
  if (!t || typeof t !== 'object') return null;
  const u = pickUser(t);
  const handle = String(u.screen_name || u.username || t.screen_name || '').replace(/^@/, '');
  if (!handle) return null;
  const id = String(t.tweet_id || t.id_str || t.id || '');
  if (!id) return null;

  const text = t.text || t.full_text || '';
  const hashtags = text.match(/#[A-Za-z0-9_]+/g) || [];

  const rawAvatar =
    u.profile_image_url_https ||
    u.profile_image_url ||
    u.profile_image ||
    u.avatar ||
    u.image ||
    u.profile_pic ||
    u.profile_picture ||
    t.profile_image ||
    t.avatar ||
    '';

  if (!_xScanShapeLogged && !rawAvatar) {
    _xScanShapeLogged = true;
    console.warn('[x-scan] no avatar found — top-level tweet keys:', Object.keys(t).join(','));
    console.warn('[x-scan] merged user keys:', Object.keys(u).join(','));
  }

  return {
    id,
    handle,
    displayName: u.name || u.display_name || handle,
    avatar: upscaleAvatar(rawAvatar),
    text,
    postedAt: t.created_at || null,
    url: `https://x.com/${handle}/status/${id}`,
    hashtags,
    dmOpen: null,
    profileFollowers: u.followers_count ?? u.followers ?? null,
    profileBio: u.description || u.bio || '',
  };
}

// Sequentially fan out search terms to RapidAPI twitter-api45 and return
// deduped, sorted, normalized tweet items. Throws if RAPIDAPI_KEY is
// missing; per-term fetch errors are logged and skipped, never thrown.
async function rapidApiSearch(terms) {
  const key = process.env.RAPIDAPI_KEY;
  if (!key) {
    throw new Error('RAPIDAPI_KEY env var not set');
  }
  const seen = new Set();
  const out = [];

  for (let i = 0; i < terms.length; i++) {
    if (i > 0) await new Promise(r => setTimeout(r, RAPIDAPI_INTER_QUERY_MS));
    const term = terms[i];
    const url = `https://${RAPIDAPI_HOST}/search.php?query=${encodeURIComponent(term)}&search_type=Latest`;
    try {
      const r = await fetch(url, {
        headers: {
          'X-RapidAPI-Key': key,
          'X-RapidAPI-Host': RAPIDAPI_HOST,
        },
        timeout: 15000,
      });
      if (!r.ok) {
        console.warn(`[x-scan] rapidapi ${r.status} for ${term}`);
        continue;
      }
      const data = await r.json();
      const tweets = Array.isArray(data.timeline) ? data.timeline
        : Array.isArray(data.tweets) ? data.tweets
        : Array.isArray(data) ? data
        : [];
      let added = 0;
      for (const t of tweets) {
        const n = normalizeRapidTweet(t);
        if (!n || seen.has(n.id)) continue;
        seen.add(n.id);
        out.push(n);
        added += 1;
      }
      console.log(`[x-scan] '${term}': raw=${tweets.length} added=${added}`);
    } catch (err) {
      console.warn(`[x-scan] fetch failed for '${term}':`, err.message);
    }
  }

  out.sort((a, b) => {
    const ta = a.postedAt ? Date.parse(a.postedAt) : 0;
    const tb = b.postedAt ? Date.parse(b.postedAt) : 0;
    return tb - ta;
  });
  return out;
}

// Fetch a single user's profile + recent timeline from twitter-api45.
// Used by jobber chat so the AI can give a real read on handles the user
// mentions but that aren't in the dashboard's visible posts. 10-min cache.
async function rapidApiUserLookup(handle) {
  const apiKey = process.env.RAPIDAPI_KEY;
  if (!apiKey) return null;
  const clean = String(handle || '').replace(/^@/, '').trim();
  if (!clean || !/^[A-Za-z0-9_]{1,15}$/.test(clean)) return null;

  const cached = cacheGet(handleLookupCache, clean.toLowerCase());
  if (cached) return cached;

  try {
    const url = `https://${RAPIDAPI_HOST}/screenname.php?screenname=${encodeURIComponent(clean)}`;
    const r = await fetch(url, {
      method: 'GET',
      headers: {
        'X-RapidAPI-Key': apiKey,
        'X-RapidAPI-Host': RAPIDAPI_HOST,
      },
      timeout: 12000,
    });
    if (!r.ok) {
      console.warn(`[handle-lookup] @${clean} returned ${r.status}`);
      return null;
    }
    const data = await r.json();
    if (!data || typeof data !== 'object') return null;
    if (data.status === 'error' || data.error) {
      console.warn(`[handle-lookup] @${clean} api error:`, data.error || data.message);
      return null;
    }

    const profile = {
      handle: data.screen_name || data.username || clean,
      displayName: data.name || data.display_name || clean,
      bio: String(data.desc || data.description || '').slice(0, 300),
      followers: Number(data.sub_count || data.followers_count || data.followers || 0),
      following: Number(data.friends || data.friends_count || data.following || 0),
      verified: !!(data.blue_verified || data.verified),
      createdAt: data.created_at || null,
      avatar: upscaleAvatar(data.avatar || data.profile_image_url_https || ''),
    };

    const timelineRaw = Array.isArray(data.timeline) ? data.timeline
      : Array.isArray(data.tweets) ? data.tweets
      : [];
    const recentTweets = timelineRaw.slice(0, 5).map(t => ({
      text: String(t.text || t.full_text || '').replace(/\s+/g, ' ').slice(0, 240),
      postedAt: t.created_at || null,
    })).filter(t => t.text);

    const result = { profile, recentTweets };
    cacheSet(handleLookupCache, clean.toLowerCase(), result, HANDLE_LOOKUP_TTL_MS);
    return result;
  } catch (err) {
    console.warn(`[handle-lookup] @${clean} failed:`, err && err.message);
    return null;
  }
}

// ── Token narrative enrichment (deep-analysis popup only) ───────────────────
// Pulls the REAL lore for a memecoin from X so the AI's NARRATIVE section can
// quote actual bio text, recent dev tweets, and KOL pickups instead of
// guessing from the ticker. Used by the /api/ai contract-address path only —
// the trending-query path scans 6 tokens at a time and lore-fetching there
// would burn 18+ RapidAPI calls per request.
function extractTwitterHandle(twitterUrl) {
  if (!twitterUrl || typeof twitterUrl !== 'string') return null;
  // Accept twitter.com/handle, x.com/handle, with or without protocol/@,
  // trailing slash, query params. Reject 'i', 'status', etc. path prefixes.
  const m = twitterUrl.match(/(?:twitter\.com|x\.com)\/([A-Za-z0-9_]{1,15})(?:[\/?#]|$)/i);
  if (!m) return null;
  const handle = m[1];
  if (/^(i|home|search|explore|status|intent|share)$/i.test(handle)) return null;
  return handle;
}

function shortCa(address) {
  if (!address || typeof address !== 'string' || address.length < 12) return null;
  return `${address.slice(0, 6)}...${address.slice(-4)}`;
}

async function enrichTokenNarrative(token) {
  if (!process.env.RAPIDAPI_KEY) return {};

  const handle = extractTwitterHandle(token.twitter);
  const symbol = (token.symbol || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 12);
  const ca = token.contract || token.baseTokenAddress || null;

  const tasks = [];
  // Project profile + timeline
  tasks.push(handle ? rapidApiUserLookup(handle) : Promise.resolve(null));
  // Community/KOL mentions of $SYMBOL
  tasks.push(symbol ? rapidApiSearch([`$${symbol}`]) : Promise.resolve([]));
  // CA-anchored alpha drops — full + short form. Many degens post the
  // shortened form (e.g. 7xKXt...pump) so we search both.
  const caTerms = [];
  if (ca) {
    caTerms.push(ca);
    const sc = shortCa(ca);
    if (sc) caTerms.push(sc);
  }
  tasks.push(caTerms.length ? rapidApiSearch(caTerms) : Promise.resolve([]));

  const results = await Promise.allSettled(tasks);
  const projectData    = results[0].status === 'fulfilled' ? results[0].value : null;
  const symbolMentions = results[1].status === 'fulfilled' ? (results[1].value || []) : [];
  const caMentionsRaw  = results[2].status === 'fulfilled' ? (results[2].value || []) : [];

  const projectHandleLower = (projectData && projectData.profile && projectData.profile.handle || '').toLowerCase();
  const dropProjectSelfMentions = (arr) => arr.filter(t => String(t.handle || '').toLowerCase() !== projectHandleLower);

  const trim = (s, n = 200) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);

  const out = {
    projectHandle: projectData?.profile?.handle || null,
    projectDisplayName: projectData?.profile?.displayName || null,
    projectVerified: projectData?.profile?.verified || false,
    projectFollowers: projectData?.profile?.followers ?? null,
    projectBio: projectData?.profile?.bio ? trim(projectData.profile.bio, 280) : null,
    projectTweets: (projectData?.recentTweets || []).slice(0, 5).map(t => ({
      text: trim(t.text, 220),
      postedAt: t.postedAt || null,
      url: t.url || null,
    })),
    communityMentions: dropProjectSelfMentions(symbolMentions).slice(0, 5).map(t => ({
      handle: t.handle,
      followers: t.profileFollowers ?? null,
      text: trim(t.text, 200),
      postedAt: t.postedAt || null,
      url: t.url || (t.handle && t.id ? `https://x.com/${t.handle}/status/${t.id}` : null),
    })),
    caMentions: dropProjectSelfMentions(caMentionsRaw).slice(0, 3).map(t => ({
      handle: t.handle,
      followers: t.profileFollowers ?? null,
      text: trim(t.text, 200),
      postedAt: t.postedAt || null,
      url: t.url || (t.handle && t.id ? `https://x.com/${t.handle}/status/${t.id}` : null),
    })),
  };

  const hasAny = out.projectBio || out.projectTweets.length || out.communityMentions.length || out.caMentions.length;
  console.log(
    '[narrative-intel]', ca || token.symbol,
    '| handle:', out.projectHandle || '(none)',
    '| bio:', out.projectBio ? 'yes' : 'no',
    '| projectTweets:', out.projectTweets.length,
    '| $symbol mentions:', out.communityMentions.length,
    '| CA mentions:', out.caMentions.length,
    hasAny ? '' : '— EMPTY'
  );

  return hasAny ? out : {};
}

// ── X Job Scanner spam/intent filter ────────────────────────────────────────
// Stage 1: cheap regex rejection of pump/signal spam
// Stage 2: hiring-intent + role-keyword whitelist
// Stage 3: Groq tiebreaker for ambiguous cases
const SPAM_PHRASES = [
  /futures? trader/i,
  /high[\s-]?probability setup/i,
  /entries?\s*\/\s*exits?/i,
  /stop watching from the side/i,
  /while you'?re sleeping/i,
  /free signals?/i,
];
const HIRING_PHRASES = [
  /\bhiring\b/i,
  /we'?re looking for/i,
  /open position/i,
  /open role/i,
  /join our team/i,
  /looking for a\b/i,
  /seeking a\b/i,
  /dm if interested in working/i,
];
const ROLE_KEYWORDS = [
  /\bdevelopers?\b/i,
  /\bdevs?\b/i,
  /\bdesigners?\b/i,
  /\bartists?\b/i,
  /\bmods?\b/i,
  /\bmoderators?\b/i,
  /community manager/i,
  /\bmarketers?\b/i,
  /\bgrowth\b/i,
  /\bwriters?\b/i,
  /\bambassadors?\b/i,
  /\binterns?\b/i,
  /\bfreelan[cs]e\w*\b/i,
  /\bcontractors?\b/i,
];
const GENERIC_PUMP_TAGS = /#(memecoin|memecoins|pumpfun|crypto|bnb)\b/i;

// In-memory cache of Groq classifications keyed by tweet id.
// Survives only as long as the process; rebuilds on restart.
const groqJobClassCache = new Map();
const GROQ_CLASS_CACHE_MAX = 5000;

function isStage1Spam(text) {
  if (!text) return true;
  const t = String(text);
  let signals = 0;

  const cashtags = t.match(/\$[A-Z]{2,6}\b/g) || [];
  if (cashtags.length >= 2) signals++;

  if (SPAM_PHRASES.some(re => re.test(t))) signals++;

  if (/t\.co\//i.test(t) && /telegram/i.test(t)) signals++;

  if (GENERIC_PUMP_TAGS.test(t)) {
    const hasJobWord = HIRING_PHRASES.some(re => re.test(t))
      || ROLE_KEYWORDS.some(re => re.test(t));
    if (!hasJobWord) signals++;
  }

  return signals >= 2;
}

function passesStage2(text) {
  if (!text) return false;
  const hasHiringVerb = HIRING_PHRASES.some(re => re.test(text));
  const hasRoleWord = ROLE_KEYWORDS.some(re => re.test(text));
  return hasHiringVerb && hasRoleWord;
}

function isStage2Ambiguous(text) {
  if (!text) return false;
  return ROLE_KEYWORDS.some(re => re.test(text))
    && !HIRING_PHRASES.some(re => re.test(text));
}

// Call Groq once asking for a strict JOB_POST / NOT_JOB_POST label.
// Returns true if classified JOB_POST, false otherwise (including
// any failure — fail closed so we don't surface spam during outages).
async function groqClassifyJob(tweetId, text) {
  if (groqJobClassCache.has(tweetId)) {
    return groqJobClassCache.get(tweetId);
  }
  const keys = getGroqApiKeys();
  if (keys.length === 0) return false;

  const system = 'You classify tweets as either JOB_POST (a real hiring/freelance opportunity) or NOT_JOB_POST (pump/signal spam, shilling, unrelated). Respond with only one of those two strings, nothing else.';
  const user = String(text).slice(0, 1200);

  let result = false;
  let decided = false;
  outer: for (let keyIdx = 0; keyIdx < keys.length; keyIdx++) {
    const apiKey = keys[keyIdx];
    let rotateKey = false;
    for (const model of GROQ_MODELS) {
      try {
        const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({
            model,
            messages: [
              { role: 'system', content: system },
              { role: 'user', content: user },
            ],
            temperature: 0,
            max_tokens: 8,
          }),
          timeout: 15000,
        });
        if (!r.ok) {
          if (isGroqKeyRotateStatus(r.status)) { rotateKey = true; break; }
          continue;
        }
        const data = await r.json();
        const out = (data?.choices?.[0]?.message?.content || '')
          .replace(/<think>[\s\S]*?<\/think>/i, '')
          .trim()
          .toUpperCase();
        if (out.startsWith('JOB_POST')) { result = true; decided = true; break outer; }
        if (out.startsWith('NOT_JOB_POST')) { result = false; decided = true; break outer; }
      } catch (err) {
        // try next model
      }
    }
    if (!rotateKey || keyIdx + 1 >= keys.length) break;
  }
  void decided;

  if (groqJobClassCache.size >= GROQ_CLASS_CACHE_MAX) {
    // drop oldest ~1k entries
    const keys = Array.from(groqJobClassCache.keys()).slice(0, 1000);
    for (const k of keys) groqJobClassCache.delete(k);
  }
  groqJobClassCache.set(tweetId, result);
  return result;
}

async function filterJobPosts(items) {
  let spamRejected = 0;
  let stage2Rejected = 0;
  let groqAsked = 0;
  let groqKept = 0;

  const stage1Survivors = [];
  for (const it of items) {
    if (isStage1Spam(it.text)) { spamRejected++; continue; }
    stage1Survivors.push(it);
  }

  const kept = [];
  const ambiguous = [];
  for (const it of stage1Survivors) {
    if (passesStage2(it.text)) {
      kept.push(it);
    } else if (isStage2Ambiguous(it.text)) {
      ambiguous.push(it);
    } else {
      stage2Rejected++;
    }
  }

  // Stage 3 in parallel — Groq calls are independent and idempotent
  if (ambiguous.length) {
    groqAsked = ambiguous.length;
    const verdicts = await Promise.all(
      ambiguous.map(it => groqClassifyJob(it.id, it.text).catch(() => false))
    );
    for (let i = 0; i < ambiguous.length; i++) {
      if (verdicts[i]) {
        kept.push(ambiguous[i]);
        groqKept++;
      } else {
        stage2Rejected++;
      }
    }
  }

  console.log(
    `[x-scan] filter: fetched=${items.length} `
    + `spamRejected=${spamRejected} `
    + `stage2Rejected=${stage2Rejected} `
    + `groqClassified=${groqAsked} (kept=${groqKept}) `
    + `final=${kept.length}`
  );
  return kept;
}

app.get('/api/x-scan', requireAuth, async (req, res) => {
  if (!process.env.RAPIDAPI_KEY) {
    return res.status(503).json({
      ok: false,
      error: 'X Job Scanner not configured. Set RAPIDAPI_KEY in environment.',
    });
  }

  // Allow caller to pass custom tags; fall back to full default set
  const rawTags = (req.query.tags || '').trim();
  const requestedTags = rawTags
    ? rawTags.split(',').map(t => t.trim()).filter(Boolean)
    : JOBBER_DEFAULT_TAGS;

  const cacheKey = [...requestedTags].sort().join('|');
  const cached = cacheGet(xScanCache, cacheKey);
  if (cached) {
    console.log('[x-scan] cache hit —', cached.items.length, 'items');
    return res.json({ ok: true, items: cached.items, cached: true, fetchedAt: cached.fetchedAt });
  }

  console.log(`[x-scan] firing rapidapi search for ${requestedTags.length} terms`);
  const fetchedAt = new Date().toISOString();

  try {
    const items = await rapidApiSearch(requestedTags);
    console.log(`[x-scan] got ${items.length} unique items`);
    const filtered = await filterJobPosts(items);
    cacheSet(xScanCache, cacheKey, { items: filtered, fetchedAt }, X_SCAN_TTL_MS);
    return res.json({ ok: true, items: filtered, cached: false, fetchedAt });
  } catch (err) {
    console.warn('[x-scan] fatal error:', err.message);
    return res.status(502).json({ ok: false, error: err.message || 'x-scan error' });
  }
});

// ── Job board scanners (JSearch + Web3 Jobs) ────────────────────────────────
// Both fetchers return items in the shape normalizeJobItem() accepts so the
// same /api/ingest pipeline can persist them with no special-casing.

// JSearch (Google-for-Jobs aggregator) via RapidAPI. Falls back to the shared
// RAPIDAPI_KEY when JSEARCH_API_KEY isn't set — RapidAPI keys are interchangeable
// across hosts as long as the account has subscribed to JSearch.
async function fetchJSearchJobs({ query = 'web3 developer', page = 1, remote = true, publisher = null } = {}) {
  const apiKey = process.env.JSEARCH_API_KEY || process.env.RAPIDAPI_KEY;
  if (!apiKey) throw new Error('JSEARCH_API_KEY (or RAPIDAPI_KEY) not set');

  const params = new URLSearchParams({
    query,
    page: String(page),
    num_pages: '1',
    date_posted: 'week',
  });
  if (remote) params.set('remote_jobs_only', 'true');

  // Host is configurable in case the subscription is on a JSearch variant served
  // from a different RapidAPI host. The X-RapidAPI-Host header MUST match the
  // host of the exact API the key is subscribed to, or the gateway 404s with
  // "Endpoint '/search' does not exist" before ever reaching JSearch.
  const host = (process.env.JSEARCH_API_HOST || 'jsearch.p.rapidapi.com').trim();
  const url = `https://${host}/search?${params.toString()}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const r = await fetch(url, {
      headers: {
        'X-RapidAPI-Key': apiKey,
        'X-RapidAPI-Host': host,
      },
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!r.ok) {
      const txt = await r.text().catch(() => '');
      throw new Error(`JSearch HTTP ${r.status}: ${txt.slice(0, 200)}`);
    }
    const data = await r.json();
    let rows = Array.isArray(data && data.data) ? data.data : [];
    // Publisher filter (used by the LinkedIn source): JSearch aggregates many
    // boards, so narrow to rows whose job_publisher matches. Case-insensitive
    // substring so "LinkedIn"/"LinkedIn Jobs" both match.
    if (publisher) {
      const pub = String(publisher).toLowerCase();
      rows = rows.filter(j => String(j && j.job_publisher || '').toLowerCase().includes(pub));
    }
    return rows.map(j => ({
      sourceJobId: j.job_id,
      title: j.job_title,
      companyName: j.employer_name,
      location: [j.job_city, j.job_state, j.job_country].filter(Boolean).join(', ') || null,
      remote: !!j.job_is_remote,
      description: j.job_description,
      applyUrl: j.job_apply_link || j.job_google_link,
      salaryMin: j.job_min_salary,
      salaryMax: j.job_max_salary,
      postedAt: j.job_posted_at_datetime_utc,
      tags: Array.isArray(j.job_required_skills) ? j.job_required_skills : [],
      raw: j,
    })).filter(it => it.sourceJobId && it.title && it.applyUrl);
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
}

// web3.career public API — token-gated, no rapidapi host. Returns nested array:
// [totalCount, jobsArray, pageString]. Free tier is page 1 only.
async function fetchWeb3Jobs({ page = 1, tag = null } = {}) {
  const token = process.env.WEB3_JOBS_API_KEY;
  if (!token) throw new Error('WEB3_JOBS_API_KEY not set');

  const params = new URLSearchParams({ token, page: String(page) });
  if (tag) params.set('tag', tag);

  const url = `https://web3.career/api/v1?${params.toString()}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const r = await fetch(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0 (alphadegen-jobber)' },
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!r.ok) {
      const txt = await r.text().catch(() => '');
      throw new Error(`web3.career HTTP ${r.status}: ${txt.slice(0, 200)}`);
    }
    const data = await r.json();
    // Auth failure mode: web3.career returns HTTP 200 with its API help text
    // (an array whose first element is the "Web3 Jobs API ..." usage string)
    // when the token is missing or invalid — NOT an error status. Detect that
    // explicitly so it surfaces as a clear error instead of silently looking
    // like "0 jobs found".
    if (Array.isArray(data) && typeof data[0] === 'string' && /web3 jobs api/i.test(data[0])) {
      throw new Error('web3.career returned API help text — WEB3_JOBS_API_KEY is missing or invalid');
    }
    // API returns either [count, jobs, page] or just an array of jobs depending
    // on whether a tag filter is set. Normalize both shapes.
    let rows = [];
    if (Array.isArray(data)) {
      if (Array.isArray(data[1])) rows = data[1];
      else if (data.every(x => x && typeof x === 'object' && (x.id || x.slug))) rows = data;
    } else if (data && Array.isArray(data.jobs)) {
      rows = data.jobs;
    }
    return rows.map(j => ({
      sourceJobId: String(j.id || j.slug || ''),
      title: j.title,
      companyName: j.company_name || j.company,
      location: [j.city, j.country].filter(Boolean).join(', ') || null,
      remote: !!(j.is_remote || j.remote),
      description: j.description,
      applyUrl: j.apply_url || j.url || (j.slug ? `https://web3.career/${j.slug}` : null),
      salaryMin: j.min_annual_salary || j.salary_min,
      salaryMax: j.max_annual_salary || j.salary_max,
      postedAt: j.date || j.created_at || j.posted_at,
      tags: Array.isArray(j.tags) ? j.tags : (typeof j.tags === 'string' ? j.tags.split(',').map(s => s.trim()).filter(Boolean) : []),
      raw: j,
    })).filter(it => it.sourceJobId && it.title && it.applyUrl);
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
}

// Unified jobs scanner. Hits whichever sources are configured, dedupes by
// (source, sourceJobId), caches the merged list per (query, sources) key.
// Failures on one source don't fail the whole scan — partial results return
// with a per-source `errors` block so the frontend can show what worked.
app.get('/api/jobs-scan', requireAuth, async (req, res) => {
  const query = String(req.query.query || 'web3 developer').slice(0, 200);
  const remote = String(req.query.remote || 'true').toLowerCase() !== 'false';
  const tag = req.query.tag ? String(req.query.tag).slice(0, 60) : null;
  const requested = String(req.query.sources || 'jsearch,web3jobs')
    .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);

  const cacheKey = [requested.sort().join(','), query, remote ? 'r' : '', tag || ''].join('|');
  const cached = cacheGet(jobsScanCache, cacheKey);
  if (cached) {
    return res.json({ ok: true, cached: true, fetchedAt: cached.fetchedAt, ...cached.payload });
  }

  const fetchedAt = new Date().toISOString();
  const errors = {};
  const buckets = {};
  const jobs = [
    requested.includes('jsearch')
      ? fetchJSearchJobs({ query, remote }).then(items => { buckets.jsearch = items; }).catch(e => { errors.jsearch = e.message; })
      : null,
    // LinkedIn = JSearch narrowed to the LinkedIn publisher (reuses the JSearch
    // key, no separate LinkedIn API). JSearch returns mixed publishers, so the
    // LinkedIn subset depends on the query; remote + date_posted=week scope it.
    requested.includes('linkedin')
      ? fetchJSearchJobs({ query, remote, publisher: 'LinkedIn' }).then(items => { buckets.linkedin = items; }).catch(e => { errors.linkedin = e.message; })
      : null,
    requested.includes('web3jobs')
      ? fetchWeb3Jobs({ tag }).then(items => { buckets.web3jobs = items; }).catch(e => { errors.web3jobs = e.message; })
      : null,
  ].filter(Boolean);
  await Promise.all(jobs);

  // Merge + dedupe by (source, sourceJobId). Tag each item with its source so
  // the downstream ingest layer writes the correct `source` column.
  const seen = new Set();
  const items = [];
  for (const [source, list] of Object.entries(buckets)) {
    for (const it of (list || [])) {
      const k = `${source}:${it.sourceJobId}`;
      if (seen.has(k)) continue;
      seen.add(k);
      items.push({ ...it, source });
    }
  }

  const payload = { items, sources: Object.keys(buckets), errors };
  cacheSet(jobsScanCache, cacheKey, { payload, fetchedAt }, JOBS_SCAN_TTL_MS);
  return res.json({ ok: true, cached: false, fetchedAt, ...payload });
});

// ── Dev Research (Dexscreener launch history for an X handle) ───────────────
app.post('/api/dev-research', requireAuth, async (req, res) => {
  const handle = String((req.body && req.body.handle) || '').trim().replace(/^@/, '');
  if (!handle || !/^[A-Za-z0-9_]{1,32}$/.test(handle)) {
    return res.status(400).json({ ok: false, error: 'valid X handle required' });
  }

  const cacheKey = handle.toLowerCase();
  const cached = cacheGet(devResearchCache, cacheKey);
  if (cached) return res.json({ ok: true, ...cached.payload, cached: true });

  try {
    const url = `https://api.dexscreener.com/latest/dex/search?q=${encodeURIComponent(handle)}`;
    const r = await fetch(url, { timeout: 12000, headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' } });
    if (!r.ok) throw new Error(`DexScreener ${r.status}`);
    const data = await r.json();
    const rawPairs = Array.isArray(data.pairs) ? data.pairs : [];

    const handleLower = handle.toLowerCase();
    const matched = rawPairs.filter(p => {
      const socials = (p.info && p.info.socials) || [];
      const tw = socials.find(s => s.type && s.type.toLowerCase().includes('twitter'));
      if (tw && tw.url && tw.url.toLowerCase().includes('/' + handleLower)) return true;
      const desc = ((p.info && p.info.description) || '').toLowerCase();
      if (desc.includes('@' + handleLower)) return true;
      if (desc.includes('x.com/' + handleLower) || desc.includes('twitter.com/' + handleLower)) return true;
      return false;
    });

    const seen = new Set();
    const launches = [];
    for (const p of matched) {
      const addr = ((p.baseToken && p.baseToken.address) || '').toLowerCase();
      if (!addr || seen.has(addr)) continue;
      seen.add(addr);
      const currentMc = Number(p.fdv || p.marketCap || 0);
      const liq = Number((p.liquidity && p.liquidity.usd) || 0);
      const vol24 = Number((p.volume && p.volume.h24) || 0);
      const status = liq < 500 ? 'rugged' : liq < 5000 ? 'fading' : 'active';
      const socials = (p.info && p.info.socials) || [];
      const tw = socials.find(s => s.type && s.type.toLowerCase().includes('twitter'));
      const tg = socials.find(s => s.type && s.type.toLowerCase().includes('telegram'));
      const ws = (p.info && p.info.websites && p.info.websites[0] && p.info.websites[0].url) || null;
      launches.push({
        name: (p.baseToken && p.baseToken.name) || 'Unknown',
        symbol: (p.baseToken && p.baseToken.symbol) || '??',
        contract: (p.baseToken && p.baseToken.address) || null,
        chain: p.chainId || 'unknown',
        launchedAt: p.pairCreatedAt || null,
        currentMarketCap: currentMc,
        peakMarketCapProxy: currentMc,
        liquidityUsd: liq,
        volume24h: vol24,
        status,
        twitter: tw ? tw.url : null,
        telegram: tg ? tg.url : null,
        website: ws,
        dexUrl: createDexLink(p.chainId, p.pairAddress),
      });
    }
    launches.sort((a, b) => (b.launchedAt || 0) - (a.launchedAt || 0));

    const total = launches.length;
    const hit1m = launches.filter(l => l.peakMarketCapProxy >= 1_000_000).length;
    const rugged = launches.filter(l => l.status === 'rugged').length;
    const active = launches.filter(l => l.status === 'active').length;
    let rating = 'Unknown';
    let reason = 'No verifiable launches detected for this handle on DexScreener.';
    if (total === 0) {
      rating = 'Unknown';
    } else if (total >= 3 && active >= 2) {
      rating = 'Reliable';
      reason = `${total} launches, ${active} still active, ${hit1m} hit $1M+ MC proxy.`;
    } else if (rugged > 0 && rugged / total >= 0.6) {
      rating = 'Risky';
      reason = `${rugged}/${total} launches appear rugged (liq < $500).`;
    } else if (active >= 1) {
      rating = 'Reliable';
      reason = `${total} launches, ${active} active, ${rugged} rugged.`;
    } else {
      rating = 'Risky';
      reason = `${total} launches, none currently active.`;
    }

    const payload = {
      handle,
      launches,
      score: { rating, reason, total, hit1m, rugged, active },
      note: 'peakMarketCapProxy uses current FDV — DexScreener public API does not expose ATH.',
    };
    cacheSet(devResearchCache, cacheKey, { payload }, DEV_TTL_MS);
    return res.json({ ok: true, ...payload, cached: false });
  } catch (err) {
    console.warn('[dev-research] error', err && err.message);
    return res.status(502).json({ ok: false, error: err.message || 'dev research failed' });
  }
});

// ── Jobber Pitch (Gap analysis + DM/reply pitch via GROQ) ───────────────────
async function callGroqJson(systemPrompt, userPrompt) {
  const keys = getGroqApiKeys();
  if (keys.length === 0) throw new Error('Missing GROQ_API_KEY');
  for (let keyIdx = 0; keyIdx < keys.length; keyIdx++) {
    const apiKey = keys[keyIdx];
    const keyLabel = keyIdx === 0 ? 'primary' : `backup#${keyIdx}`;
    let rotateKey = false;
    for (const model of GROQ_MODELS) {
      try {
        const isReasoning = REASONING_MODEL_RE.test(model);
        const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({
            model,
            messages: [
              { role: 'system', content: systemPrompt },
              { role: 'user', content: userPrompt },
            ],
            temperature: 0.4,
            max_tokens: isReasoning ? 1500 : 900,
          }),
          timeout: 30000,
        });
        if (!r.ok) {
          console.warn(`[jobber-pitch] groq ${keyLabel} ${model} ${r.status}`);
          if (isGroqKeyRotateStatus(r.status)) { rotateKey = true; break; }
          continue;
        }
        const data = await r.json();
        const raw = data?.choices?.[0]?.message?.content || '';
        const cleaned = raw.replace(/<think>[\s\S]*?<\/think>/i, '').trim();
        const match = cleaned.match(/\{[\s\S]*\}/);
        if (!match) { console.warn(`[jobber-pitch] groq ${keyLabel} ${model} no JSON in output`); continue; }
        try { return JSON.parse(match[0]); } catch (e) { console.warn(`[jobber-pitch] groq ${keyLabel} ${model} JSON parse failed`); continue; }
      } catch (err) {
        console.warn(`[jobber-pitch] groq ${keyLabel} ${model} request failed: ${err.message}`);
      }
    }
    if (!rotateKey || keyIdx + 1 >= keys.length) break;
    console.warn(`[jobber-pitch] groq ${keyLabel} exhausted (auth/quota) → rotating to next key`);
  }
  throw new Error('All Groq keys and models failed for pitch JSON');
}

// ── Jobber pitch quality: system prompt + validation/cleanup helpers ─────────
function buildJobberPitchSystemPrompt() {
  return [
    'You are Alpha Jobber AI — you write personalized pitches that help web3 jobbers',
    '(community managers, shillers, meme creators, moderators) land paid gigs from',
    'memecoin devs hiring on X.',
    '',
    'VOICE:',
    '  - Degen-native and human. Talk like a competent operator in the trenches, not a',
    '    LinkedIn recruiter. Lowercase-casual is fine.',
    '  - Zero corporate filler. BANNED phrases: "I am reaching out", "I would love the',
    '    opportunity", "synergy", "leverage my skills", "passionate about", "circle back",',
    '    "to whom it may concern", "I hope this message finds you".',
    '  - No emoji spam. At most ONE emoji, only if it actually lands. Usually zero.',
    '  - Confident, not desperate. You offer to fix a problem — you do not beg.',
    '',
    'GROUNDING (the rule that separates a real pitch from spam):',
    '  - Every pitch MUST reference something concrete from the input: the dev\'s @handle,',
    '    a NAMED prior launch (by symbol/name), or a specific phrase from their post.',
    '  - A pitch that could be copy-pasted to any other dev is a FAILURE. Be specific.',
    '  - Tie that concrete detail to a SPECIFIC gap, and to the ONE jobber skill that fixes it.',
    '  - NEVER invent launches, metrics, partnerships, or details not in the input. If data',
    '    is thin, lead with a concrete observation from their post text instead.',
    '',
    'PITCH CRAFT:',
    '  - dmPitch: <= 80 words. Open with the concrete hook, name the gap, name the fix,',
    '    end with a low-friction ask. One tight paragraph.',
    '  - replyPitch: <= 40 words. Public — no neediness. Hook + value in one line, end with',
    '    a SOFT CTA (a question or a light "dms?" nudge). Do not reveal the full offer.',
    '',
    'OUTPUT: STRICT JSON only — no prose, no markdown fences, no comments.',
  ].join('\n');
}

const PITCH_EMOJI_RE = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{2190}-\u{21FF}\u{FE0F}\u{200D}]/gu;
const PITCH_STOPWORDS = new Set([
  'about','their','there','which','would','could','should','hiring','looking','community',
  'manager','project','launch','token','memecoin','please','someone','really','these','those',
  'where','while','need','needs','want','wants','people','great','thanks','message','reply',
]);

function countWords(s) {
  return String(s || '').trim().split(/\s+/).filter(Boolean).length;
}

// Cap emoji usage — keep at most `max`, strip the rest plus any orphaned
// zero-width-joiner / variation-selector marks left behind.
function capEmojis(s, max = 1) {
  let kept = 0;
  return String(s || '')
    .replace(PITCH_EMOJI_RE, (m) => (kept++ < max ? m : ''))
    .replace(/\s{2,}/g, ' ')
    .trim();
}

// Hard-trim to a word cap at a word boundary, preserving a trailing "?" so a
// soft-CTA question isn't lost by the trim.
function trimToWords(s, max) {
  const str = String(s || '').trim();
  const words = str.split(/\s+/).filter(Boolean);
  if (words.length <= max) return str;
  let out = words.slice(0, max).join(' ');
  if (/\?\s*$/.test(str) && !/\?\s*$/.test(out)) out = out.replace(/[.,;:!\s]*$/, '') + '?';
  return out;
}

// Does the pitch reference something REAL — the dev handle, a named prior launch,
// or a distinctive word from the post text? Generic copy-paste pitches fail this.
function pitchIsGrounded(pitch, { handle, postText, launches }) {
  const p = String(pitch || '').toLowerCase();
  if (!p) return false;
  if (handle && p.includes(String(handle).toLowerCase().replace(/^@/, ''))) return true;
  for (const l of (launches || [])) {
    const sym = String(l.symbol || '').toLowerCase();
    const nm = String(l.name || '').toLowerCase();
    if (sym && sym.length >= 2 && sym !== '??' && p.includes(sym)) return true;
    if (nm && nm.length >= 3 && nm !== 'unknown' && p.includes(nm)) return true;
  }
  const words = String(postText || '').toLowerCase().match(/[a-z0-9$#]{5,}/g) || [];
  for (const w of words) { if (!PITCH_STOPWORDS.has(w) && p.includes(w)) return true; }
  return false;
}

// Reply needs a soft CTA — a question or a DM nudge.
function hasSoftCta(s) {
  const t = String(s || '').toLowerCase();
  return /\?/.test(t) || /\bdm\b|dms|message me|reach out|hit me up|lmk/.test(t);
}

// Validate against spec; returns issue strings the corrective retry feeds back.
function validatePitch(parsed, ctx) {
  const issues = [];
  if (typeof parsed.dmPitch !== 'string' || !parsed.dmPitch.trim()) {
    issues.push('dmPitch is empty — write it');
  } else {
    const w = countWords(parsed.dmPitch);
    if (w > 80) issues.push(`dmPitch is ${w} words — cut it to 80 or fewer`);
    if (!pitchIsGrounded(parsed.dmPitch, ctx)) issues.push('dmPitch is generic — it MUST name the dev handle, a specific prior launch, or a real phrase from their post');
  }
  if (typeof parsed.replyPitch !== 'string' || !parsed.replyPitch.trim()) {
    issues.push('replyPitch is empty — write it');
  } else {
    const w = countWords(parsed.replyPitch);
    if (w > 40) issues.push(`replyPitch is ${w} words — cut it to 40 or fewer`);
    if (!hasSoftCta(parsed.replyPitch)) issues.push('replyPitch has no soft CTA — end with a light DM nudge or a question');
  }
  return issues;
}

// Deterministic final pass — runs after the model's retry so output is always in
// spec even if the model still drifts. Caps emojis, enforces word limits, and
// guarantees a soft CTA on the reply.
function cleanupPitch(parsed) {
  parsed.dmPitch = trimToWords(capEmojis(parsed.dmPitch, 1), 80);
  parsed.replyPitch = trimToWords(capEmojis(parsed.replyPitch, 1), 40);
  if (parsed.replyPitch && !hasSoftCta(parsed.replyPitch)) {
    parsed.replyPitch = trimToWords(parsed.replyPitch, 38).replace(/[.\s]*$/, '') + ' — dms open?';
  }
  return parsed;
}

app.post('/api/jobber-pitch', requireAuth, async (req, res) => {
  try {
    const post = (req.body && typeof req.body.post === 'object' && req.body.post) || {};
    const dev = (req.body && typeof req.body.dev === 'object' && req.body.dev) || null;
    const skills = Array.isArray(req.body && req.body.skills) ? req.body.skills.filter(s => typeof s === 'string' && s.trim()).slice(0, 8) : [];
    const dmOpen = req.body && req.body.dmOpen === true;
    const postText = String(post.text || '').slice(0, 600);
    if (!postText) return res.status(400).json({ ok: false, error: 'post.text required' });

    const launches = (dev && Array.isArray(dev.launches)) ? dev.launches : [];
    const gaps = [];
    if (!launches.some(l => l.telegram)) gaps.push('No Telegram community detected on prior launches');
    if (!launches.some(l => l.website)) gaps.push('No website detected on prior launches');
    if (launches.length === 0) gaps.push('No verifiable launch history on DexScreener');

    const launchSummary = launches.length
      ? launches.slice(0, 5).map(l => `- ${l.name} (${l.symbol}) | ${l.status} | MC~$${Math.round(l.currentMarketCap || 0).toLocaleString()} | liq $${Math.round(l.liquidityUsd || 0).toLocaleString()}`).join('\n')
      : '(no prior launches found)';

    const systemPrompt = buildJobberPitchSystemPrompt();

    const userPrompt = `JOB POST:
Handle: @${post.handle || 'unknown'}
DM Status: ${dmOpen ? 'OPEN (DM allowed)' : 'LOCKED (must reply publicly)'}
Hashtags: ${(Array.isArray(post.hashtags) ? post.hashtags : []).join(', ') || 'none'}
Post text: "${postText}"

DEV LAUNCH HISTORY:
Rating: ${(dev && dev.score && dev.score.rating) || 'Unknown'} - ${(dev && dev.score && dev.score.reason) || 'no data'}
Launches:
${launchSummary}

DETECTED GAPS:
${gaps.length ? gaps.map(g => `- ${g}`).join('\n') : '- none detected; lead with general value-add'}

JOBBER SKILLS:
${skills.length ? skills.map(s => `- ${s}`).join('\n') : '- (generalist community helper)'}

Output STRICT JSON in this exact shape (no other keys, no comments, no fences):
{
  "opportunity": "HOT" | "WARM" | "COLD",
  "opportunityReason": "one short sentence",
  "gaps": ["short gap 1", "short gap 2"],
  "dmPitch": "personalized DM pitch <= 80 words, casual degen voice, references their post AND a specific gap AND which skill fixes it",
  "replyPitch": "public reply pitch <= 40 words, hooks attention without spam, ends with soft CTA to DM"
}

Scoring:
- HOT: dev Reliable AND a clear gap matches a skill the jobber has.
- WARM: Unknown rating but post is an explicit recent hire.
- COLD: Risky rating OR no skill match.

Output ONLY the JSON object.`;

    // Grounding context the validator checks pitches against.
    const ctx = { handle: post.handle, postText, launches };

    let parsed = null;
    try {
      parsed = await callGroqJson(systemPrompt, userPrompt);
    } catch (err) {
      console.warn('[jobber-pitch] AI failed, using fallback:', err && err.message);
    }

    // Quality gate: validate the first attempt, and if it breaks the spec
    // (too long, generic/ungrounded, no CTA), give the model ONE corrective pass
    // with the exact violations fed back. Keep the retry only if it's no worse.
    if (parsed && typeof parsed === 'object') {
      const issues = validatePitch(parsed, ctx);
      if (issues.length) {
        console.log(`[jobber-pitch] attempt 1 issues: ${issues.join('; ')} — retrying`);
        const fixPrompt = `${userPrompt}\n\nYOUR PREVIOUS ATTEMPT VIOLATED THE SPEC. Fix ALL of these and output the JSON again:\n${issues.map(i => `- ${i}`).join('\n')}`;
        try {
          const retry = await callGroqJson(systemPrompt, fixPrompt);
          if (retry && typeof retry === 'object' && validatePitch(retry, ctx).length <= issues.length) {
            parsed = retry;
          }
        } catch (err) {
          console.warn('[jobber-pitch] corrective retry failed:', err && err.message);
        }
      }
    }

    if (!parsed || typeof parsed !== 'object') {
      const rating = (dev && dev.score && dev.score.rating) || 'Unknown';
      const opp = rating === 'Reliable' ? 'WARM' : rating === 'Risky' ? 'COLD' : 'WARM';
      const skill = skills[0] || 'community management';
      const gap = gaps[0] || 'community engagement';
      parsed = {
        opportunity: opp,
        opportunityReason: 'Fallback — AI offline. Manual review recommended.',
        gaps,
        dmPitch: `gm @${post.handle || 'there'} — saw your post. Spotted: ${gap}. I run ${skill} for memecoin launches and can plug that gap fast. Worth a quick chat?`,
        replyPitch: `gm @${post.handle || 'there'} — I can fix the ${gap.toLowerCase()}. dms open?`,
      };
    }

    const allowedOpp = ['HOT', 'WARM', 'COLD'];
    if (!allowedOpp.includes(parsed.opportunity)) parsed.opportunity = 'WARM';
    if (!Array.isArray(parsed.gaps)) parsed.gaps = gaps;
    if (typeof parsed.dmPitch !== 'string') parsed.dmPitch = '';
    if (typeof parsed.replyPitch !== 'string') parsed.replyPitch = '';
    if (typeof parsed.opportunityReason !== 'string') parsed.opportunityReason = '';

    // Deterministic final pass — guarantees emoji/word/CTA spec even if the model
    // still drifted after the retry. `grounded` is surfaced for transparency.
    cleanupPitch(parsed);
    const grounded = pitchIsGrounded(parsed.dmPitch, ctx);

    return res.json({ ok: true, ...parsed, grounded, dmAvailable: dmOpen });
  } catch (err) {
    console.warn('[jobber-pitch] error', err && err.message);
    return res.status(500).json({ ok: false, error: err.message || 'pitch generation failed' });
  }
});

function isTradingPrompt(text) {
  if (!text || typeof text !== 'string') return false;
  return /meme\s*coin|memecoins?|dexscreener|pump\.fun|pumpfun|rug\s*pull|rug\s*risk|liquidity|volume|market\s*cap|fdv|whale|tx(?:s| count)?|transaction|trending|high\s*volume|social|conviction|sniper|degen|bsr|buy\s*pressure|sell\s*pressure|alpha|honeypot|wash\s*trad|chart|price\s*action|entry|exit|token\s*launch|new\s*launch|solana|raydium|graduated|bonding\s*curve|kol|narrative|meta|\bton\b|jetton|toncoin|stonfi|ston\.fi|dedust/.test(text.toLowerCase());
}

function chooseDexQuery(text) {
  const lower = (text || '').toLowerCase();
  if (lower.includes('solana') || lower.includes('sol ') || lower.includes('raydium') || lower.includes('pump.fun') || lower.includes('pumpfun')) return 'solana';
  if (/\bton\b|jetton|toncoin|ston\.fi|stonfi|dedust/.test(lower)) return 'ton';
  if (lower.includes('bsc') || lower.includes('binance') || lower.includes('bnb')) return 'bsc';
  if (lower.includes('base ') || lower.includes('on base')) return 'base';
  if (lower.includes('trending') || lower.includes('top') || lower.includes('hot') || lower.includes('best') || lower.includes('dexscreener')) return 'solana';
  if (lower.includes('high volume') || lower.includes('most volume') || lower.includes('volume spike')) return 'solana';
  if (lower.includes('sniper') || lower.includes('new launch') || lower.includes('just launched') || lower.includes('early') || lower.includes('golden')) return 'solana';
  if (lower.includes('conviction') || lower.includes('alpha') || lower.includes('degen')) return 'memecoin';
  if (lower.includes('memecoin') || lower.includes('meme coin') || lower.includes('memecoins')) return 'memecoin';
  if (lower.includes('rug') || lower.includes('honeypot') || lower.includes('scam')) return 'solana';
  if (lower.includes('kol') || lower.includes('narrative') || lower.includes('meta')) return 'memecoin';
  return 'solana';
}

function mapChainSlug(chainId) {
  if (!chainId) return 'ethereum';
  const normalized = String(chainId).toLowerCase();
  if (normalized.includes('bsc') || normalized.includes('binance')) return 'bsc';
  if (normalized.includes('eth') || normalized.includes('ethereum')) return 'ethereum';
  if (normalized.includes('polygon') || normalized.includes('matic')) return 'polygon';
  if (normalized.includes('solana')) return 'solana';
  if (normalized.includes('arbitrum')) return 'arbitrum';
  if (normalized.includes('optimism')) return 'optimism';
  if (normalized.includes('ton')) return 'ton';
  return normalized.replace(/\s+/g, '-');
}

function createDexLink(chainId, pairAddress) {
  if (!pairAddress) return null;
  const chainSlug = mapChainSlug(chainId);
  return `https://dexscreener.com/${encodeURIComponent(chainSlug)}/${encodeURIComponent(pairAddress)}`;
}

function normalizeDexPair(pair) {
  if (!pair || typeof pair !== 'object') return null;
  const priceUsd = Number(pair.priceUsd || pair.priceNative || 0) || null;
  const liquidityUsd = Number((pair.liquidity && pair.liquidity.usd) || pair.liquidityUsd || 0) || 0;
  const volume24h = Number((pair.volume && pair.volume.h24) || pair.volume24h || 0) || 0;
  const fdv = Number(pair.fdv || pair.marketCap || pair.market_cap || 0) || 0;
  const createdAt = pair.pairCreatedAt || pair.createdAt || 0;
  const ageMinutes = createdAt ? Math.max(0, Math.round((Date.now() - createdAt) / 60000)) : null;
  const buys = Number(pair.txns?.h24?.buys || 0);
  const sells = Number(pair.txns?.h24?.sells || 0);
  const txCount = buys + sells || Number(pair.txCount || 0) || 0;
  const buySellRatio = sells > 0 ? Number((buys / sells).toFixed(2)) : (buys > 0 ? null : 0);
  const momentum = liquidityUsd ? Number(Math.min(1, volume24h / Math.max(1, liquidityUsd)) * 100).toFixed(1) : 0;

  // Build normalized token object
  const normalized = {
    name: (pair.baseToken && pair.baseToken.name) || pair.name || pair.symbol || 'Unknown',
    symbol: (pair.baseToken && pair.baseToken.symbol) || pair.symbol || '??',
    chain: pair.chainId || pair.chain || 'unknown',
    pairAddress: pair.pairAddress || pair.pair || null,
    baseTokenAddress: (pair.baseToken && pair.baseToken.address) || null,
    contract: (pair.baseToken && pair.baseToken.address) || null,
    dexLink: createDexLink(pair.chainId || pair.chain || 'ethereum', pair.pairAddress || pair.pair),
    priceUsd,
    marketCap: fdv,
    liquidityUsd,
    volume24h,
    fdv,
    ageMinutes,
    txCount,
    buys,
    sells,
    buySellRatio,
    momentum: Number(momentum),
    twitter: (pair.info && pair.info.socials && pair.info.socials.find(s => s.type && s.type.toLowerCase().includes('twitter'))?.url) || null,
    telegram: (pair.info && pair.info.socials && pair.info.socials.find(s => s.type && s.type.toLowerCase().includes('telegram'))?.url) || null,
    website: (pair.info && pair.info.websites && pair.info.websites[0] && pair.info.websites[0].url) || null,
    imageUrl: (pair.info && pair.info.imageUrl) || null,
    description: pair.info?.description || null,
    pairCreatedAt: createdAt,
    txns: { h24: { buys, sells } }
  };

  // Calculate conviction score using engine
  const conviction = calculateConviction(normalized);
  normalized.score = conviction.score;
  normalized.convictionLevel = conviction.level;
  normalized.convictionBreakdown = conviction.breakdown;
  normalized.convictionFlags = conviction.flags;
  normalized.convictionMomentum = conviction.momentum;
  normalized.convictionStage = conviction.stage;

  // Analyze rug risk using engine
  const rugRisk = analyzeRugRisk(normalized);
  normalized.rugRisk = rugRisk.riskLevel;
  normalized.rugRiskScore = rugRisk.riskScore;
  normalized.riskFlags = rugRisk.flags;
  normalized.riskWarnings = rugRisk.warnings;
  normalized.riskRecommendation = rugRisk.recommendation;

  return normalized;
}

function buildAiSummary(tokens, query) {
  if (!tokens || tokens.length === 0) {
    return {
      summary: `no live pairs found for "${query}" right now. try again in a sec.`,
      reasoning: null,
    };
  }

  const fmtMc = (n) => {
    if (!n || n === 0) return 'N/A';
    if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(1)}M`;
    if (n >= 1_000)     return `$${Math.round(n / 100) / 10}k`;
    return `$${Number(n).toFixed(0)}`;
  };
  const fmtNum = (n) => {
    if (!n || n === 0) return 'N/A';
    if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(2)}M`;
    if (n >= 1_000)     return `$${(n / 1_000).toFixed(1)}k`;
    return `$${Number(n).toFixed(2)}`;
  };

  const top = tokens[0];
  const score = top.score || 0;
  const rugScore = top.rugRiskScore || 0;
  const rugLevel = top.rugRisk || 'UNKNOWN';
  const liq = Number(top.liquidityUsd || 0);
  const vol = Number(top.volume24h || 0);
  const mc  = Number(top.marketCap || top.fdv || 0);
  const buys  = Number(top.buys  || top.txns?.h24?.buys  || 0);
  const sells = Number(top.sells || top.txns?.h24?.sells || 0);
  const bsr   = sells > 0 ? (buys / sells).toFixed(2) : buys > 0 ? '∞' : '0';
  const age   = top.ageMinutes != null ? `${top.ageMinutes}m` : 'unknown';
  const lpLocked   = top.lpLocked   || top.convictionMetrics?.lpLocked   || false;
  const renounced  = top.contractRenounced || top.convictionMetrics?.contractRenounced || false;
  const jupTier    = top.jupiterTier || null;

  // Enforce override rules from system prompt
  const hasHardFlag = rugScore >= 50
    || (top.riskFlags || []).some(f => ['HONEYPOT_PATTERN','WASH_TRADING_HIGH_CONFIDENCE','MICRO_LIQUIDITY','MASS_SELL_DUMP'].includes(f))
    || (!lpLocked && top.ageMinutes != null && top.ageMinutes > 30);

  let convictionLabel;
  if (hasHardFlag || score < 30)        convictionLabel = score < 30 ? 'VERY BEARISH' : 'NEUTRAL';
  else if (score >= 90)                 convictionLabel = 'VERY BULLISH';
  else if (score >= 75)                 convictionLabel = 'BULLISH';
  else if (score >= 60)                 convictionLabel = 'MODERATELY BULLISH';
  else if (score >= 45)                 convictionLabel = 'NEUTRAL';
  else if (score >= 30)                 convictionLabel = 'BEARISH';
  else                                  convictionLabel = 'VERY BEARISH';

  let sizeLabel;
  if (hasHardFlag || score < 60)        sizeLabel = 'AVOID or <0.5% lottery only';
  else if (score >= 90)                 sizeLabel = '2-3% of portfolio';
  else if (score >= 75)                 sizeLabel = '1-2% of portfolio';
  else                                  sizeLabel = '0.5-1% of portfolio';

  // Entry trigger
  let entryTrigger;
  if (hasHardFlag) {
    const blocker = !lpLocked && top.ageMinutes > 30 ? 'LP unlocked >30m — dev can drain'
      : rugScore >= 50 ? `rug risk score ${rugScore}/100`
      : (top.riskFlags || [])[0] || 'hard structural flag';
    entryTrigger = `Do not enter — ${blocker}`;
  } else if (mc > 0) {
    const support = fmtMc(mc * 0.9);
    entryTrigger = `Enter on retest of ${support} MC support (current ${fmtMc(mc)} MC)`;
    if (Number(bsr) > 1.5) entryTrigger = `Enter when BSR holds above ${bsr} with rising volume (currently ${fmtMc(mc)} MC)`;
  } else {
    entryTrigger = 'Entry pending — MCap data unavailable';
  }

  // Stage
  const stage = top.ageMinutes == null ? 'UNKNOWN'
    : top.ageMinutes < 10   ? 'SNIPER'
    : top.ageMinutes < 30   ? 'EARLY_DEGEN'
    : top.ageMinutes < 120  ? 'GOLDEN_WINDOW'
    : top.ageMinutes < 360  ? 'TREND_CONFIRMATION'
    : top.ageMinutes < 1440 ? 'HOURS_OLD'
    : 'DAY_PLUS';

  const volLiq = liq > 0 ? (vol / liq).toFixed(1) : '?';
  const liqMcap = mc > 0 && liq > 0 ? ((liq / mc) * 100).toFixed(1) : '?';

  const tldr = `TL;DR: ${convictionLabel} | Score: ${score}/100 | Entry: ${entryTrigger} | Size: ${sizeLabel}`;

  // Body — open on narrative/strongest signal, never "Analyzing the token..."
  let body = '';

  // Opening: lead with strongest signal
  if (top.name && mc > 0) {
    body += `${top.name} (${top.symbol}) at ${fmtMc(mc)} MC`;
    if (Number(bsr) > 1.5) body += `, BSR ${bsr} — buy pressure is real.`;
    else if (Number(bsr) < 0.8) body += `, BSR ${bsr} — sells dominating, jeets in control.`;
    else body += `, BSR ${bsr}.`;
  }

  // Liquidity
  body += ` Pool: ${fmtNum(liq)} (${liqMcap}% of MC). LP ${lpLocked ? 'locked ✓' : 'NOT locked ✗'}.`;
  if (!renounced) body += ' Contract not renounced — dev retains control.';

  // Volume / momentum
  if (vol > 0) body += ` ${fmtNum(vol)} 24h vol, ${volLiq}x vol/liq churn.`;

  // Age + stage
  body += ` Token age: ${age} — ${stage} stage.`;

  // Jupiter
  if (jupTier === 'strict') body += ' Jupiter verified (strict) — strong legitimacy signal.';
  else if (jupTier === 'unlisted' && top.ageMinutes != null && top.ageMinutes > 30) body += ` Not listed on Jupiter at ${age} old — legitimacy risk.`;

  // Rug flags
  const flags = (top.riskFlags || []).slice(0, 2);
  if (flags.length > 0) body += ` Risk flags: ${flags.join(', ')}.`;
  else if (rugScore < 20) body += ` Rug risk score ${rugScore}/100 — clean structure.`;
  else body += ` Rug risk score ${rugScore}/100 — caution.`;

  // Socials
  const hasSocials = top.twitter || top.telegram || top.website;
  if (!hasSocials) body += ' No socials detected — anonymous launch.';

  // Rankings for multi-token
  const others = tokens.slice(1, 3);
  if (others.length > 0) {
    body += `\n\nAlso on radar: ${others.map(t => `${t.symbol} (${t.score}/100, ${t.rugRisk} risk)`).join(' | ')}.`;
  }

  body += `\n\nNFA. Position size: ${sizeLabel}.`;

  const summary = `${tldr}\n\n${body.trim()}`;
  return { summary, reasoning: null };
}

// Extract a contract address from free-form text (Solana base58 or EVM 0x)
function extractContractAddress(text) {
  if (!text) return null;
  const ethMatch = text.match(/\b(0x[a-fA-F0-9]{40})\b/);
  if (ethMatch) return { address: ethMatch[1], chain: 'evm' };
  // TON: friendly form (48 chars, base64url, prefixed with EQ or UQ)
  const tonFriendlyMatch = text.match(/\b([EU]Q[A-Za-z0-9_-]{46})\b/);
  if (tonFriendlyMatch) return { address: tonFriendlyMatch[1], chain: 'ton' };
  // TON: raw form (workchain:hash, e.g. 0:abcdef...)
  const tonRawMatch = text.match(/\b(0:[a-fA-F0-9]{64})\b/);
  if (tonRawMatch) return { address: tonRawMatch[1], chain: 'ton' };
  // Solana: base58 chars (excludes 0, O, I, l), 32-44 chars
  const solMatch = text.match(/\b([1-9A-HJ-NP-Za-km-z]{32,44})\b/);
  if (solMatch) return { address: solMatch[1], chain: 'solana' };
  return null;
}

app.post('/api/ai', async (req, res) => {
  try {
    const sessionToken = req.cookies && req.cookies.session;
    const user = await getSessionUser(sessionToken);
    if (!user) return res.status(401).json({ error: 'unauthorized' });

    const message = String(req.body.message || '').trim();
    if (!message) return res.status(400).json({ error: 'missing message' });

    const mode = String(req.body.mode || '').toLowerCase() === 'jobber' ? 'jobber' : 'degen';

    if (mode === 'degen' && !isAdmin(user) && (user.subscriptionTier || 'free') === 'free') {
      const today = new Date().toISOString().slice(0, 10);
      const prefs = user.notificationPrefs || {};
      const aiUsage = prefs.aiUsage && typeof prefs.aiUsage === 'object'
        ? { date: String(prefs.aiUsage.date || ''), count: Number(prefs.aiUsage.count || 0) }
        : { date: today, count: 0 };

      if (aiUsage.date !== today) {
        aiUsage.date = today;
        aiUsage.count = 0;
      }

      if (aiUsage.count >= 10) {
        return res.status(429).json({
          error: 'daily_limit_exceeded',
          message: 'Free-tier AI limit reached for today. Upgrade for unlimited AI access.',
          limit: 10,
          used: aiUsage.count,
          date: today,
        });
      }

      aiUsage.count += 1;
      prefs.aiUsage = aiUsage;
      try {
        await pool.query('UPDATE users SET notification_prefs = $1 WHERE id = $2', [prefs, user.id]);
        user.notificationPrefs = prefs;
      } catch (err) {
        console.warn('[ai] failed to persist usage count', err && err.message);
      }
    }

    // ── Jobber mode — casual chat, no dex lookups ─────────────────────────────
    if (mode === 'jobber') {
      const ctx = (req.body && req.body.context) || {};
      const skills = Array.isArray(ctx.skills) ? ctx.skills.slice(0, 8) : [];
      const posts = Array.isArray(ctx.recentPosts) ? ctx.recentPosts.slice(0, 5) : [];

      // Detect @handles in the user's message that aren't in the dashboard
      // context — fetch them so the AI gives a real read instead of guessing
      // about whichever handle happens to be visible. Cap at 3 lookups per
      // message to keep latency + RapidAPI usage in check.
      const mentionedHandles = Array.from(new Set(
        (message.match(/@([A-Za-z0-9_]{1,15})/g) || []).map(h => h.slice(1).toLowerCase())
      ));
      const contextHandles = new Set(
        posts.map(p => String(p.handle || '').toLowerCase()).filter(Boolean)
      );
      const missingHandles = mentionedHandles.filter(h => !contextHandles.has(h)).slice(0, 3);
      const lookups = missingHandles.length
        ? await Promise.all(missingHandles.map(h => rapidApiUserLookup(h)))
        : [];

      let userContent = `User message: ${message}\n`;
      if (skills.length) userContent += `\nMy jobber skills: ${skills.join(', ')}`;
      if (posts.length) {
        userContent += `\n\nRecent X job posts visible on my dashboard (newest first):`;
        posts.forEach((p, i) => {
          const handle = p.handle ? `@${p.handle}` : '(unknown)';
          const dm = p.dmOpen === true ? 'DM open' : (p.dmOpen === false ? 'DM locked' : 'DM unknown');
          const text = String(p.text || '').slice(0, 220).replace(/\s+/g, ' ');
          userContent += `\n${i + 1}. ${handle} [${dm}] — ${text}`;
        });
      }

      // Handle-lookup blocks: explicit grounding for handles outside the dashboard
      for (let i = 0; i < missingHandles.length; i++) {
        const h = missingHandles[i];
        const data = lookups[i];
        if (data) {
          const p = data.profile;
          userContent += `\n\nHandle lookup — @${h}:`;
          userContent += `\n  name: ${p.displayName || '(unknown)'}`;
          if (p.bio) userContent += `\n  bio: ${p.bio}`;
          userContent += `\n  followers: ${p.followers.toLocaleString()}, following: ${p.following.toLocaleString()}`;
          if (p.verified) userContent += ` (blue verified)`;
          if (data.recentTweets.length) {
            userContent += `\n  recent tweets:`;
            data.recentTweets.slice(0, 4).forEach((t, j) => {
              userContent += `\n    ${j + 1}. ${t.text}`;
            });
          } else {
            userContent += `\n  recent tweets: (none returned)`;
          }
        } else {
          userContent += `\n\nHandle lookup — @${h}: NOT FOUND. Could not fetch this profile (account may be private, suspended, never existed, or X is rate-limiting). Do NOT analyze a different handle as if it were this one — tell the user you don't have data on @${h} yet.`;
        }
      }

      userContent += `\n\nReply like a real person. Keep it short unless I asked you to explain.`;

      try {
        const { text, reasoning } = await callGroqCompletion(userContent, buildJobberSystemPrompt());
        return res.json({ ok: true, mode: 'jobber', summary: text.trim(), reasoning, tokens: [] });
      } catch (err) {
        console.warn('AI jobber path failed:', err && err.message);
        return res.status(502).json({ error: 'ai failed', message: 'Brain skipped a beat. Try that again in a sec.' });
      }
    }

    // ── Contract address lookup ───────────────────────────────────────────────
    const caMatch = extractContractAddress(message);
    if (caMatch) {
      console.log('AI: detected contract address', caMatch.address);
      const dexUrl = `https://api.dexscreener.com/latest/dex/tokens/${caMatch.address}`;
      const dexRes = await fetch(dexUrl, {
        timeout: 15000,
        headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' }
      });
      if (!dexRes.ok) throw new Error(`DexScreener token lookup returned ${dexRes.status}`);
      const dexData = await dexRes.json();
      const rawPairs = Array.isArray(dexData.pairs) ? dexData.pairs : [];

      if (rawPairs.length === 0) {
        return res.json({
          ok: true,
          summary: `No trading pairs found for \`${caMatch.address}\` on DexScreener. The token may be too new, not yet listed, or the address is incorrect.`,
          reasoning: null,
          tokens: [],
          isSpecificToken: true,
        });
      }

      // Use the most liquid pair for the analysis
      rawPairs.sort((a, b) => Number(b.liquidity?.usd || 0) - Number(a.liquidity?.usd || 0));
      const token = normalizeDexPair(rawPairs[0]);
      const enriched = await enrichToken(token);
      // Pull real X lore so the NARRATIVE section can cite the project's own
      // bio + recent tweets + KOL pickups instead of guessing from the ticker.
      // Graceful degrade: any failure leaves narrativeIntel empty and the
      // prompt falls back to today's behavior with a "not available" notice.
      try {
        enriched.narrativeIntel = await enrichTokenNarrative(enriched);
      } catch (err) {
        console.warn('enrichTokenNarrative failed:', err && err.message);
        enriched.narrativeIntel = {};
      }
      const annotated = annotateToken(enriched);
      const { summary, reasoning } = await generateAiSummary(
        [annotated],
        `Deep analysis of ${annotated.name} (${annotated.symbol}) — CA: ${caMatch.address}`
      );
      try { logCall(annotated, summary); } catch (err) { console.warn('logCall failed:', err && err.message); }
      return res.json({
        ok: true,
        source: 'dexscreener',
        isSpecificToken: true,
        summary,
        reasoning,
        tokens: [annotated],
      });
    }

    // ── General query — let the AI handle it conversationally ───────────────
    if (!isTradingPrompt(message)) {
      console.log('AI: conversational path →', message.slice(0, 80));
      const { summary, reasoning } = await generateAiSummary([], message);
      return res.json({
        ok: true,
        summary,
        reasoning,
        tokens: []
      });
    }

    // ── General trending / topic query ───────────────────────────────────────
    const query = chooseDexQuery(message);
    console.log('AI: general query →', query);

    // Try token-profiles for freshest data first, fall back to search
    let rawPairs = [];
    try {
      const profilesRes = await fetch('https://api.dexscreener.com/token-profiles/latest/v1', {
        timeout: 10000, headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' }
      });
      if (profilesRes.ok) {
        const profiles = await profilesRes.json();
        const addrs = Array.isArray(profiles) ? profiles.slice(0, 20).map(p => p.tokenAddress).filter(Boolean) : [];
        if (addrs.length > 0) {
          const tokRes = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${addrs.join(',')}`, {
            timeout: 10000, headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' }
          });
          if (tokRes.ok) {
            const tokData = await tokRes.json();
            rawPairs = Array.isArray(tokData.pairs) ? tokData.pairs : [];
          }
        }
      }
    } catch (e) { /* fall through to search */ }

    if (rawPairs.length === 0) {
      const searchRes = await fetch(`https://api.dexscreener.com/latest/dex/search?q=${encodeURIComponent(query)}`, {
        timeout: 15000, headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' }
      });
      if (!searchRes.ok) throw new Error(`DexScreener returned ${searchRes.status}`);
      const searchData = await searchRes.json();
      rawPairs = Array.isArray(searchData.pairs) ? searchData.pairs : [];
    }

    const normalized = rawPairs.map(normalizeDexPair).filter(Boolean);
    const filtered = normalized.filter(t => t.marketCap >= 10000 && t.liquidityUsd >= 3000);
    const ranked = (filtered.length ? filtered : normalized.filter(t => t.marketCap >= 10000));
    ranked.sort((a, b) => (b.score - a.score) || (b.volume24h - a.volume24h));
    const topTokens = ranked.slice(0, 6);
    const { summary, reasoning } = await generateAiSummary(topTokens, message);

    return res.json({ ok: true, source: 'dexscreener', query, summary, reasoning, tokens: topTokens });
  } catch (err) {
    console.error('AI endpoint failed:', err && err.message);
    return res.status(500).json({ error: 'failed to analyze', message: 'Unable to reach DexScreener or the AI right now. Try again in a moment.' });
  }
});

// Trigger training (calls Python script). This is a simple trigger; extend as needed.
app.post('/api/train', (req, res) => {
  const py = path.join(__dirname, '..', 'training', 'train.py');
  if (!fs.existsSync(py)) return res.status(500).json({ error: 'training script not found' });

  const p = spawn('python', [py], { cwd: path.join(__dirname, '..', 'training') });

  let stdout = '';
  let stderr = '';
  p.stdout.on('data', (d) => { stdout += d.toString(); });
  p.stderr.on('data', (d) => { stderr += d.toString(); });
  p.on('close', (code) => {
    res.json({ runner, code, stdout, stderr });
  });
});

// ── Auth ─────────────────────────────────────────────────────────────────────

const SESSION_OPTS = `HttpOnly; SameSite=Lax; Max-Age=604800; Path=/${process.env.NODE_ENV === 'production' ? '; Secure' : ''}`;

// ── Subscription / Credits constants ────────────────────────────────────────

const ADMIN_EMAILS = new Set(['oxzenon001@gmail.com', 'babalolaifeoluwa2009@gmail.com']);
function isAdmin(user) {
  return !!user && ADMIN_EMAILS.has(String(user.email || '').toLowerCase());
}

const TIER_ALLOWANCE      = { free: 3,  starter: 50,  pro: 100, alpha: 150 };
const TIER_MAX_STACK      = { free: 6,  starter: 100, pro: 200, alpha: 400 };
const TRIAL_DAYS          = 7;
const EARLY_ADOPTER_CAP   = 100;
const EARLY_ADOPTER_BONUS = 15;

function firstOfNextMonthISO(from = new Date()) {
  const d = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + 1, 1));
  return d.toISOString().slice(0, 10);
}

function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + crypto.scryptSync(pw, salt, 64).toString('hex');
}
function verifyPassword(pw, stored) {
  const [salt, hash] = stored.split(':');
  const attempt = crypto.scryptSync(pw, salt, 64).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(attempt), Buffer.from(hash));
}

// Maps a DB row (from the USER_SELECT join) to the user shape the rest of the
// code expects. Keeps downstream routes unchanged.
function dbRowToUser(row) {
  const resetDate = row.credits_reset_date;
  return {
    id: row.id,
    email: row.email,
    password: row.password_hash,
    sessionToken: row.session_token,
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
    username: row.username || null,
    googleUserId: row.google_user_id || null,
    isEarlyAdopter: !!row.is_early_adopter,
    earlyAdopterNumber: row.early_adopter_number || null,
    annualPlan: !!row.annual_plan,
    defaultDataSource: row.default_data_source || 'pump',
    jobberSkills: Array.isArray(row.jobber_skills) ? row.jobber_skills : [],
    notificationPrefs: row.notification_prefs || {},
    activeJobberSession: row.active_jobber_session || null,
    resetCode: row.reset_code || null,
    resetCodeExpiresAt: row.reset_code_expires_at ? new Date(row.reset_code_expires_at).getTime() : null,
    resetCodeAttempts: row.reset_code_attempts || 0,
    subscriptionTier: row.subscription_tier || 'free',
    subscriptionStatus: row.subscription_status || 'trial',
    trialEndsAt: row.trial_ends_at ? new Date(row.trial_ends_at).toISOString() : null,
    subscriptionEndsAt: row.subscription_ends_at ? new Date(row.subscription_ends_at).toISOString() : null,
    creditsBalance: row.credits_balance != null ? row.credits_balance : 3,
    creditsPurchased: row.credits_purchased != null ? row.credits_purchased : 0,
    creditsResetDate: resetDate
      ? (resetDate instanceof Date ? resetDate.toISOString().slice(0, 10) : String(resetDate).slice(0, 10))
      : null,
    creditHistory: [],
  };
}

const USER_SELECT = `
  SELECT u.id, u.email, u.password_hash, u.is_early_adopter, u.early_adopter_number,
         u.created_at, u.session_token, u.username, u.google_user_id, u.annual_plan,
         u.default_data_source, u.jobber_skills, u.notification_prefs,
         u.active_jobber_session, u.reset_code, u.reset_code_expires_at, u.reset_code_attempts,
         s.plan AS subscription_tier, s.status AS subscription_status,
         s.trial_ends_at, s.renews_at AS subscription_ends_at,
         c.balance AS credits_balance, c.purchased AS credits_purchased,
         c.last_reset_at AS credits_reset_date
  FROM users u
  LEFT JOIN subscriptions s ON s.user_id = u.id
  LEFT JOIN credits c ON c.user_id = u.id`;

async function getSessionUser(token) {
  if (!token) return null;
  try {
    const { rows } = await pool.query(`${USER_SELECT} WHERE u.session_token = $1`, [token]);
    return rows.length ? dbRowToUser(rows[0]) : null;
  } catch (err) {
    console.error('getSessionUser error:', err.message);
    return null;
  }
}

async function requireAuth(req, res, next) {
  try {
    const user = await getSessionUser(req.cookies && req.cookies.session);
    if (!user) return res.status(401).json({ error: 'unauthorized' });
    req.user = user;
    next();
  } catch (err) {
    return res.status(500).json({ error: 'auth_error' });
  }
}

app.post('/api/auth/signup', async (req, res) => {
  const { email, password } = req.body || {};
  if (!email || !password)
    return res.status(400).json({ message: 'Email and password are required.' });
  if (password.length < 8)
    return res.status(400).json({ message: 'Password must be at least 8 characters.' });

  const key = email.toLowerCase().trim();
  try {
    const existing = await pool.query('SELECT id FROM users WHERE email = $1', [key]);
    if (existing.rows.length > 0)
      return res.status(409).json({ message: 'An account with that email already exists.' });

    const sessionToken = crypto.randomBytes(32).toString('hex');
    const now = new Date();
    const { rows: [{ n: userCount }] } = await pool.query('SELECT COUNT(*)::int AS n FROM users');
    const count = userCount + 1;
    const earlyAdopter = count <= EARLY_ADOPTER_CAP;
    const trialEndsAt = new Date(now.getTime() + TRIAL_DAYS * 86400000);
    const creditsBalance = earlyAdopter ? EARLY_ADOPTER_BONUS : 3;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: [user] } = await client.query(
        `INSERT INTO users (email, password_hash, is_early_adopter, early_adopter_number,
                            created_at, session_token)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [key, hashPassword(password), earlyAdopter, earlyAdopter ? count : null, now, sessionToken]
      );
      await client.query(
        `INSERT INTO subscriptions (user_id, plan, status, trial_ends_at)
         VALUES ($1, 'free', 'trial', $2)`,
        [user.id, trialEndsAt]
      );
      await client.query(
        `INSERT INTO credits (user_id, balance, purchased, last_reset_at)
         VALUES ($1, $2, 0, $3)`,
        [user.id, creditsBalance, firstOfNextMonthISO(now)]
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    res.setHeader('Set-Cookie', `session=${sessionToken}; ${SESSION_OPTS}`);
    res.json({ message: 'Account created! Redirecting…', redirect: '/dashboard' });
  } catch (err) {
    console.error('[signup] error:', err.message);
    res.status(500).json({ message: 'Failed to create account.' });
  }
});

app.post('/api/auth/signin', async (req, res) => {
  const { email, password } = req.body || {};
  if (!email || !password)
    return res.status(400).json({ message: 'Email and password are required.' });

  const key = email.toLowerCase().trim();
  try {
    const { rows } = await pool.query('SELECT id, password_hash FROM users WHERE email = $1', [key]);
    if (rows.length === 0 || !verifyPassword(password, rows[0].password_hash))
      return res.status(401).json({ message: 'Incorrect email or password.' });

    const sessionToken = crypto.randomBytes(32).toString('hex');
    await pool.query('UPDATE users SET session_token = $1 WHERE id = $2', [sessionToken, rows[0].id]);
    res.setHeader('Set-Cookie', `session=${sessionToken}; ${SESSION_OPTS}`);
    res.json({ message: 'Signed in! Redirecting…', redirect: '/dashboard' });
  } catch (err) {
    console.error('[signin] error:', err.message);
    res.status(500).json({ message: 'Failed to sign in.' });
  }
});

app.post('/api/auth/signout', async (req, res) => {
  const token = req.cookies.session;
  if (token) {
    try {
      await pool.query('UPDATE users SET session_token = NULL WHERE session_token = $1', [token]);
    } catch (err) {
      console.warn('[signout] db error:', err.message);
    }
  }
  res.setHeader('Set-Cookie', 'session=; HttpOnly; SameSite=Strict; Max-Age=0; Path=/');
  res.json({ message: 'Signed out.' });
});

app.get('/api/auth/verify', async (req, res) => {
  try {
    const user = await getSessionUser(req.cookies && req.cookies.session);
    if (!user) return res.status(401).json({ authenticated: false });
    res.json({ authenticated: true, email: user.email });
  } catch (err) {
    res.status(500).json({ authenticated: false });
  }
});

const RESET_CODE_TTL_MS = 10 * 60 * 1000;
const RESET_CODE_MAX_ATTEMPTS = 5;

function generateResetCode() {
  return (crypto.randomInt(0, 1_000_000)).toString().padStart(6, '0');
}

app.post('/api/auth/request-reset', async (req, res) => {
  const { email } = req.body || {};
  const genericOk = {
    message: 'If that email is registered, a verification code has been sent.',
    expiresInSeconds: Math.floor(RESET_CODE_TTL_MS / 1000),
  };
  if (!email) return res.json(genericOk);

  const key = email.toLowerCase().trim();
  try {
    const { rows } = await pool.query('SELECT id FROM users WHERE email = $1', [key]);
    if (rows.length > 0) {
      const code = generateResetCode();
      const expiresAt = new Date(Date.now() + RESET_CODE_TTL_MS);
      await pool.query(
        `UPDATE users SET reset_code = $1, reset_code_expires_at = $2, reset_code_attempts = 0
         WHERE id = $3`,
        [code, expiresAt, rows[0].id]
      );
      try {
        const result = await sendResetCode({
          to: key,
          code,
          ttlMinutes: Math.floor(RESET_CODE_TTL_MS / 60000),
        });
        if (!result.ok) console.warn('[request-reset] mailer failed:', result.error?.message || result);
        else if (result.fallback) console.warn('[request-reset] mailer fell back to console — env not configured');
      } catch (err) {
        console.warn('[request-reset] sendResetCode threw:', err && err.message);
      }
    }
  } catch (err) {
    console.error('[request-reset] error:', err.message);
  }
  res.json(genericOk);
});

app.post('/api/auth/reset', async (req, res) => {
  const { email, code, password } = req.body || {};
  if (!email || !code || !password)
    return res.status(400).json({ message: 'Email, code, and new password are required.' });
  if (password.length < 8)
    return res.status(400).json({ message: 'Password must be at least 8 characters.' });

  const key = email.toLowerCase().trim();
  const generic = { status: 400, message: 'Code is invalid or expired.' };

  try {
    const { rows } = await pool.query(
      'SELECT id, reset_code, reset_code_expires_at, reset_code_attempts FROM users WHERE email = $1',
      [key]
    );
    if (rows.length === 0 || !rows[0].reset_code || !rows[0].reset_code_expires_at)
      return res.status(generic.status).json({ message: generic.message });

    const row = rows[0];
    const expiresAt = new Date(row.reset_code_expires_at).getTime();

    if (expiresAt < Date.now()) {
      await pool.query(
        'UPDATE users SET reset_code = NULL, reset_code_expires_at = NULL, reset_code_attempts = 0 WHERE id = $1',
        [row.id]
      );
      return res.status(generic.status).json({ message: generic.message });
    }

    if ((row.reset_code_attempts || 0) >= RESET_CODE_MAX_ATTEMPTS) {
      await pool.query(
        'UPDATE users SET reset_code = NULL, reset_code_expires_at = NULL, reset_code_attempts = 0 WHERE id = $1',
        [row.id]
      );
      return res.status(429).json({ message: 'Too many attempts. Request a new code.' });
    }

    if (String(code).trim() !== row.reset_code) {
      await pool.query(
        'UPDATE users SET reset_code_attempts = reset_code_attempts + 1 WHERE id = $1',
        [row.id]
      );
      return res.status(generic.status).json({ message: generic.message });
    }

    await pool.query(
      `UPDATE users SET password_hash = $1, reset_code = NULL, reset_code_expires_at = NULL,
       reset_code_attempts = 0, session_token = NULL WHERE id = $2`,
      [hashPassword(password), row.id]
    );
    res.setHeader('Set-Cookie', `session=; ${SESSION_OPTS}; Max-Age=0`);
    res.json({
      message: 'Password reset. Please sign in with your new password.',
      redirect: '/?signin=1',
    });
  } catch (err) {
    console.error('[reset] error:', err.message);
    res.status(500).json({ message: 'Failed to reset password.' });
  }
});

// ── Credits / Subscription / Settings ───────────────────────────────────────

function totalCredits(user) {
  return (user.creditsBalance || 0) + (user.creditsPurchased || 0);
}

function publicUserSettings(user) {
  const admin = isAdmin(user);
  return {
    email: user.email,
    username: user.username || (user.email || '').split('@')[0],
    isAdmin: admin,
    isEarlyAdopter: !!user.isEarlyAdopter,
    earlyAdopterNumber: user.earlyAdopterNumber || null,
    subscriptionTier: admin ? 'alpha' : user.subscriptionTier,
    subscriptionStatus: admin ? 'active' : user.subscriptionStatus,
    trialEndsAt: user.trialEndsAt,
    subscriptionEndsAt: user.subscriptionEndsAt,
    annualPlan: !!user.annualPlan,
    creditsBalance: admin ? 9999 : (user.creditsBalance || 0),
    creditsPurchased: admin ? 9999 : (user.creditsPurchased || 0),
    creditsResetDate: user.creditsResetDate,
    jobberSkills: user.jobberSkills || [],
    defaultDataSource: user.defaultDataSource || 'pump',
    notificationPrefs: user.notificationPrefs || {},
    activeJobberSession: user.activeJobberSession || null,
    creditHistory: (user.creditHistory || []).slice(0, 10),
    googleUserId: user.googleUserId || null,
  };
}

// Credits ────────────────────────────────────────────────────────────────────

app.get('/api/credits', requireAuth, (req, res) => {
  const u = req.user;
  const admin = isAdmin(u);
  res.json({
    balance: admin ? 9999 : (u.creditsBalance || 0),
    purchased: admin ? 9999 : (u.creditsPurchased || 0),
    resetDate: u.creditsResetDate,
    tier: admin ? 'alpha' : u.subscriptionTier,
    isAdmin: admin,
  });
});

app.post('/api/credits/deduct', requireAuth, async (req, res) => {
  const { projectHandle } = req.body || {};
  if (!projectHandle || typeof projectHandle !== 'string')
    return res.status(400).json({ error: 'projectHandle required' });
  const handle = projectHandle.replace(/^@/, '').toLowerCase().trim();

  try {
    const { rows } = await pool.query(
      `SELECT u.id, u.active_jobber_session, c.balance, c.purchased
       FROM users u JOIN credits c ON c.user_id = u.id
       WHERE u.email = $1`,
      [req.user.email]
    );
    if (rows.length === 0) return res.status(401).json({ error: 'unauthorized' });
    const row = rows[0];

    if (isAdmin(req.user)) {
      const sessionId = crypto.randomBytes(8).toString('hex');
      const activeSession = { projectHandle: handle, sessionId, startedAt: new Date().toISOString() };
      await pool.query('UPDATE users SET active_jobber_session = $1 WHERE id = $2',
        [activeSession, row.id]);
      return res.json({ ok: true, newBalance: 9999, sessionId, admin: true });
    }

    const activeSession = row.active_jobber_session;
    if (activeSession && activeSession.projectHandle === handle) {
      return res.json({
        ok: true,
        newBalance: (row.balance || 0) + (row.purchased || 0),
        sessionId: activeSession.sessionId,
        reused: true,
      });
    }

    const total = (row.balance || 0) + (row.purchased || 0);
    if (total <= 0)
      return res.status(402).json({ error: 'no_credits', upgradeUrl: '/settings#billing' });

    let newBalance = row.balance || 0;
    let newPurchased = row.purchased || 0;
    if (newBalance > 0) newBalance--;
    else newPurchased = Math.max(0, newPurchased - 1);

    const sessionId = crypto.randomBytes(8).toString('hex');
    const newSession = { projectHandle: handle, sessionId, startedAt: new Date().toISOString() };

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        'UPDATE credits SET balance = $1, purchased = $2 WHERE user_id = $3',
        [newBalance, newPurchased, row.id]
      );
      await client.query(
        'UPDATE users SET active_jobber_session = $1 WHERE id = $2',
        [newSession, row.id]
      );
      await client.query(
        'INSERT INTO credit_txns (user_id, amount, reason) VALUES ($1, -1, $2)',
        [row.id, `jobber_session:${handle}`]
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    return res.json({ ok: true, newBalance: newBalance + newPurchased, sessionId });
  } catch (err) {
    console.error('[credits/deduct] error:', err.message);
    res.status(500).json({ error: 'server_error' });
  }
});

// TODO: integrate Stripe / Solana Pay here. For now this is a placeholder so
// the frontend can be wired end-to-end without taking real payment.
app.post('/api/credits/purchase', requireAuth, (req, res) => {
  const { pack } = req.body || {};
  const valid = new Set(['5', '15', '50']);
  if (!valid.has(String(pack))) return res.status(400).json({ error: 'invalid_pack' });
  res.json({ ok: true, message: 'Payment coming soon' });
});

// Subscription ───────────────────────────────────────────────────────────────

app.get('/api/subscription', requireAuth, (req, res) => {
  const u = req.user;
  const admin = isAdmin(u);
  res.json({
    tier: admin ? 'alpha' : u.subscriptionTier,
    status: admin ? 'active' : u.subscriptionStatus,
    trialEndsAt: u.trialEndsAt,
    subscriptionEndsAt: u.subscriptionEndsAt,
    annualPlan: !!u.annualPlan,
    creditsBalance: admin ? 9999 : (u.creditsBalance || 0),
    isEarlyAdopter: !!u.isEarlyAdopter,
    earlyAdopterNumber: u.earlyAdopterNumber || null,
    isAdmin: admin,
  });
});

// TODO: integrate Stripe / Solana Pay here.
app.post('/api/subscription/upgrade', requireAuth, (req, res) => {
  const { tier, annual } = req.body || {};
  const valid = new Set(['starter', 'pro', 'alpha']);
  if (!valid.has(String(tier))) return res.status(400).json({ error: 'invalid_tier' });
  res.json({ ok: true, message: 'Payment coming soon', requestedTier: tier, annual: !!annual });
});

// Settings ───────────────────────────────────────────────────────────────────

app.get('/api/settings', requireAuth, async (req, res) => {
  try {
    const { rows: txns } = await pool.query(
      'SELECT amount, reason, created_at FROM credit_txns WHERE user_id = $1 ORDER BY created_at DESC LIMIT 10',
      [req.user.id]
    );
    const creditHistory = txns.map(t => ({
      ts: t.created_at ? t.created_at.toISOString() : null,
      action: t.amount < 0 ? 'deduct' : 'add',
      amount: t.amount,
      reason: t.reason,
    }));
    res.json(publicUserSettings({ ...req.user, creditHistory }));
  } catch (err) {
    console.error('[settings] error:', err.message);
    res.status(500).json({ error: 'server_error' });
  }
});

app.post('/api/settings/profile', requireAuth, async (req, res) => {
  const { username, email } = req.body || {};
  try {
    if (typeof username === 'string') {
      const clean = username.trim().slice(0, 40);
      if (clean) await pool.query('UPDATE users SET username = $1 WHERE id = $2', [clean, req.user.id]);
    }
    if (typeof email === 'string') {
      const nextKey = email.toLowerCase().trim();
      if (nextKey && nextKey !== req.user.email) {
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(nextKey))
          return res.status(400).json({ error: 'invalid_email' });
        const { rows } = await pool.query('SELECT id FROM users WHERE email = $1', [nextKey]);
        if (rows.length > 0) return res.status(409).json({ error: 'email_taken' });
        await pool.query('UPDATE users SET email = $1 WHERE id = $2', [nextKey, req.user.id]);
      }
    }
    res.json({ ok: true });
  } catch (err) {
    console.error('[settings/profile] error:', err.message);
    res.status(500).json({ error: 'server_error' });
  }
});

app.post('/api/settings/password', requireAuth, async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (!currentPassword || !newPassword) return res.status(400).json({ error: 'missing_fields' });
  if (newPassword.length < 8) return res.status(400).json({ error: 'password_too_short' });

  try {
    const { rows } = await pool.query('SELECT password_hash FROM users WHERE id = $1', [req.user.id]);
    if (rows.length === 0) return res.status(401).json({ error: 'unauthorized' });
    if (!verifyPassword(currentPassword, rows[0].password_hash))
      return res.status(401).json({ error: 'wrong_password' });
    await pool.query('UPDATE users SET password_hash = $1 WHERE id = $2',
      [hashPassword(newPassword), req.user.id]);
    res.json({ ok: true });
  } catch (err) {
    console.error('[settings/password] error:', err.message);
    res.status(500).json({ error: 'server_error' });
  }
});

app.post('/api/settings/jobber-skills', requireAuth, async (req, res) => {
  const { skills } = req.body || {};
  if (!Array.isArray(skills)) return res.status(400).json({ error: 'skills_array_required' });
  const allowed = new Set(['Community Manager', 'Shiller', 'Meme Creator', 'Moderator']);
  const clean = skills.filter(s => typeof s === 'string' && allowed.has(s)).slice(0, 10);

  try {
    await pool.query('UPDATE users SET jobber_skills = $1 WHERE id = $2', [clean, req.user.id]);
    res.json({ ok: true, skills: clean });
  } catch (err) {
    console.error('[settings/jobber-skills] error:', err.message);
    res.status(500).json({ error: 'server_error' });
  }
});

app.post('/api/settings/preferences', requireAuth, async (req, res) => {
  const { defaultDataSource, notifications } = req.body || {};
  try {
    const parts = [];
    const params = [];
    if (typeof defaultDataSource === 'string') {
      const allowed = new Set(['pump', 'dex', 'xjob']);
      if (allowed.has(defaultDataSource)) {
        params.push(defaultDataSource);
        parts.push(`default_data_source = $${params.length}`);
      }
    }
    if (notifications && typeof notifications === 'object') {
      params.push(JSON.stringify(notifications));
      parts.push(`notification_prefs = notification_prefs || $${params.length}::jsonb`);
    }
    if (parts.length > 0) {
      params.push(req.user.id);
      await pool.query(`UPDATE users SET ${parts.join(', ')} WHERE id = $${params.length}`, params);
    }
    res.json({ ok: true });
  } catch (err) {
    console.error('[settings/preferences] error:', err.message);
    res.status(500).json({ error: 'server_error' });
  }
});

// ── Monthly credit reset cron ───────────────────────────────────────────────
//
// Runs hourly. For each non-admin user whose last_reset_at date has passed,
// refill their monthly allowance (capped by tier rollover rule).
// Purchased credits are never touched.

async function runMonthlyResetSweep() {
  try {
    const now = new Date();
    const adminList = [...ADMIN_EMAILS];
    const { rows } = await pool.query(
      `SELECT u.id, c.balance, s.plan AS tier
       FROM users u
       JOIN credits c ON c.user_id = u.id
       JOIN subscriptions s ON s.user_id = u.id
       WHERE c.last_reset_at <= $1
         AND u.email <> ALL($2::text[])`,
      [now.toISOString().slice(0, 10), adminList]
    );
    if (rows.length === 0) return;
    let touched = 0;
    for (const row of rows) {
      const tier = row.tier || 'free';
      const allowance = TIER_ALLOWANCE[tier] ?? 3;
      const stackCap = TIER_MAX_STACK[tier] ?? 6;
      const carry = Math.min(row.balance || 0, allowance);
      const newBalance = Math.min(allowance + carry, stackCap);
      await pool.query(
        'UPDATE credits SET balance = $1, last_reset_at = $2 WHERE user_id = $3',
        [newBalance, firstOfNextMonthISO(now), row.id]
      );
      touched++;
    }
    if (touched > 0) console.log(`[credits] monthly reset applied to ${touched} user(s)`);
  } catch (err) {
    console.warn('[credits] monthly reset sweep failed:', err && err.message);
  }
}

runMonthlyResetSweep();
setInterval(runMonthlyResetSweep, 60 * 60 * 1000);

// ─────────────────────────────────────────────────────────────────────────────

// ── Google authentication (parallel to email/password above) ─────────────────
//
// Google ID tokens are self-contained JWTs — once verified via JWKS they already
// carry email + name + picture + sub, so no REST lookup is needed (unlike
// Privy, which required a second call to /users/{id}). The /verify route
// receives the ID token from Google Identity Services on the client, verifies
// signature/issuer/audience, upserts the user by email, and sets the same
// cookie session everything else already uses.

function shapeGoogleUser(payload) {
  if (!payload || typeof payload !== 'object') return null;
  return {
    userId: payload.sub,
    email: payload.email || null,
    emailVerified: !!payload.email_verified,
    name: payload.name || null,
    picture: payload.picture || null,
    createdAt: null,
  };
}

app.post('/api/auth/google/verify', async (req, res) => {
  const token = (req.body && (req.body.credential || req.body.token)) ||
                (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  if (!token) return res.status(400).json({ error: 'missing_token' });
  try {
    const payload = await verifyGoogleToken(token);
    const shaped = shapeGoogleUser(payload);

    if (shaped && shaped.email) {
      const key = shaped.email.toLowerCase().trim();
      const { rows } = await pool.query('SELECT id FROM users WHERE email = $1', [key]);
      const sessionToken = crypto.randomBytes(32).toString('hex');

      if (rows.length === 0) {
        const now = new Date();
        const { rows: [{ n: userCount }] } = await pool.query('SELECT COUNT(*)::int AS n FROM users');
        const count = userCount + 1;
        const earlyAdopter = count <= EARLY_ADOPTER_CAP;
        const trialEndsAt = new Date(now.getTime() + TRIAL_DAYS * 86400000);
        const creditsBalance = earlyAdopter ? EARLY_ADOPTER_BONUS : 3;

        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const { rows: [user] } = await client.query(
            `INSERT INTO users (email, is_early_adopter, early_adopter_number, created_at,
                                session_token, google_user_id)
             VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
            [key, earlyAdopter, earlyAdopter ? count : null, now, sessionToken, payload.sub]
          );
          await client.query(
            `INSERT INTO subscriptions (user_id, plan, status, trial_ends_at)
             VALUES ($1, 'free', 'trial', $2)`,
            [user.id, trialEndsAt]
          );
          await client.query(
            `INSERT INTO credits (user_id, balance, purchased, last_reset_at)
             VALUES ($1, $2, 0, $3)`,
            [user.id, creditsBalance, firstOfNextMonthISO(now)]
          );
          await client.query('COMMIT');
        } catch (err) {
          await client.query('ROLLBACK');
          throw err;
        } finally {
          client.release();
        }
      } else {
        await pool.query(
          'UPDATE users SET google_user_id = $1, session_token = $2 WHERE id = $3',
          [payload.sub, sessionToken, rows[0].id]
        );
      }
      res.setHeader('Set-Cookie', `session=${sessionToken}; ${SESSION_OPTS}`);
    }

    res.json({ authenticated: true, user: shaped });
  } catch (err) {
    if (err && err.code === 'GOOGLE_NOT_CONFIGURED') {
      return res.status(503).json({ error: 'google_not_configured' });
    }
    return res.status(401).json({ error: 'invalid_google_token', detail: err && err.message });
  }
});

app.get('/api/auth/google/me', requireGoogleAuth, async (req, res) => {
  res.json({ authenticated: true, user: shapeGoogleUser(req.googleUser.raw) });
});

// Public Google client id is safe to expose — it's designed to be on the client.
app.get('/api/config', (req, res) => {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  res.json({
    googleClientId: (clientId && clientId !== 'your_google_client_id_here') ? clientId : null,
  });
});

// Temporary diagnostic — confirms DB connectivity + schema without leaking
// secrets. Returns the host/port the pool is pointing at (no credentials)
// and tries a SELECT 1 plus row counts on the auth tables.
// Safe to remove once pxxl migration is verified.
app.get('/api/debug/db', async (req, res) => {
  const out = { ok: false };
  try {
    const u = new URL(process.env.DATABASE_URL || 'postgres://_/_');
    out.host = u.hostname;
    out.port = u.port;
    out.database = u.pathname.replace(/^\//, '');
    out.sslMode = pool.options && pool.options.ssl ? 'on' : 'off';
  } catch (e) { out.urlParseError = e.message; }
  try {
    const { rows: [{ one }] } = await pool.query('SELECT 1 AS one');
    out.selectOne = one === 1;
  } catch (e) {
    out.selectOneError = e.message;
    return res.status(500).json(out);
  }
  try {
    const tables = ['users', 'subscriptions', 'credits', 'credit_txns'];
    out.counts = {};
    for (const t of tables) {
      try {
        const { rows: [{ n }] } = await pool.query(`SELECT COUNT(*)::int AS n FROM ${t}`);
        out.counts[t] = n;
      } catch (e) {
        out.counts[t] = `ERROR: ${e.message}`;
      }
    }
  } catch (e) { out.countsError = e.message; }
  out.ok = true;
  res.json(out);
});

// Env var presence check — never reveals values, just whether each is set.
// Tells us at a glance whether upstream APIs (Groq/Apify/Telegram/GMGN) will
// actually function on the deployed instance.
app.get('/api/debug/env', (req, res) => {
  const present = (k) => {
    const v = process.env[k];
    return !!(v && v.trim() && !/^your_/i.test(v));
  };
  const keys = [
    'DATABASE_URL',
    'GROQ_API_KEY',
    'GROQ_API_KEY_BACKUP',
    'RAPIDAPI_KEY',
    'JSEARCH_API_KEY',
    'WEB3_JOBS_API_KEY',
    'GMGN_API_KEY',
    'TELEGRAM_BOT_TOKEN',
    'TELEGRAM_PUBLIC_CHANNEL_ID',
    'TELEGRAM_PRIVATE_CHANNEL_ID',
    'TELEGRAM_PUBLIC_CHANNEL_USERNAME',
    'GOOGLE_CLIENT_ID',
    'GMAIL_USER',
    'GMAIL_APP_PASSWORD',
    'FROM_EMAIL',
  ];
  const out = {};
  for (const k of keys) out[k] = present(k);
  res.json(out);
});

// Live upstream probe — hits DexScreener and Pump.fun with the same shape
// the scanner uses, returns counts so we can see whether the network path
// works from pxxl's container without waiting for the 5-min scan cycle.
app.get('/api/debug/upstream', async (req, res) => {
  const out = {};
  // Mirror the headers the real ingest code uses — Cloudflare rejects
  // requests without a real-looking User-Agent.
  const headers = { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' };
  // Capture both err.message and the unwrapped cause chain so we can tell
  // ENOTFOUND vs ECONNRESET vs certificate failure vs body stream truncation.
  function snapErr(e) {
    const out = { error: e && e.message };
    if (e && e.cause) {
      out.causeCode = e.cause.code || e.cause.name || null;
      out.causeMessage = e.cause.message || null;
      if (Array.isArray(e.cause.errors)) {
        out.causeAttempts = e.cause.errors.map(x => ({ code: x.code, address: x.address, port: x.port, message: x.message }));
      }
    }
    return out;
  }
  async function probe(label, url, extraHeaders) {
    try {
      const r = await fetch(url, { timeout: 10000, headers: { ...headers, ...(extraHeaders || {}) } });
      const row = { status: r.status, ok: r.ok };
      if (r.ok) {
        const j = await r.json().catch(() => null);
        row.itemCount = Array.isArray(j) ? j.length : (j && Array.isArray(j.pairs) ? j.pairs.length : 0);
      }
      out[label] = row;
    } catch (e) { out[label] = snapErr(e); }
  }
  await probe('dexscreener', 'https://api.dexscreener.com/token-profiles/latest/v1');
  await probe('pumpfun', `https://frontend-api-v3.pump.fun/coins?offset=0&limit=10&sort=created_timestamp&order=DESC&includeNsfw=false&_=${Date.now()}`);
  // Two control probes — if these also fail, it's a pxxl egress problem, not
  // a Cloudflare-specific block.
  await probe('rugcheck', 'https://api.rugcheck.xyz/v1/tokens/So11111111111111111111111111111111111111112/report');
  await probe('jupiter', 'https://lite-api.jup.ag/tokens/v2/recent');
  if (process.env.RAPIDAPI_KEY) {
    try {
      const r = await fetch('https://twitter-api45.p.rapidapi.com/search.php?query=solana&search_type=Latest', {
        timeout: 10000,
        headers: {
          'X-RapidAPI-Key': process.env.RAPIDAPI_KEY,
          'X-RapidAPI-Host': 'twitter-api45.p.rapidapi.com',
        },
      });
      out.rapidapi = { status: r.status, ok: r.ok };
    } catch (e) { out.rapidapi = snapErr(e); }
  } else {
    out.rapidapi = { skipped: 'no RAPIDAPI_KEY' };
  }
  res.json(out);
});

// Aggregate win-rate for the AI-gated PRIVATE channel. The public leaderboard
// deliberately mirrors only tg-public (premium calls stay private), which left
// the conviction gate — the entire point of the private product — with no
// measured feedback loop, so the "65-75% win rate" target was an assertion, not
// a measurement. This reports aggregate COUNTS ONLY (no CAs, no symbols), so the
// operator can verify whether the gate hits its target without leaking which
// tokens were called. Mirrors the leaderboard's win = WIN/(WIN+LOSS) convention.
function buildPrivateStats() {
  const cutoff = Date.now() - LEADERBOARD_WINDOW_MS;
  const mkBucket = () => ({ calls: 0, wins: 0, losses: 0, open: 0, expired: 0 });
  const buckets = { 'VERY BULLISH': mkBucket(), 'RUNNER CANDIDATE': mkBucket() };
  const all = mkBucket();
  const tally = (t) => {
    t.calls++;
    if (t._o === 'WIN') t.wins++;
    else if (t._o === 'LOSS') t.losses++;
    else if (t._o === 'EXPIRED') t.expired++;
    else t.open++;
  };
  for (const rec of callsIndex.values()) {
    if (rec.source !== 'tg-private') continue;
    if (rec.ts < cutoff) continue;
    all._o = rec.outcome; tally(all);
    const b = buckets[rec.verdict];
    if (b) { b._o = rec.outcome; tally(b); }
  }
  const winRate = (t) => { const d = t.wins + t.losses; return d > 0 ? Math.round((t.wins / d) * 1000) / 1000 : null; };
  const clean = (t) => ({ calls: t.calls, wins: t.wins, losses: t.losses, open: t.open, expired: t.expired, winRate: winRate(t) });
  return {
    windowDays: Math.round(LEADERBOARD_WINDOW_MS / 86400000),
    all: clean(all),
    'VERY BULLISH': clean(buckets['VERY BULLISH']),
    'RUNNER CANDIDATE': clean(buckets['RUNNER CANDIDATE']),
  };
}

// ── Weekly private PnL report ────────────────────────────────────────────────
// At each week boundary we post a recap to the PRIVATE channel: every conviction
// call from the week that just ended, with its peak PnL, then a graded winners
// section for everything that traded over +100% (2x). PnL is measured against
// mcAtPost (real MC at call time), the same base the grader and the public PnL
// replies use, so all three surfaces always agree.
const WEEKLY_REPORT_STATE_KEY = 'weekly_private_report_week';

// Monday 00:00 UTC of the week containing `date`.
function mondayOfWeekUTC(date) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dow = d.getUTCDay();               // 0=Sun .. 6=Sat
  d.setUTCDate(d.getUTCDate() + (dow === 0 ? -6 : 1 - dow));
  return d;
}
function isoDateUTC(d) { return d.toISOString().slice(0, 10); }
function fmtDayUTC(ms) {
  return new Date(ms).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' });
}
// Key (Monday date) of the most-recently-COMPLETED week at `now` — i.e. the week
// that ended at the boundary we just crossed. Constant through the current week,
// advancing each Monday, which is what makes the once-per-week fire idempotent.
function lastCompletedWeekKey(now) {
  const prevMon = mondayOfWeekUTC(now);
  prevMon.setUTCDate(prevMon.getUTCDate() - 7);
  return isoDateUTC(prevMon);
}

// Build the recap for the week starting at `weekKey` (a Monday date string).
// Returns null when the channel had no private calls that week.
function buildWeeklyPrivateReport(weekKey) {
  const start = Date.parse(`${weekKey}T00:00:00.000Z`);
  if (!Number.isFinite(start)) return null;
  const end = start + 7 * 86400000;

  const calls = [];
  for (const rec of callsIndex.values()) {
    if (rec.source !== 'tg-private') continue;
    if (!(rec.ts >= start && rec.ts < end)) continue;
    const base = rec.mcAtPost || rec.entryMc;
    if (!base) continue;
    const peakMult = (rec.peakMc || base) / base;
    calls.push({
      symbol: rec.symbol || '?',
      verdict: rec.verdict,
      outcome: rec.outcome || 'OPEN',
      peakMult,
      peakPnl: (peakMult - 1) * 100,
      isWinner: peakMult >= 2,   // "over 100%" PnL == 2x the call-time MC
    });
  }
  if (calls.length === 0) return null;

  calls.sort((a, b) => b.peakMult - a.peakMult);
  const winners = calls.filter(c => c.isWinner);
  const others = calls.filter(c => !c.isWinner);
  const total = calls.length;
  const hitRate = winners.length / total;
  const best = calls[0];
  const avgPnl = calls.reduce((s, c) => s + c.peakPnl, 0) / total;
  const grade = hitRate >= 0.70 ? 'A' : hitRate >= 0.55 ? 'B' : hitRate >= 0.40 ? 'C' : hitRate >= 0.25 ? 'D' : 'F';
  const avgStr = `${avgPnl >= 0 ? '+' : ''}${Math.round(avgPnl)}%`;

  const WIN_CAP = 25, OTHER_CAP = 15;
  const winLines = winners.slice(0, WIN_CAP).map(c =>
    `✅ $${tgEscapeHtml(c.symbol)} — <b>${tgFormatPnlPct(c.peakMult)}</b> (${c.peakMult.toFixed(1)}x)`);
  if (winners.length > WIN_CAP) winLines.push(`…and ${winners.length - WIN_CAP} more`);

  const otherLines = others.slice(0, OTHER_CAP).map(c => {
    const tag = c.outcome === 'LOSS' ? '❌' : c.outcome === 'EXPIRED' ? '⌛' : '⚪';
    const note = c.outcome === 'LOSS' ? ' (invalidated)' : c.outcome === 'EXPIRED' ? ' (expired)' : ' (open)';
    return `${tag} $${tgEscapeHtml(c.symbol)} — ${tgFormatPnlPct(c.peakMult)}${note}`;
  });
  if (others.length > OTHER_CAP) otherLines.push(`…and ${others.length - OTHER_CAP} more`);

  const year = new Date(start).getUTCFullYear();
  const blocks = [
    `📊 <b>WEEKLY CONVICTION REPORT</b>`,
    `Week of ${fmtDayUTC(start)} – ${fmtDayUTC(end - 1)}, ${year} · private calls`,
    `${total} calls · <b>${winners.length} hit 2x+</b> (${Math.round(hitRate * 100)}%) · Week grade: <b>${grade}</b>\nAvg peak PnL ${avgStr} · Best $${tgEscapeHtml(best.symbol)} ${tgFormatPnlPct(best.peakMult)}`,
    `🏆 <b>100%+ CLUB</b> — graded winners (peaked over 2x)\n${winLines.length ? winLines.join('\n') : 'none this week'}`,
  ];
  if (otherLines.length) blocks.push(`📉 <b>Under 100%</b>\n${otherLines.join('\n')}`);
  blocks.push(`<i>Peak PnL measured from market cap at call time. Premium subscribers only — NFA.</i>`);

  return { weekKey, text: blocks.join('\n\n'), total, winners: winners.length, hitRate, grade };
}

async function sendWeeklyPrivateReport(weekKey) {
  const channelId = process.env.TELEGRAM_PRIVATE_CHANNEL_ID;
  if (!channelId) { console.warn('[weekly] no TELEGRAM_PRIVATE_CHANNEL_ID — cannot send'); return false; }
  const report = buildWeeklyPrivateReport(weekKey);
  if (!report) { console.log(`[weekly] no private calls for week ${weekKey} — nothing to send`); return false; }
  try {
    await tgPostMessage({ channelId, text: report.text, disablePreview: true });
    console.log(`[weekly] sent week ${weekKey}: ${report.total} calls, ${report.winners} winners, grade ${report.grade}`);
    return true;
  } catch (err) {
    if (err && err.name === 'TelegramRateLimitError') {
      console.warn(`[weekly] 429 — retry after ${err.retryAfter}s`);
    } else {
      console.warn('[weekly] post failed:', err && err.message);
    }
    return false;
  }
}

// Idempotent week-boundary check — safe to call on any interval. Fires the recap
// for the just-completed week exactly once, persisting the week marker so a
// redeploy can't double-post.
async function maybeSendWeeklyReport() {
  if (!process.env.TELEGRAM_BOT_TOKEN || !process.env.TELEGRAM_PRIVATE_CHANNEL_ID) return;
  const wk = lastCompletedWeekKey(new Date());
  const last = await getAppState(WEEKLY_REPORT_STATE_KEY);
  if (last === wk) return;  // already handled this week
  if (last == null) {
    // First run ever: seed the marker so we don't blast a recap for a week that
    // ended before this feature existed. Real reports begin at the next boundary.
    await setAppState(WEEKLY_REPORT_STATE_KEY, wk);
    console.log(`[weekly] seeded marker at ${wk} (no report on first run)`);
    return;
  }
  await sendWeeklyPrivateReport(wk);
  // Advance the marker whether or not there were calls, so an empty week doesn't
  // retry every check.
  await setAppState(WEEKLY_REPORT_STATE_KEY, wk);
}

// Weekly-report inspector / manual trigger. Guarded by the internal secret since
// it can post to the private channel. Default is a dry run that returns the
// rendered text. Pass ?send=1 to actually post; ?week=YYYY-MM-DD to target a
// specific week (Monday date), otherwise the just-completed week is used.
app.get('/api/debug/weekly-report', requireInternalSecret, async (req, res) => {
  const wk = /^\d{4}-\d{2}-\d{2}$/.test(req.query.week || '')
    ? req.query.week
    : lastCompletedWeekKey(new Date());
  const report = buildWeeklyPrivateReport(wk);
  if (req.query.send === '1') {
    const sent = await sendWeeklyPrivateReport(wk);
    if (sent) await setAppState(WEEKLY_REPORT_STATE_KEY, wk);
    return res.json({
      week: wk, sent,
      summary: report ? { total: report.total, winners: report.winners, grade: report.grade } : null,
    });
  }
  return res.json({
    week: wk, dryRun: true,
    summary: report ? { total: report.total, winners: report.winners, hitRate: report.hitRate, grade: report.grade } : 'no private calls this week',
    text: report ? report.text : null,
  });
});

// Lightweight win-rate snapshot — the fast feedback loop for "are the gates
// actually working?". Unlike /api/debug/tg-scan this runs NO scan pipeline and
// makes NO external calls; it just tallies the in-memory call index. Returns
// private (per-verdict, via buildPrivateStats) AND public stream win rates, plus
// a private score-band breakdown so the score floors can be tuned with data.
app.get('/api/debug/win-rate', (req, res) => {
  const cutoff = Date.now() - LEADERBOARD_WINDOW_MS;
  const mkBucket = () => ({ calls: 0, wins: 0, losses: 0, open: 0, expired: 0 });
  const winRate = (t) => { const d = t.wins + t.losses; return d > 0 ? Math.round((t.wins / d) * 1000) / 1000 : null; };
  const clean = (t) => ({ ...t, winRate: winRate(t) });
  const tally = (t, outcome) => {
    t.calls++;
    if (outcome === 'WIN') t.wins++;
    else if (outcome === 'LOSS') t.losses++;
    else if (outcome === 'EXPIRED') t.expired++;
    else t.open++;
  };

  // Public stream (trending firehose) — separate quality signal from private.
  const pub = mkBucket();
  // Private score bands — shows whether the 70 floor (and 50 runner floor) are
  // set right: if the 50-69 band wins at target rate, the floor is too strict.
  const bands = { '<50': mkBucket(), '50-69': mkBucket(), '70-84': mkBucket(), '85-100': mkBucket(), 'no-score': mkBucket() };
  const bandOf = (s) => !Number.isFinite(s) ? 'no-score' : s < 50 ? '<50' : s < 70 ? '50-69' : s < 85 ? '70-84' : '85-100';

  for (const rec of callsIndex.values()) {
    if (rec.ts < cutoff) continue;
    const outcome = rec.outcome || 'OPEN';
    if (rec.source === 'tg-public') tally(pub, outcome);
    else if (rec.source === 'tg-private') tally(bands[bandOf(rec.score)], outcome);
  }

  return res.json({
    windowDays: Math.round(LEADERBOARD_WINDOW_MS / 86400000),
    note: 'winRate = wins / (wins + losses); open & expired excluded from the denominator',
    private: buildPrivateStats(),
    privateScoreBands: Object.fromEntries(Object.entries(bands).map(([k, v]) => [k, clean(v)])),
    public: clean(pub),
    gates: {
      privateMinScore: TG_PRIVATE_MIN_SCORE,
      privateMinRunnerScore: TG_PRIVATE_MIN_RUNNER_SCORE,
      privateVerdicts: [...TG_PRIVATE_VERDICTS],
      adversarialRefute: TG_PRIVATE_ADVERSARIAL,
      refuteVotes: TG_PRIVATE_REFUTE_VOTES,
    },
  });
});

// Telegram scanner diagnostic: runs the real scan pipeline once and reports
// each stage's counts + sample data, without actually posting to Telegram.
// Use this when posts stop appearing to find which gate is rejecting tokens.
app.get('/api/debug/tg-scan', async (req, res) => {
  const result = {
    config: {
      hasBotToken: !!process.env.TELEGRAM_BOT_TOKEN,
      hasPublicChannel: !!process.env.TELEGRAM_PUBLIC_CHANNEL_ID,
      hasPrivateChannel: !!process.env.TELEGRAM_PRIVATE_CHANNEL_ID,
      ageMinSec: TG_AGE_MIN_MS / 1000,
      ageMaxSec: TG_AGE_MAX_MS / 1000,
      liqFloorUsd: TG_LIQ_FLOOR_USD,
      liqCeilingUsd: TG_LIQ_CEILING_USD,
      mcapFloorUsd: TG_MCAP_FLOOR_USD,
      mcapCeilingUsd: TG_MCAP_CEILING_USD,
      milestones: TG_MILESTONES,
      maxAiEvalsPerScan: TG_MAX_AI_EVALS_PER_SCAN,
      maxPublicPostsPerScan: TG_MAX_PUBLIC_POSTS_PER_SCAN,
      privateVerdicts: [...TG_PRIVATE_VERDICTS],
      privateMinScore: TG_PRIVATE_MIN_SCORE,
      privateRequirePostGrad: TG_PRIVATE_REQUIRE_POST_GRAD,
      privateAdversarial: TG_PRIVATE_ADVERSARIAL,
      privateRefuteVotes: TG_PRIVATE_REFUTE_VOTES,
      privateDailyCap: TG_PRIVATE_DAILY_CAP,
      publicDailyCap: TG_PUBLIC_DAILY_CAP,
      privateDayState: { ...tgPrivateDay, remaining: tgPrivateDailyRemaining() },
      publicDayState: { ...tgPublicDay, remaining: tgPublicDailyRemaining() },
      scanSeenSize: tgScanSeen.size,
      aiSeenSize: tgAiSeen.size,
      callsByCaSize: callsByCA.size,
    },
    // Measured win-rate of the AI-gated private stream (aggregate counts only).
    // This is the feedback loop for whether the conviction gate actually works.
    privateStats: buildPrivateStats(),
    // Scanner liveness — the fast answer to "is the 24/7 scanner alive and posting?"
    liveness: (() => {
      const now = Date.now();
      const ago = (t) => (t ? Math.round((now - t) / 1000) : null);
      return {
        uptimeSec: ago(tgLiveness.startedAt),
        totalSweeps: tgLiveness.totalSweeps,
        lastScanAgoSec: ago(tgLiveness.lastScanAt),
        lastPublicPostAgoSec: ago(tgLiveness.lastPublicPostAt),
        lastScanResult: tgLiveness.lastScanResult,
        lastScanError: tgLiveness.lastScanError,
        // Stale if the scan loop hasn't completed within ~3 scan intervals.
        scanStale: tgLiveness.lastScanAt ? (now - tgLiveness.lastScanAt) > (3 * TG_SCAN_INTERVAL_MS) : true,
      };
    })(),
  };
  try {
    const payload = await _runFetchAndIngest('pump', '', { pumpSort: 'created_timestamp' });
    const items = Array.isArray(payload && payload.items) ? payload.items : [];
    result.fetch = { ok: true, itemCount: items.length, sort: 'created_timestamp' };
    if (items.length === 0) return res.json(result);

    const now = Date.now();
    const candidates = [];
    const rej = { noCa: 0, seen: 0, alreadyCalled: 0, blocklist: 0, age: 0, liq: 0, mcap: 0 };
    const samples = { age: null, liq: null, mcap: null };
    for (const item of items) {
      if (!item || !item.baseTokenAddress) { rej.noCa++; continue; }
      const ca = item.baseTokenAddress;
      if (tgScanSeen.has(ca)) { rej.seen++; continue; }
      if (callsByCA.has(ca)) { rej.alreadyCalled++; continue; }
      if (GMGN_BLOCKLIST.has(ca)) { rej.blocklist++; continue; }
      const ageMs = item.pairCreatedAt ? (now - Number(item.pairCreatedAt)) : null;
      const liq = Number(item.liquidityUsd || 0);
      const mcap = Number(item.fdv || 0);
      const hasDexData = !!(item.raw && item.raw._hasDexData);
      if (ageMs == null || ageMs < TG_AGE_MIN_MS || ageMs > TG_AGE_MAX_MS) {
        rej.age++;
        if (!samples.age) samples.age = { sym: item.symbol, ageSec: ageMs == null ? null : Math.round(ageMs / 1000), liq, mcap };
        continue;
      }
      // Mirror of scanAndPost(): liq band only when liq is reported; otherwise MC-gated.
      if (liq > 0 && (liq < TG_LIQ_FLOOR_USD || liq > TG_LIQ_CEILING_USD)) {
        rej.liq++;
        if (!samples.liq) samples.liq = { sym: item.symbol, ageSec: Math.round(ageMs / 1000), liq, mcap, hasDexData };
        continue;
      }
      if (mcap < TG_MCAP_FLOOR_USD || mcap > TG_MCAP_CEILING_USD) {
        rej.mcap++;
        if (!samples.mcap) samples.mcap = { sym: item.symbol, ageSec: Math.round(ageMs / 1000), liq, mcap };
        continue;
      }
      candidates.push({ sym: item.symbol, ca, ageSec: Math.round(ageMs / 1000), liq: Math.round(liq), mcap: Math.round(mcap), hasDexData });
    }
    result.filter = { rejects: rej, samples, candidateCount: candidates.length, candidates: candidates.slice(0, 10) };

    // Optional: run AI on top N candidates so we can see the verdict path too.
    if (candidates.length > 0 && req.query.ai === '1') {
      candidates.sort((a, b) => b.liq - a.liq);
      const topN = candidates.slice(0, 3);
      result.ai = [];
      for (const cand of topN) {
        const top = items.find(i => i.baseTokenAddress === cand.ca);
        if (!top) continue;
        try {
          const r = await generateAiSummary([top], `Diag: ${top.symbol} ${top.baseTokenAddress}`);
          const parsed = parseTldr(r && r.summary || '');
          // Public path no longer uses AI — trending tokens post unconditionally.
          // Private path: must pass verdict + score + (when required) post-grad gates.
          const hasDexData = !!(top.hasDexData || (top.raw && top.raw._hasDexData));
          const isGrad = !!top.isGraduated;
          const diagMinScore = parsed.verdict === 'RUNNER CANDIDATE'
            ? TG_PRIVATE_MIN_RUNNER_SCORE
            : TG_PRIVATE_MIN_SCORE;
          const scorePass = !(diagMinScore > 0)
            || (Number.isFinite(parsed.score) && parsed.score >= diagMinScore);
          // RUNNER CANDIDATE is exempt from the post-grad gate (see scan path).
          const postGradPass = !TG_PRIVATE_REQUIRE_POST_GRAD
            || parsed.verdict === 'RUNNER CANDIDATE'
            || hasDexData || isGrad;
          const cheapGatesPass = parsed.parseStatus === 'ok'
            && TG_PRIVATE_VERDICTS.has(parsed.verdict)
            && scorePass
            && postGradPass;
          // Only spend the second Groq call when the candidate would otherwise
          // post AND the caller explicitly opted in with ?refute=1.
          let refute = null;
          if (cheapGatesPass && TG_PRIVATE_ADVERSARIAL && req.query.refute === '1') {
            try { refute = await runAdversarialRefute(top, r && r.summary); }
            catch (e) { refute = { stands: false, reason: `error: ${e && e.message}` }; }
          }
          const refutePass = !TG_PRIVATE_ADVERSARIAL
            || req.query.refute !== '1'
            || (refute && refute.stands);
          const wouldPostPrivate = cheapGatesPass && refutePass;
          result.ai.push({
            sym: cand.sym, ca: cand.ca,
            verdict: parsed.verdict, score: parsed.score, parseStatus: parsed.parseStatus,
            hasDexData, isGrad, scorePass, postGradPass,
            refute: refute ? { stands: refute.stands, votes: `${refute.standsVotes}-${refute.refutedVotes}`, reason: refute.reason } : null,
            wouldPostPrivate,
            summaryPreview: (r && r.summary || '').slice(0, 200),
          });
        } catch (e) {
          result.ai.push({ sym: cand.sym, ca: cand.ca, error: e && e.message });
        }
      }
    }
  } catch (e) {
    result.fetch = { ok: false, error: e && e.message };
  }
  res.json(result);
});

// Telegram post tester: confirms the bot token + channel IDs actually work
// by sending a 1-line test message. Hit with ?channel=public or ?channel=private.
app.get('/api/debug/tg-post', async (req, res) => {
  const channel = (req.query.channel === 'private') ? 'private' : 'public';
  const channelId = channel === 'private'
    ? process.env.TELEGRAM_PRIVATE_CHANNEL_ID
    : process.env.TELEGRAM_PUBLIC_CHANNEL_ID;
  if (!process.env.TELEGRAM_BOT_TOKEN) return res.json({ ok: false, error: 'TELEGRAM_BOT_TOKEN missing' });
  if (!channelId) return res.json({ ok: false, error: `TELEGRAM_${channel.toUpperCase()}_CHANNEL_ID missing` });
  try {
    const r = await tgPostMessage({
      channelId,
      text: `<i>AlphaDegen connectivity test — ${new Date().toISOString()}</i>`,
      disablePreview: true,
    });
    res.json({ ok: true, channel, channelId, messageId: r.messageId });
  } catch (e) {
    res.json({ ok: false, channel, channelId, error: e && e.message, name: e && e.name });
  }
});

// Public leaderboard endpoint — auto-graded AlphaDegen AI track record.
app.get('/api/leaderboard', (req, res) => {
  try {
    const now = Date.now();
    if (leaderboardCache && leaderboardCache.expiresAt > now) {
      return res.json(leaderboardCache.payload);
    }
    const payload = buildLeaderboardPayload();
    leaderboardCache = { payload, expiresAt: now + LEADERBOARD_CACHE_TTL_MS };
    return res.json(payload);
  } catch (err) {
    console.warn('leaderboard build failed:', err && err.message);
    return res.status(500).json({ ok: false, error: 'leaderboard unavailable' });
  }
});

// Persistence health probe — confirms the durable calls store is wired and
// compares in-memory vs Postgres row counts. Use after a redeploy to verify
// the leaderboard survived.
app.get('/api/debug/calls', async (req, res) => {
  const out = {
    dbReady: callsDbReady,
    inMemory: callsIndex.size,
    byCa: callsByCA.size,
  };
  if (callsDbReady) {
    try {
      const { rows } = await pool.query(`
        SELECT COUNT(*)::int AS total,
               COUNT(*) FILTER (WHERE outcome = 'WIN')::int AS wins,
               COUNT(*) FILTER (WHERE outcome = 'LOSS')::int AS losses,
               COUNT(*) FILTER (WHERE outcome = 'OPEN' OR outcome IS NULL)::int AS open
        FROM calls`);
      out.db = rows[0];
    } catch (e) { out.db = { error: e && e.message }; }
  }
  res.json(out);
});

// ─────────────────────────────────────────────────────────────────────────────

// Boot-time: hydrate callsIndex from Postgres (durable, survives redeploys),
// falling back to the local JSONL only when the DB is empty or unavailable.
// On first boot against a fresh DB we backfill whatever was on disk so the
// transition is lossless.
(async () => {
  try { await ensureCallsSchema(); }
  catch (err) { console.warn('[track-record] ensureCallsSchema failed:', err && err.message); }

  let loaded = 0;
  try { loaded = await loadCallsFromDb(); }
  catch (err) { console.warn('[track-record] loadCallsFromDb failed:', err && err.message); }

  // Restore daily caps + pacing clock so a redeploy can't re-open the cap.
  try { await hydrateTgDailyState(); }
  catch (err) { console.warn('[tg-state] hydrate failed:', err && err.message); }

  if (loaded > 0) {
    console.log(`[track-record] loaded ${loaded} calls from Postgres`);
  } else {
    // Empty DB (fresh table) or no DB configured — hydrate from local JSONL.
    try { loadCallsFromDisk(); } catch (err) { console.warn('loadCallsFromDisk failed:', err && err.message); }
    // One-time backfill so the next redeploy survives. No-op without a DB.
    if (callsDbReady && callsIndex.size > 0) {
      let n = 0;
      for (const rec of callsIndex.values()) { persistCall(rec); n++; }
      console.log(`[track-record] backfilled ${n} calls from disk → Postgres`);
    }
  }
})();

setInterval(() => {
  gradeOpenCalls().catch(err => console.warn('[grader] sweep error:', err && err.message));
}, GRADER_INTERVAL_MS).unref();

// Weekly private PnL report. Checked hourly; fires once per week boundary (the
// check is idempotent via a durable week marker). Disabled gracefully when the
// bot token / private channel aren't configured.
if (process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_PRIVATE_CHANNEL_ID) {
  console.log('[weekly] private PnL report scheduler started (hourly boundary check)');
  // Small warm-up so the marker check runs after calls hydrate from the DB.
  setTimeout(() => {
    maybeSendWeeklyReport().catch(err => console.warn('[weekly] init error:', err && err.message));
  }, 30000).unref();
  setInterval(() => {
    maybeSendWeeklyReport().catch(err => console.warn('[weekly] check error:', err && err.message));
  }, 60 * 60 * 1000).unref();
} else {
  console.log('[weekly] private PnL report disabled (need TELEGRAM_BOT_TOKEN + TELEGRAM_PRIVATE_CHANNEL_ID)');
}

// Phase 2: whale-match poller. Disabled gracefully if no API key is configured.
try { loadWhaleMatchesFromDisk(); } catch (err) { console.warn('loadWhaleMatchesFromDisk failed:', err && err.message); }
if (process.env.GMGN_API_KEY) {
  console.log(`[gmgn] poller started, interval ${GMGN_POLL_MS / 1000}s`);
  // Stagger the first poll so it doesn't fire at the same instant as the grader.
  setTimeout(() => {
    pollGmgnAndMatch().catch(err => console.warn('[gmgn] poll error:', err && err.message));
  }, 5000).unref();
  setInterval(() => {
    pollGmgnAndMatch().catch(err => console.warn('[gmgn] poll error:', err && err.message));
  }, GMGN_POLL_MS).unref();
} else {
  console.log('[gmgn] poller disabled (no GMGN_API_KEY)');
}

// ── Liveness + win-rate heartbeat ────────────────────────────────────────────
// tgLiveness was pull-only, so a stalled scanner went unnoticed (the UTC-cap
// stall is the case in point). This PUSHES an alert when (1) the scan loop dies
// or (2) the measured private win rate drifts below target. Alert sink is a
// dedicated monitor channel if configured, else console.error (always logged).
// State-edge de-duped: a persistent condition pings once, and once on recovery.
const TG_MONITOR_CHANNEL_ID = process.env.TELEGRAM_MONITOR_CHANNEL_ID || null;
const TG_HEARTBEAT_INTERVAL_MS = 30 * 60 * 1000;
const TG_WINRATE_TARGET = 0.55;       // alert if private win rate falls below this…
const TG_WINRATE_MIN_SAMPLE = 10;     // …once there are at least this many decided calls
const tgAlertState = { scanStale: false, winRate: false };

async function tgSendAlert(text) {
  console.error(`[heartbeat][ALERT] ${text}`);
  if (!TG_MONITOR_CHANNEL_ID) return;
  try {
    await tgPostMessage({
      channelId: TG_MONITOR_CHANNEL_ID,
      text: `🚨 <b>AlphaDegen monitor</b>\n${tgEscapeHtml(text)}`,
      disablePreview: true,
    });
  } catch (err) {
    console.warn('[heartbeat] alert post failed:', err && err.message);
  }
}

async function tgHeartbeat() {
  if (!process.env.TELEGRAM_BOT_TOKEN) return;  // scanner disabled → nothing to watch
  const now = Date.now();

  // 1) Scan-loop liveness — no sweep in 3× the interval ⇒ the loop died or hung.
  const lastScan = tgLiveness.lastScanAt || tgLiveness.startedAt || 0;
  const scanStale = lastScan > 0 && (now - lastScan) > (3 * TG_SCAN_INTERVAL_MS);
  if (scanStale && !tgAlertState.scanStale) {
    tgAlertState.scanStale = true;
    const errMsg = tgLiveness.lastScanError ? tgLiveness.lastScanError.message : 'none';
    await tgSendAlert(`Scanner STALLED — no scan sweep in ${Math.round((now - lastScan) / 60000)}m. Last error: ${errMsg}`);
  } else if (!scanStale && tgAlertState.scanStale) {
    tgAlertState.scanStale = false;
    await tgSendAlert('Scanner RECOVERED — sweeps resumed.');
  }

  // 2) Private win-rate drift — the self-measuring quality gate.
  try {
    const all = buildPrivateStats().all;
    const decided = all.wins + all.losses;
    if (decided >= TG_WINRATE_MIN_SAMPLE && all.winRate != null) {
      if (all.winRate < TG_WINRATE_TARGET && !tgAlertState.winRate) {
        tgAlertState.winRate = true;
        await tgSendAlert(`Private win rate ${Math.round(all.winRate * 100)}% is BELOW target ${Math.round(TG_WINRATE_TARGET * 100)}% over ${decided} decided calls — gates may need tightening.`);
      } else if (all.winRate >= TG_WINRATE_TARGET && tgAlertState.winRate) {
        tgAlertState.winRate = false;
        await tgSendAlert(`Private win rate recovered to ${Math.round(all.winRate * 100)}%.`);
      }
    }
  } catch (_) { /* stats unavailable — skip this cycle */ }
}

// Phase 3: Telegram autonomous scanner. Disabled gracefully when token missing.
if (process.env.TELEGRAM_BOT_TOKEN) {
  console.log(`[tg-scan] scanner started, interval ${TG_SCAN_INTERVAL_MS / 1000}s`);
  // 15s warm-up so the first scan doesn't race the initial DexScreener cache fill.
  setTimeout(() => {
    scanAndPost().catch(err => console.warn('[tg-scan] init error:', err && err.message));
  }, 15000).unref();
  setInterval(() => {
    scanAndPost().catch(err => {
      console.warn('[tg-scan] sweep error:', err && err.message);
      tgLiveness.lastScanError = { at: Date.now(), message: `sweep threw: ${err && err.message}` };
    });
  }, TG_SCAN_INTERVAL_MS).unref();
  // Conviction pass — mature/graduated tokens for the VERY BULLISH track.
  // Dark until TG_CONVICTION_ENABLED=true (it posts to the live private channel).
  if (TG_CONVICTION_ENABLED) {
    console.log(`[tg-conviction] conviction pass ARMED, interval ${TG_CONVICTION_SCAN_INTERVAL_MS / 1000}s`);
    setTimeout(() => {
      scanConvictionAndPost().catch(err => console.warn('[tg-conviction] init error:', err && err.message));
    }, 45000).unref();
    setInterval(() => {
      scanConvictionAndPost().catch(err => console.warn('[tg-conviction] sweep error:', err && err.message));
    }, TG_CONVICTION_SCAN_INTERVAL_MS).unref();
  } else {
    console.log('[tg-conviction] conviction pass DISABLED (set TG_CONVICTION_ENABLED=true to arm)');
  }
  // Liveness + win-rate heartbeat.
  setInterval(() => { tgHeartbeat().catch(() => {}); }, TG_HEARTBEAT_INTERVAL_MS).unref();
} else {
  console.log('[tg-scan] disabled (no TELEGRAM_BOT_TOKEN)');
}

// ── Process-level crash guards (keep the 24/7 scanner alive) ────────────────
// Node 20 TERMINATES the process on an unhandled promise rejection by default.
// This file has many fire-and-forget async calls (Telegram posts, DB upserts,
// milestone replies); a single un-awaited rejection would silently take the
// scanner down until the host restarts it — which on a sleep-prone tier may be
// never. We log loudly and KEEP RUNNING for rejections (recoverable: the next
// scan sweep retries). For a truly uncaught synchronous exception we log and
// exit non-zero so the platform restarts a clean process rather than limping on
// corrupt state.
process.on('unhandledRejection', (reason) => {
  const msg = reason && reason.stack ? reason.stack : String(reason);
  console.error('[fatal-guard] unhandledRejection (kept alive):', msg);
});
process.on('uncaughtException', (err) => {
  console.error('[fatal-guard] uncaughtException — exiting for clean restart:', err && err.stack || err);
  process.exit(1);
});

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`Backend server listening on port ${PORT}`);
    // Fire-and-forget — never block server startup waiting on the OAuth
    // handshake. Failure here is logged but doesn't crash; sends fail
    // individually instead.
    verifyMailer().catch(() => {});
  });
}

module.exports = app;
// Test-only exports — inert in production (just attaches references to the
// exported app object). Used by local harnesses to exercise the AI analysis
// path without booting the HTTP server or the schedulers.
module.exports._test = { generateAiSummary, buildAiPrompt, buildAiSystemPrompt, detectAnalysisIssues };

