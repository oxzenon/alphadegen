const express = require('express');
const bodyParser = require('body-parser');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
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
const { buildGroundedSentiment } = require('./sentiment-engine');
const { sendResetCode, verifyTransport: verifyMailer } = require('./mailer');
const { requireGoogleAuth, verifyGoogleToken } = require('./middleware/googleAuth');
const pool = require('./db');
const { encrypt: encryptSecret, decrypt: decryptSecret } = require('./crypto-utils');

// @solana/web3.js is only needed by the auto-trade bot. Lazy-require so the rest
// of the server boots even if the dependency isn't installed / the feature is off.
let _solanaWeb3;
function getSolanaWeb3() {
  if (!_solanaWeb3) _solanaWeb3 = require('@solana/web3.js');
  return _solanaWeb3;
}

// Jupiter swap/RPC execution (jupiter.js) — the live-trading seam. A factory,
// not a plain require: jupiter.js must use OUR custom no-keepalive fetch
// wrapper (lite-api.jup.ag is Cloudflare-fronted, same premature-close risk as
// DexScreener), and that wrapper lives here, so we inject it. Lazy like
// getSolanaWeb3: nothing is constructed — no RPC connection, no web3.js load —
// until the first live-money code path (live buy/sell, /withdraw) asks for it.
let _jupiter;
function getJupiter() {
  if (!_jupiter) {
    _jupiter = require('./jupiter').createJupiter({
      fetch,
      // .env.example documents the public mainnet-beta default; mirror it here
      // so a missing key degrades to the documented default, not a boot throw.
      rpcUrl: process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com',
      slippageBps: Number(process.env.AUTO_TRADE_SLIPPAGE_BPS) || 500,
    });
  }
  return _jupiter;
}

const app = express();
const PORT = process.env.PORT || 3000;

const PROD_ORIGIN = 'https://alphadegen.pxxl.run';
const PXXL_PREVIEW_PATTERN = /^https:\/\/[a-zA-Z0-9-]+\.pxxl\.app$/;
function isAllowedOrigin(origin) {
  if (!origin) return false;
  if (origin === PROD_ORIGIN) return true;
  if (PXXL_PREVIEW_PATTERN.test(origin)) return true;
  return false;
}

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (isAllowedOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');
  res.setHeader('Vary', 'Origin');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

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

// Gate for internal/operator-only endpoints. Fail-CLOSED: an unset
// INTERNAL_INGEST_SECRET rejects everything rather than waving traffic through,
// so a host that lost its env config goes dark instead of going open.
//
// Every /api/debug/* route is behind this. They were unauthenticated during
// early development and that was a real hole: /api/debug/tg-post would post to
// the PRIVATE premium channel for anyone who found the URL, and /api/debug/db
// handed out the database host plus row counts for users, wallets, positions and
// withdrawals — a map of how much money the system is holding. Diagnostics are
// operator tools; treat a new one as secret-gated by default.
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

// ── OpenRouter (overflow provider) ───────────────────────────────────────────
// OpenRouter is a SEPARATE quota pool from Groq, used as the fallback when Groq
// hits its daily/minute cap — so the AI surface degrades to "a bit slower",
// never to the non-AI summary. OpenAI-compatible API, so the call mirrors Groq.
// Defaults to FREE models (:free suffix). Free tier = 50 req/day (1000 after a
// one-time $10 credit purchase), 20 RPM. Swap to cheap PAID model IDs (drop the
// :free suffix) via OPENROUTER_MODELS env for no platform rate limit.
// Override the list with OPENROUTER_MODELS="modelA,modelB" (comma-separated).
const OPENROUTER_MODELS = (process.env.OPENROUTER_MODELS || '')
  .split(',').map(s => s.trim()).filter(Boolean);
// Validated against the live OpenRouter /models list. :free model IDs churn —
// if these 400, update via the OPENROUTER_MODELS env (no redeploy of code needed).
const OPENROUTER_MODELS_DEFAULT = [
  // ⚠ RETIRES JULY 21 2026 (free variant) — best format adherence of any free
  // model tested (exact TL;DR echo, no reasoning leak, 262K ctx). After the
  // retirement it 404s and the chain falls through to deepseek below — prune it then.
  'tencent/hy3:free',
  // Designated hy3 successor (founder choice). PAID — no :free variant exists
  // (~$0.10/M blended ≈ $0.0004/call, needs OpenRouter credit loaded; paid calls
  // bypass the 50/day free cap). Clean TL;DR echo; reasoning arrives in the
  // separate `reasoning` field (REASONING_MODEL_RE already covers deepseek).
  'deepseek/deepseek-v4-flash',
  'meta-llama/llama-3.3-70b-instruct:free',     // matches Groq primary's behaviour
  'qwen/qwen3-next-80b-a3b-instruct:free',      // strong 80B instruct, good format adherence
  'nousresearch/hermes-3-llama-3.1-405b:free',  // heavyweight final fallback
  // Free pools congest in waves (test-openrouter.js showed all three above
  // 429ing at once) — a deeper bench keeps the overflow alive. Gemma first
  // (clean format adherence); nemotrons last (they leak reasoning preamble
  // inline, which the TL;DR parser tolerates worst).
  'google/gemma-4-26b-a4b-it:free',
  'nvidia/nemotron-3-super-120b-a12b:free',
  'nvidia/nemotron-3-ultra-550b-a55b:free',
];
function getOpenRouterModels() {
  return OPENROUTER_MODELS.length ? OPENROUTER_MODELS : OPENROUTER_MODELS_DEFAULT;
}
function getOpenRouterApiKey() {
  const k = (process.env.OPENROUTER_API_KEY || '').trim();
  return (k && !/^your_/i.test(k)) ? k : '';
}

// Primary + backup Groq API keys. We rotate to the backup on auth/quota
// failures (401/403/429) so a single key getting throttled or revoked
// doesn't take the whole AI surface down. Backup is OPTIONAL — if it's
// not configured we just retry the same key (existing behaviour).
//
// ⚠ IMPORTANT — rate limits are per-ORGANIZATION, not per-key. A backup key
// that belongs to the SAME Groq account/org shares the SAME TPM/RPM pool, so
// rotating to it on a 429 does NOTHING (both keys are already throttled). For
// the backup to actually buy extra throughput it MUST be from a SEPARATE Groq
// org/account. If you only have one org, rely on the TPM throttle below instead.
//
// Status codes that trigger rotation:
//   401 Unauthorized   — key revoked or invalid
//   403 Forbidden      — key disabled / org-level block
//   429 Too Many Reqs  — quota/burst exhausted (only escapable via a different org)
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

// ── TPM throttle ─────────────────────────────────────────────────────────────
// Free-tier llama-3.3-70b is capped at ~12,000 tokens/min. The scanner fires many
// completions back-to-back, which bursts past the cap → 429 → key rotation
// (useless when the backup shares the org quota) → full AI fallback. The throttle
// spreads calls so the rolling 60s token usage stays under a safe budget.
//
// createThrottle() returns an independent throttle (own rolling log + serialized
// admission queue). reserve(est) parks the caller until there's room, records an
// estimate, and returns settle(actual): call it after the request with the REAL
// usage.total_tokens on success, or 0 on failure. This corrects the reservation
// to the actual cost and ROLLS BACK failed attempts — otherwise a 429/timeout
// would permanently eat budget and starve the next caller (a compounding spiral).
// Groq and OpenRouter get SEPARATE throttles: OpenRouter is a different quota
// pool, so the fallback must not queue behind Groq's own backlog.
const GROQ_TPM_BUDGET = Number(process.env.GROQ_TPM_BUDGET) || 10000;          // headroom under the 12k cap
const OPENROUTER_TPM_BUDGET = Number(process.env.OPENROUTER_TPM_BUDGET) || 30000; // overflow pool, light pacing only
function createThrottle(label, getBudget) {
  const log = [];               // rolling [{ at, tokens }] within the last 60s
  let chain = Promise.resolve();
  function recent(now) {
    const cutoff = now - 60000;
    while (log.length && log[0].at < cutoff) log.shift();
    let sum = 0;
    for (const e of log) sum += e.tokens;
    return sum;
  }
  async function reserve(estTokens) {
    const budget = getBudget();
    const prior = chain;
    let release;
    chain = new Promise(r => { release = r; });
    let entry = null;
    try {
      await prior;
      while (log.length) {
        const now = Date.now();
        const used = recent(now);
        if (used + estTokens <= budget) break;
        const waitMs = Math.min(15000, Math.max(500, 60000 - (now - log[0].at)));
        console.log(`[${label}] TPM throttle — ${used}/${budget} tok used, waiting ${Math.round(waitMs / 1000)}s`);
        await new Promise(r => setTimeout(r, waitMs));
      }
      entry = { at: Date.now(), tokens: estTokens };
      log.push(entry);
    } finally {
      release();
    }
    let settled = false;
    return function settle(actualTokens) {
      if (settled || !entry) return;
      settled = true;
      if (Number.isFinite(actualTokens) && actualTokens > 0) {
        entry.tokens = actualTokens;        // correct the estimate to the real cost
        entry.at = Date.now();
      } else {
        const i = log.indexOf(entry);       // failure → roll the reservation back
        if (i >= 0) log.splice(i, 1);
      }
    };
  }
  return { reserve, used: () => recent(Date.now()) };
}
const groqThrottle = createThrottle('groq', () => GROQ_TPM_BUDGET);
const openRouterThrottle = createThrottle('openrouter', () => OPENROUTER_TPM_BUDGET);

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
// Which Telegram stream the public landing-page leaderboard mirrors.
//
// HISTORY — this has now been pointed both ways, so keep both rationales:
//   'tg-private' (Jun 28 – Aug 24) — the AI-gated premium conviction calls, so
//     the "Track Record / Proof Layer" showed the paid product's graded win rate
//     instead of the ~12.8%-win unfiltered firehose. The cost: the proof layer
//     went dark to anyone who could actually verify it. Private t.me/c/ message
//     URLs don't resolve for non-members, so every row was an unclickable claim,
//     and the conviction pass posts rarely enough that the board often sat empty.
//   'tg-public' (current) — the GMGN trending firehose. Lower win rate, but every
//     row links to a real public message a visitor can open and check against
//     on-chain history. That verifiability IS the proof layer's job; a higher
//     number nobody can audit isn't proof. The premium stream's win rate is still
//     measured — privately, via /api/debug/win-rate + buildPrivateStats().
//
// Both streams are graded WIN/LOSS by the same on-chain sweep (gradeOpenCalls),
// so switching this constant changes only which records surface publicly.
// Env-overridable so the founder can flip it back without a code deploy; an
// unrecognized value falls back to 'tg-public' rather than silently emptying the
// board (a typo'd source matches no record and renders as "0 calls").
const LEADERBOARD_SOURCES = new Set(['tg-public', 'tg-private']);
const LEADERBOARD_SOURCE = LEADERBOARD_SOURCES.has(process.env.LEADERBOARD_SOURCE)
  ? process.env.LEADERBOARD_SOURCE
  : 'tg-public';
// Bar for the second HIT RATE tile on the public (trending) board. The grader
// calls a WIN at 2x, so "how many ran 5x+" is the interesting follow-up number
// rather than a second copy of the same statistic.
const LEADERBOARD_RUNNER_MULTIPLE = 5;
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

  // Entry is ideally a bare MC ("Entry: $5.5k MC"), but the AI often writes a
  // conditional in prose ("Entry: Enter when BSR holds above 2.49 (currently
  // $163.3k MC)"). Try the bare form first; if that misses, recover the first
  // $-prefixed MC anywhere in the Entry segment (up to the next | field).
  const entrySegment = (line.match(/Entry\s*:([^|]*)/i) || [])[1] || '';
  const entryBare = entrySegment.match(/^\s*\[?\s*\$?([0-9.,]+\s*[kmbKMB]?)\b/i);
  if (entryBare) {
    out.entryMc = parseMcString(entryBare[1]);
  } else {
    const entryDollar = entrySegment.match(/\$([0-9.,]+\s*[kmbKMB]?)/i);
    if (entryDollar) out.entryMc = parseMcString(entryDollar[1]);
  }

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

  // --- Auto-trade bot (GMGN smart-money copy-trading) ---
  // Custodial Solana wallets + per-user bot settings + positions ledger. These
  // mirror the definitions in schema.sql; created here too so a boot against a
  // fresh DB (no psql -f run) still has them. Idempotent, same as the calls table.
  await pool.query(`CREATE TABLE IF NOT EXISTS user_wallets (
    id                 SERIAL PRIMARY KEY,
    user_id            INT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
    encrypted_privkey  TEXT NOT NULL,
    public_key         TEXT NOT NULL,
    sol_balance_cached NUMERIC(20,9) NOT NULL DEFAULT 0,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  await pool.query(`CREATE INDEX IF NOT EXISTS user_wallets_pubkey_idx ON user_wallets (public_key)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS bot_settings (
    id                 SERIAL PRIMARY KEY,
    user_id            INT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
    buy_amount_sol     NUMERIC(20,9) NOT NULL DEFAULT 0.05,
    tp_levels          JSONB NOT NULL DEFAULT '[40, 50, 100]',
    sl_percent         INT NOT NULL DEFAULT 20,
    auto_trade_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    paper_mode         BOOLEAN NOT NULL DEFAULT TRUE,
    min_conviction     INT NOT NULL DEFAULT 65,
    max_rug_risk       INT NOT NULL DEFAULT 35,
    telegram_chat_id   TEXT,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  // One-time private-key reveal state. key_revealed_at guarantees the raw key is
  // transmitted at most once (set atomically before the reveal DM); key_ack_at
  // records that the user tapped "I've saved it". Idempotent for existing DBs.
  await pool.query(`ALTER TABLE bot_settings ADD COLUMN IF NOT EXISTS key_revealed_at TIMESTAMPTZ`);
  await pool.query(`ALTER TABLE bot_settings ADD COLUMN IF NOT EXISTS key_ack_at TIMESTAMPTZ`);
  // Simulated paper-mode bankroll (SOL). Seeded 100; paper buys debit, paper
  // exits credit proceeds back. /paper reset restores it. Idempotent.
  await pool.query(`ALTER TABLE bot_settings ADD COLUMN IF NOT EXISTS paper_balance_sol NUMERIC(20,9) NOT NULL DEFAULT 100`);
  // Per-user real-money authorization, stamped when an invite code is redeemed.
  // Replaced flipping the global AUTO_TRADE_LIVE_ENABLED for everyone at once.
  // Authorized ≠ armed: paper_mode stays TRUE until "/paper off confirm".
  await pool.query(`ALTER TABLE bot_settings ADD COLUMN IF NOT EXISTS live_authorized_at TIMESTAMPTZ`);
  await pool.query(`CREATE TABLE IF NOT EXISTS positions (
    id              SERIAL PRIMARY KEY,
    user_id         INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_address   TEXT NOT NULL,
    token_symbol    TEXT,
    entry_price_usd NUMERIC(30,15),
    entry_mc        BIGINT,
    amount_sol      NUMERIC(20,9) NOT NULL,
    amount_tokens   NUMERIC(30,9),
    status          TEXT NOT NULL DEFAULT 'open',
    paper           BOOLEAN NOT NULL DEFAULT TRUE,
    tp_levels_hit   JSONB NOT NULL DEFAULT '[]',
    exit_reason     TEXT,
    exit_price_usd  NUMERIC(30,15),
    pnl_sol         NUMERIC(20,9),
    signal_source   TEXT,
    signal_data     JSONB,
    tx_hash_buy     TEXT,
    tx_hash_sell    TEXT,
    opened_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    closed_at       TIMESTAMPTZ
  )`);
  // Phase 4 live-execution columns (idempotent — no-ops once added).
  // Jupiter quotes speak RAW integer token amounts (10^decimals), so live
  // positions carry the raw amount as the canonical unit for sell quotes;
  // amount_tokens stays as the UI amount (and is all paper mode uses).
  await pool.query(`ALTER TABLE positions ADD COLUMN IF NOT EXISTS token_decimals INT`);
  await pool.query(`ALTER TABLE positions ADD COLUMN IF NOT EXISTS amount_tokens_raw NUMERIC(30,0)`);
  await pool.query(`ALTER TABLE positions ADD COLUMN IF NOT EXISTS fail_reason TEXT`);
  // Which POOL the entry price came from. A Solana mint routinely has a dozen
  // pools and their prices are not the same number — one real token measured
  // 101x apart across its own pools. Re-resolving "the best pool" at exit is
  // therefore not the same instrument it bought, and the difference was being
  // booked as profit (a 1 SOL position "earning" +926 SOL). Storing the pair
  // address makes entry and exit two readings of ONE market.
  await pool.query(`ALTER TABLE positions ADD COLUMN IF NOT EXISTS pair_address TEXT`);
  await pool.query(`ALTER TABLE positions ADD COLUMN IF NOT EXISTS entry_price_native NUMERIC(30,15)`);
  // Quarantine marker for PnL produced by the pre-fix per-mint pricing. Set by
  // repair-pnl.js; reports exclude these rows and count them separately.
  await pool.query(`ALTER TABLE positions ADD COLUMN IF NOT EXISTS pnl_suspect BOOLEAN NOT NULL DEFAULT FALSE`);
  // One ACTIVE position per (user, token) — 'pending' counts because live buys
  // reserve a pending row BEFORE signing, so two concurrent signals can never
  // both send a real transaction. Closed rows are unconstrained so a user can
  // re-enter a token later. Replaces positions_one_open_idx.
  //
  // ORDER MATTERS: create the new index BEFORE dropping the old one. Each
  // pool.query is its own transaction, so drop-then-create would leave a brief
  // window with NO uniqueness guard — and during a rolling deploy the old
  // process is still inserting. Created first, the two indexes overlap safely
  // (every row satisfying the old 'open' predicate satisfies the wider one),
  // uniqueness never lapses, and the old process's ON CONFLICT clause can
  // infer the new index the moment the old one disappears. The new CREATE
  // cannot fail on existing data: current rows are only 'open'/'closed', and
  // 'open' uniqueness was already enforced by the old index.
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS positions_one_active_idx ON positions (user_id, token_address) WHERE status IN ('open', 'pending')`);
  await pool.query(`DROP INDEX IF EXISTS positions_one_open_idx`);
  await pool.query(`CREATE INDEX IF NOT EXISTS positions_user_status_idx ON positions (user_id, status)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS positions_status_idx ON positions (status)`);
  // Withdrawals — audit trail for every real SOL movement out of a custodial
  // wallet (/withdraw). status: 'pending' → 'sent' → 'confirmed' | 'failed'.
  await pool.query(`CREATE TABLE IF NOT EXISTS withdrawals (
    id          SERIAL PRIMARY KEY,
    user_id     INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    amount_sol  NUMERIC(20,9) NOT NULL,
    to_address  TEXT NOT NULL,
    tx          TEXT,
    status      TEXT NOT NULL DEFAULT 'pending',
    fail_reason TEXT,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  await pool.query(`CREATE INDEX IF NOT EXISTS withdrawals_user_idx ON withdrawals (user_id)`);
  // Invite codes — the only self-service way into the bot during private beta.
  // /gencode mints, "/redeem <CODE> <email>" spends. Single-use: a non-null
  // redeemed_by_user_id is the spent marker, so a leaked spent code is inert.
  // Mirrors schema.sql; kept here so a fresh DB boots without a psql -f run.
  await pool.query(`CREATE TABLE IF NOT EXISTS access_codes (
    id                  SERIAL PRIMARY KEY,
    code                TEXT NOT NULL UNIQUE,
    created_by_user_id  INT REFERENCES users(id) ON DELETE SET NULL,
    note                TEXT,
    expires_at          TIMESTAMPTZ,
    redeemed_by_user_id INT REFERENCES users(id) ON DELETE SET NULL,
    redeemed_chat_id    TEXT,
    redeemed_at         TIMESTAMPTZ,
    revoked_at          TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  await pool.query(`CREATE INDEX IF NOT EXISTS access_codes_redeemed_by_idx ON access_codes (redeemed_by_user_id)`);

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

// --- Auto-trade bot: custodial wallet generation ---
// bs58 v6 exports the API under `.default` when required from CJS; normalize here.
let _bs58;
function getBs58() {
  if (!_bs58) {
    const mod = require('bs58');
    _bs58 = mod && mod.default ? mod.default : mod;
  }
  return _bs58;
}

// Generate a fresh custodial Solana keypair for a user, encrypt the secret key
// at rest (AES-256-GCM via crypto-utils), and persist to user_wallets. The
// secret key is stored bs58-encoded (Phantom/Solana standard) so it can be
// re-imported if ever needed. Returns { publicKey } only — the private key and
// its ciphertext NEVER leave this function or appear in any API response/log.
//
// Idempotent: one wallet per user (UNIQUE user_id). If a wallet already exists
// we return the existing public key rather than overwriting it — regenerating
// would strand any SOL already deposited to the old address.
async function generateUserWallet(userId) {
  if (!callsDbReady) throw new Error('generateUserWallet: DB not ready');
  if (!userId) throw new Error('generateUserWallet: userId required');
  if (!process.env.WALLET_ENCRYPTION_KEY) {
    throw new Error('generateUserWallet: WALLET_ENCRYPTION_KEY not set — refusing to create a wallet with no encryption');
  }

  const existing = await pool.query('SELECT public_key FROM user_wallets WHERE user_id = $1', [userId]);
  if (existing.rows.length) {
    return { publicKey: existing.rows[0].public_key, created: false };
  }

  const { Keypair } = getSolanaWeb3();
  const bs58 = getBs58();
  const kp = Keypair.generate();
  const publicKey = kp.publicKey.toBase58();
  const secretB58 = bs58.encode(kp.secretKey);
  const encryptedPrivkey = encryptSecret(secretB58, process.env.WALLET_ENCRYPTION_KEY);

  // ON CONFLICT guards against a race where two requests generate concurrently;
  // the loser keeps the winner's wallet instead of erroring or double-inserting.
  const { rows } = await pool.query(
    `INSERT INTO user_wallets (user_id, encrypted_privkey, public_key)
     VALUES ($1, $2, $3)
     ON CONFLICT (user_id) DO NOTHING
     RETURNING public_key`,
    [userId, encryptedPrivkey, publicKey]
  );
  if (rows.length) return { publicKey, created: true };

  // Lost the race — return whatever landed.
  const winner = await pool.query('SELECT public_key FROM user_wallets WHERE user_id = $1', [userId]);
  return { publicKey: winner.rows[0].public_key, created: false };
}

// THE signing seam for every real-money path (live buys/sells, /withdraw):
//   encrypted_privkey (DB) → decryptSecret(WALLET_ENCRYPTION_KEY) → bs58.decode
//   → Keypair.fromSecretKey
// Security posture (non-negotiable, mirrors generateUserWallet):
//   - Decrypted material exists only inside this call's scope. Never logged,
//     never cached, never attached to a position row, error message, or API
//     response. Callers' catch-blocks log err.message ONLY, never inputs.
//   - Called immediately before signing, once per trade — a keypair held in a
//     long-lived map is a far bigger blast radius than a per-trade decrypt.
async function loadUserKeypair(userId) {
  if (!callsDbReady) throw new Error('loadUserKeypair: DB not ready');
  if (!userId) throw new Error('loadUserKeypair: userId required');
  if (!process.env.WALLET_ENCRYPTION_KEY) {
    throw new Error('loadUserKeypair: WALLET_ENCRYPTION_KEY not set — cannot decrypt any wallet');
  }

  const { rows } = await pool.query(
    'SELECT encrypted_privkey FROM user_wallets WHERE user_id = $1', [userId]
  );
  if (!rows.length) throw new Error(`loadUserKeypair: no wallet for user ${userId}`);

  const { Keypair } = getSolanaWeb3();
  const bs58 = getBs58();
  const secretB58 = decryptSecret(rows[0].encrypted_privkey, process.env.WALLET_ENCRYPTION_KEY);
  return Keypair.fromSecretKey(bs58.decode(secretB58));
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
  // Milestones fire on both streams: public trending calls flex on the public
  // channel, premium conviction calls on the private one.
  const channelId = rec && rec.source === 'tg-private'
    ? process.env.TELEGRAM_PRIVATE_CHANNEL_ID
    : process.env.TELEGRAM_PUBLIC_CHANNEL_ID;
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
  // ATH = highest MC seen since the call (falls back to current on fresh runs).
  const athMc = Math.max(Number(rec.peakMc) || 0, currentMc);
  const text = [
    `${emoji} <b>$${sym}</b> 💰 <b>${livePnl} AFTER CALL</b> (${multiple}x)`,
    `📊 Call MC: ${tgFormatMc(calledMc)} → ATH: ${tgFormatMc(athMc)} 🏆`,
    rec.ca ? `CA: <code>${tgEscapeHtml(rec.ca)}</code>` : null,
  ].filter(Boolean).join('\n\n');

  // Flex-card image first (branded template + live numbers, caption = the same
  // text). Card render/upload failure falls straight back to the text-only
  // reply — the PnL feed itself must never depend on the image pipeline.
  try {
    const { renderMilestoneCard } = require('./pnl-card');   // lazy: sharp loads on first card
    const photo = await renderMilestoneCard({
      symbol: rec.symbol, multiple, pnlPct: livePnl,
      calledMc, currentMc, calledAtTs: rec.ts,
    });
    await tgSendPhoto({ channelId, photo, caption: text, replyToMessageId: rec.tgMessageId });
    console.log(`[pnl] ${multiple}x $${rec.symbol} ${livePnl} card posted (replied to msg ${rec.tgMessageId})`);
    return true;
  } catch (err) {
    console.warn(`[pnl] card failed for ${multiple}x $${rec.symbol} (falling back to text):`, err && err.message);
  }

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

          // PnL follow-ups for both Telegram streams: every time the current MC
          // crosses a new 2x/5x/10x... threshold, post a PnL card replying to
          // the original call (tgPostMilestone routes to the matching channel).
          // Gated at 2x+ by design (TG_MILESTONES starts at 2) — we never reply
          // with a sub-2x or losing PnL. Fires once per threshold via the
          // milestonesHit array.
          if ((rec.source === 'tg-public' || rec.source === 'tg-private') && rec.tgMessageId && gradeBase) {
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
const { fetchSmartmoneyBuys, fetchTrendingTokens } = require('./gmgnTrack');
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

// ── Smart-money → PRIVATE channel alerts ─────────────────────────────────────
// The whale poller above only MATCHES smart-money buys against existing calls
// (leaderboard proof) — it never posts on its own. This surface turns the same
// buy feed into its own PRIVATE-channel alert: when ≥N distinct GMGN-classified
// smart wallets buy the SAME token inside a rolling window, we post a "smart
// money is buying" alert to the premium channel and log it as a graded
// tg-private call (2x target / 0.5x invalidation, same as trending) so it shows
// on the win-rate leaderboard. Dark until TG_SMART_MONEY_ENABLED=true — same
// graceful-disable convention as the conviction pass (a missing/false env var
// just means this surface stays silent, no crash).
const TG_SMART_MONEY_ENABLED = String(process.env.TG_SMART_MONEY_ENABLED || '').toLowerCase() === 'true';
// Distinct smart wallets that must buy one token before it's alert-worthy. A
// single whale is noise; a cluster is signal. Overridable for tuning.
const TG_SMART_MIN_WALLETS = Number(process.env.TG_SMART_MIN_WALLETS) > 0 ? Number(process.env.TG_SMART_MIN_WALLETS) : 2;
const TG_SMART_MIN_USD = 500;                    // total buy USD across wallets must clear this (skip dust)
const TG_SMART_DAILY_CAP = 12;                   // bound private-channel volume
const TG_SMART_MCAP_FLOOR_USD = 20_000;          // below this = dust, no verifiable traction
const TG_SMART_MCAP_CEILING_USD = 30_000_000;    // above this a 2x (the grading bar) is unrealistic
// Rolling aggregation window: buys land per-wallet, per-tx across successive
// 30s polls, so we accumulate wallets+USD per CA and only fire once the cluster
// forms. `posted` guards against re-alerting within the window; cross-restart
// dedup is handled by the callsByCA check in postSmartMoneyAlerts.
const SMART_ACCUM_WINDOW_MS = 10 * 60 * 1000;
const SMART_ACCUM_MAX = 500;                     // hard cap so the Map can't grow unbounded
const smartMoneyAccum = new Map();               // ca -> { wallets:Set, usd, symbol, firstTs, lastTs, posted }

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

// Fold one smart-money buy into the per-CA accumulator. Returns nothing — the
// poller reads smartMoneyAccum afterward to decide what's alert-ready. Prunes
// windows that have gone stale so the Map stays bounded even on a hot feed.
function accumulateSmartBuy({ ca, wallet, usd, symbol }) {
  if (!ca || !wallet) return;
  const now = Date.now();
  let acc = smartMoneyAccum.get(ca);
  // Reset a stale window (older than SMART_ACCUM_WINDOW_MS) so a slow drip of
  // buys over hours doesn't masquerade as a fresh cluster.
  if (acc && now - acc.firstTs > SMART_ACCUM_WINDOW_MS) {
    smartMoneyAccum.delete(ca);
    acc = null;
  }
  if (!acc) {
    acc = { wallets: new Set(), usd: 0, symbol: symbol || '', firstTs: now, lastTs: now, posted: false };
    smartMoneyAccum.set(ca, acc);
  }
  acc.wallets.add(wallet);
  acc.usd += Number(usd) || 0;
  acc.lastTs = now;
  if (symbol && !acc.symbol) acc.symbol = symbol;
  // Opportunistic prune: drop the oldest entries if we've blown past the cap.
  if (smartMoneyAccum.size > SMART_ACCUM_MAX) {
    for (const [k, v] of smartMoneyAccum) {
      if (now - v.firstTs > SMART_ACCUM_WINDOW_MS) smartMoneyAccum.delete(k);
    }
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
    const buySymbol = (t.base_token && t.base_token.symbol) || '';
    const buyWallet = t.maker || '';
    const buyUsd = Number(t.amount_usd) || 0;
    // Smart-money → private alert accumulator. Fold every fresh buy in; the
    // poster (postSmartMoneyAlerts, called after this loop) decides when a
    // cluster is alert-worthy. No-op surface-wise unless TG_SMART_MONEY_ENABLED.
    if (TG_SMART_MONEY_ENABLED && !GMGN_BLOCKLIST.has(ca)) {
      accumulateSmartBuy({ ca, wallet: buyWallet, usd: buyUsd, symbol: buySymbol });
    }
    // Auto-trade: every fresh smart-money buy is a candidate signal, regardless
    // of whether it matches an existing call. Fire-and-forget so a slow scoring
    // pass never stalls the whale-match poll. No-op unless the bot is armed.
    if (autoTradeGloballyOn()) {
      maybeAutoTradeOnSignal({
        ca,
        txHash: tx,
        wallet: buyWallet,
        symbol: buySymbol,
        amountUsd: buyUsd,
      }).catch(err => console.warn('[auto-trade] signal handling failed:', err && err.message));
    }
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
  // Smart-money → private alerts. Runs after the match loop so it sees this
  // sweep's fresh buys folded into the accumulator. Self-disables unless armed.
  if (TG_SMART_MONEY_ENABLED) {
    try { await postSmartMoneyAlerts(); }
    catch (err) { console.warn('[tg-smart] post error:', err && err.message); }
  }
}

// ── Phase 3: Telegram bot autonomous scanner ────────────────────────────────
// Every 5 min: pull fresh Pump.fun tokens for the PRIVATE conviction track.
//
//   PUBLIC channel = GMGN TRENDING TRACK (no AI) — handled separately by
//     scanGmgnTrendingAndPost(), NOT here. The public feed used to be this
//     scanner's fresh-launch (new-pair) firehose; that was retired in favor of
//     GMGN's trending rank, where momentum is already proven instead of
//     hoped-for. scanAndPost no longer posts publicly at all.
//     Calls are still logged with source='tg-public' by the GMGN scanner so
//     the leaderboard tracks whether trending picks actually move.
//
//   PRIVATE channel = CONVICTION TRACK (AI-gated, premium product)
//     Top N fresh-launch candidates by MC are run through generateAiSummary,
//     then four gates stack to target ~65-75% win rate:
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
// Two separate logCall sources (tg-public / tg-private). The public leaderboard
// filter (buildLeaderboardPayload) keys on whichever one LEADERBOARD_SOURCE names
// — currently tg-public, the trending stream, because its message links are the
// only ones a non-member can actually open. See that constant for the full
// rationale; the private stream's win rate is reported by /api/debug/win-rate.
const { postMessage: tgPostMessage, sendPhoto: tgSendPhoto, buildMessageUrl: tgBuildMessageUrl, TelegramRateLimitError } = require('./telegramBot');
const { renderPnlCard, pnlCardReady } = require('./pnlCard');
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
const TG_PUBLIC_DAILY_CAP = 60;              // soft cap — well above the "50 calls/day" funnel target
// PACING — spread the daily cap across the whole UTC day instead of front-loading.
// BUG THIS FIXES: the daily counter resets at UTC midnight (tgTodayUtc uses
// toISOString, always UTC). Without pacing, back-to-back sweeps can burn the
// 60-call cap in a couple of hours right after the midnight reset — so for an
// operator at UTC+1 the feed comes alive ~1am local, dumps all 60 calls by
// ~3am, then goes dark for the next ~21 hours. Enforcing a minimum gap between
// public posts spreads ~60 calls evenly across 24h (24h/60 ≈ 24m; 18m gives
// headroom for a trending feed that isn't always hot). Both cap and gap are
// enforced by scanGmgnTrendingAndPost, the sole public poster.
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
const tgSmartDay = { date: '', count: 0 };   // smart-money → private alerts (own cap)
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
function tgSmartDailyRemaining() {
  const day = tgTodayUtc();
  if (tgSmartDay.date !== day) return TG_SMART_DAILY_CAP;
  return Math.max(0, TG_SMART_DAILY_CAP - tgSmartDay.count);
}
function tgBumpSmartDay() {
  const day = tgTodayUtc();
  if (tgSmartDay.date !== day) { tgSmartDay.date = day; tgSmartDay.count = 0; }
  tgSmartDay.count++;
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
// trending on GMGN right now + show MC/momentum/socials. Deliberately NOT a
// call: no entry, no target, no invalidation. The "AlphaDegen call" framing
// lives in the private channel; public is the funnel.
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
  const gmgnUrl = ca ? `https://gmgn.ai/sol/token/${ca}` : null;
  // pump.fun link only makes sense for tokens that actually launched there.
  const isPumpFun = !item._gmgnTrending || /pump/i.test(item._gmgnPlatform || '');
  const pumpUrl = ca && isPumpFun ? `https://pump.fun/${ca}` : null;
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
    gmgnUrl && item._gmgnTrending ? `📈 <a href="${tgEscapeHtml(gmgnUrl)}">gmgn</a>` : null,
    pumpUrl ? `🚀 <a href="${tgEscapeHtml(pumpUrl)}">pump.fun</a>` : null,
  ].filter(Boolean).join(' · ');

  const caBlock = ca ? `CA: <code>${tgEscapeHtml(ca)}</code>` : '';

  // Source-specific header + signal line. GMGN trending rank items carry
  // momentum stats; GMGN smart-money buys carry a "who's buying" line.
  const isGmgnTrending = !!item._gmgnTrending;
  const isGmgnBuys = Number(item._gmgnBuyers) > 0;
  const header = isGmgnTrending ? `🔥 <b>TRENDING ON GMGN</b>`
    : isGmgnBuys ? `🐋 <b>SMART MONEY IS BUYING</b>`
    : `🚀 <b>FRESH LAUNCH ON PUMP.FUN</b>`;
  let smartLine = null;
  if (isGmgnTrending) {
    const chg = Number(item._gmgnChangePct) || 0;
    const iv = item._gmgnInterval || '1h';
    smartLine = [
      item._gmgnRank ? `#${item._gmgnRank} by ${iv} volume` : null,
      `${chg >= 0 ? '+' : ''}${Math.round(chg)}% ${iv}`,
      item._gmgnVol > 0 ? `${tgFormatMc(item._gmgnVol)} vol ${iv}` : null,
      item._gmgnSwaps > 0 ? `${item._gmgnSwaps} swaps` : null,
      item._gmgnSmart > 0 ? `🧠 ${item._gmgnSmart} smart-money holders` : null,
    ].filter(Boolean).join(' · ');
  } else if (isGmgnBuys) {
    smartLine = `🧠 ${item._gmgnBuyers} smart-money wallets bought${item._gmgnUsd > 0 ? ` · ${tgFormatMc(item._gmgnUsd)} in` : ''} (GMGN-classified)`;
  }

  const footer = isGmgnBuys
    ? `<i>Smart-money copy signal — GMGN-classified wallets are buying. Not a graded conviction call; DYOR. PnL replies (2x/5x/10x…) auto-tag this post when it runs.</i>`
    : `<i>Early-entry surface — not a buy call. PnL replies (2x/5x/10x…) auto-tag this post when it runs. Premium channel runs AI conviction.</i>`;

  return [
    header,
    `<b>$${sym}</b> — ${name}`,
    smartLine,
    statsLine || null,
    metaLine,
    socialLine ? `Socials: ${socialLine}` : null,
    caBlock,
    linksLine || null,
    footer,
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
  } else if (kind === 'smart') {
    // Smart-money alerts have no AI thesis, but they DO have a real MC at post
    // time, so they grade exactly like a trending call (2x target / 0.5x invalid).
    // Logged as tg-private with a distinct 'SMART MONEY' verdict so the premium
    // leaderboard counts them (per product decision) while staying labelable.
    try { logTrendingCall(item, { source, tgMessageUrl, tgMessageId: messageId, tgChannel: 'private', verdict: 'SMART MONEY' }); } catch (err) {
      console.warn('[tg-scan] logTrendingCall (smart) failed:', err && err.message);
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

  const verdict = meta?.verdict || 'TRENDING';
  const source = meta?.source || 'tg-public';

  // Dedupe by CA — if we've already posted a call for this token recently, skip.
  // Trending guards against another OPEN trending post; smart-money guards
  // against any OPEN call for the same CA (its poster also pre-checks callsByCA).
  const dup = findRecentOpenCall(annotated.baseTokenAddress);
  if (dup && (dup.source === source || verdict === 'SMART MONEY')) {
    console.log(`[${verdict === 'SMART MONEY' ? 'tg-smart' : 'trending'}] skip dup call for ${annotated.symbol} (existing OPEN ${Math.round((Date.now() - dup.ts) / 60000)}m old)`);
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
    verdict,  // distinct verdict so leaderboard rows can label it (TRENDING / SMART MONEY)
    score: null,
    entryMc,
    // Trending & smart-money posts have no conditional entry trigger — the call
    // IS made at the live MC, so mcAtPost === entryMc. Stored explicitly so the
    // grader and the PnL reply share one base with the private AI path.
    mcAtPost: entryMc,
    targetMc: entryMc * 2,
    invalidationMc: Math.round(entryMc * 0.5),
    parseStatus: 'ok',  // satisfies leaderboard filter
    peakMc: entryMc,
    outcome: 'OPEN',
    lastChecked: Date.now(),
    source,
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
  console.log(`[${verdict === 'SMART MONEY' ? 'tg-smart' : 'trending'}] logged ${verdict} ${record.symbol} @ ${tgFormatMc(entryMc)} (inv <${tgFormatMc(record.invalidationMc)}) [${source} msg ${record.tgMessageId || '?'}]`);
  return record;
}

// Smart-money → PRIVATE channel. Called by the whale poller each sweep after it
// has folded fresh buys into smartMoneyAccum. Picks CAs where a cluster of
// distinct smart wallets has formed, enriches with one batched DexScreener call
// (needed for MC — both to render the alert and to grade it), and posts the
// "smart money is buying" template to the private channel. Logged as a graded
// tg-private call so it lands on the win-rate leaderboard. Posts at most one per
// sweep to pace the channel; the rest carry over to the next sweep.
async function postSmartMoneyAlerts() {
  if (!TG_SMART_MONEY_ENABLED) return;
  if (!process.env.TELEGRAM_BOT_TOKEN || !process.env.TELEGRAM_PRIVATE_CHANNEL_ID) return;
  if (tgSmartDailyRemaining() <= 0) return;
  if (smartMoneyAccum.size === 0) return;

  // Candidate = enough distinct wallets + enough USD, not already posted this
  // window, and not already a tracked call (cross-restart dedup via callsByCA).
  const now = Date.now();
  const candidates = [];
  for (const [ca, acc] of smartMoneyAccum) {
    if (now - acc.firstTs > SMART_ACCUM_WINDOW_MS) { smartMoneyAccum.delete(ca); continue; }
    if (acc.posted) continue;
    if (acc.wallets.size < TG_SMART_MIN_WALLETS) continue;
    if (acc.usd < TG_SMART_MIN_USD) continue;
    if (GMGN_BLOCKLIST.has(ca) || callsByCA.has(ca)) { acc.posted = true; continue; }
    candidates.push({ ca, acc });
  }
  if (candidates.length === 0) return;
  // Strongest cluster first (most distinct wallets, then most USD).
  candidates.sort((a, b) => (b.acc.wallets.size - a.acc.wallets.size) || (b.acc.usd - a.acc.usd));

  // Batch-enrich all candidate CAs in one DexScreener call — we only need MC/liq
  // to render + grade. Skipped entirely if the DEX breaker is open.
  const byCa = new Map();
  if (!dexBreakerOpen()) {
    try {
      const cas = candidates.map(c => c.ca).slice(0, 30);
      const url = `https://api.dexscreener.com/latest/dex/tokens/${cas.join(',')}`;
      const r = await fetch(url, { timeout: 10000 });
      noteDexResponse(r.status);
      if (r.ok) {
        const data = await r.json();
        const pairs = Array.isArray(data.pairs) ? data.pairs : [];
        for (const p of pairs) {
          const addr = p && p.baseToken && p.baseToken.address;
          if (!addr) continue;
          const liq = Number(p.liquidity?.usd || 0);
          const prev = byCa.get(addr);
          if (!prev || liq > Number(prev.liquidity?.usd || 0)) byCa.set(addr, p);
        }
      }
    } catch (err) {
      console.warn('[tg-smart] DEX enrich failed:', err && err.message);
    }
  }

  for (const { ca, acc } of candidates) {
    const p = byCa.get(ca);
    // No DEX data → can't verify MC or grade the call. Mark posted so we don't
    // re-check it every sweep, and move on (fail-closed, same as trending age gate).
    if (!p) { acc.posted = true; continue; }
    const mcap = Number(p.fdv || p.marketCap || 0);
    if (mcap < TG_SMART_MCAP_FLOOR_USD || mcap > TG_SMART_MCAP_CEILING_USD) { acc.posted = true; continue; }

    const socials = (p.info && Array.isArray(p.info.socials)) ? p.info.socials : [];
    const findSocial = (re) => { const s = socials.find(x => re.test(x.type || '')); return s ? s.url : null; };
    const website = (p.info && Array.isArray(p.info.websites) && p.info.websites[0]) ? p.info.websites[0].url : null;

    const item = {
      baseTokenAddress: ca,
      symbol: (p.baseToken && p.baseToken.symbol) || acc.symbol || '?',
      name: (p.baseToken && p.baseToken.name) || acc.symbol || 'Unknown',
      chainId: 'solana',
      fdv: mcap,                                   // logTrendingCall grades off this
      liquidityUsd: Number(p.liquidity?.usd || 0),
      volume24h: Number(p.volume?.h24 || 0),
      priceUsd: p.priceUsd || null,
      pairCreatedAt: p.pairCreatedAt || null,
      twitter: findSocial(/twitter|x/i),
      telegram: findSocial(/telegram/i),
      website,
      hasDexData: true,
      // Fields the trending template's SMART MONEY branch reads:
      _gmgnBuyers: acc.wallets.size,
      _gmgnUsd: acc.usd,
    };
    const ok = await tgPostToChannel({ item, kind: 'smart', channelId: process.env.TELEGRAM_PRIVATE_CHANNEL_ID });
    if (ok) {
      acc.posted = true;
      tgBumpSmartDay();
      leaderboardCache = null;
      console.log(`[tg-smart] posted ${item.symbol} — ${acc.wallets.size} wallets, ${tgFormatMc(acc.usd)} in, MC ${tgFormatMc(mcap)}`);
    }
    // One post per sweep — pace the private channel; the rest carry over.
    return;
  }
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

  // ─── Public trending posting REMOVED from this scanner ───
  // The public channel no longer gets fresh new-pair tokens from this pump.fun
  // firehose — it's fed exclusively by scanGmgnTrendingAndPost() (GMGN's
  // trending rank, where momentum is already proven). This scanner now exists
  // only to feed fresh-launch candidates into the private AI runner track below.

  // ─── PRIVATE AI CONVICTION (fresh-launch RUNNER track) ───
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

  console.log(`[tg-scan] ${items.length} items → ${candidates.length} candidates → ${evaluated} AI-eval, ${privatePosts} conviction private (public feed is GMGN trending)`);
  tgLiveness.lastScanAt = Date.now();
  // publicPosts kept in the shape (always 0 here) so /api/debug/tg-scan
  // consumers don't break — public posting lives in scanGmgnTrendingAndPost.
  tgLiveness.lastScanResult = { items: items.length, candidates: candidates.length, publicPosts: 0, privatePosts };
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

// ── GMGN trending → PUBLIC channel ───────────────────────────────────────────
// THE source for the public feed (replaced the pump.fun new-pair firehose that
// used to live in scanAndPost). Pulls GMGN's trending rank — tokens ranked by
// real swap activity over the last hour — so momentum is already proven, not
// hoped-for. The rank items arrive with full market data (MC, liq, interval
// volume, price change, rug score, socials), so no DexScreener enrichment call
// is needed. Shares the public daily cap + pacing clock (tgLastPublicPostAt)
// so total public volume stays controlled. Gated on GMGN_API_KEY.
const TG_GMGN_SCAN_INTERVAL_MS = 6 * 60 * 1000;
const TG_GMGN_TRENDING_INTERVAL = '1h';        // GMGN rank window: 1m/5m/1h/6h/24h
// Light quality gate. This is a trending surface, not a buy call — but every
// public post is graded on the leaderboard against a 2x target
// (logTrendingCall), so posting obvious wash-trading/honeypot/extreme-rug
// tokens would poison the public win-rate record. MC band keeps the feed on
// early-entry memecoins: no dust, and no $100M+ majors that can't 2x.
const TG_GMGN_MCAP_FLOOR_USD = 50_000;
const TG_GMGN_MCAP_CEILING_USD = 30_000_000;
const TG_GMGN_MAX_RUG_RATIO = 0.6;             // GMGN rug score 0-1; skip only extreme
// Launch-age gate: only tokens CREATED within the last hour. The 1h rank
// interval above answers "what had volume in the last hour"; this answers
// "and is it actually new". Without it, a weeks-old token having a volume
// spike would hit the public feed, which is meant to surface fresh launches
// while a 2x is still realistic. Tokens with no creation timestamp are
// skipped — we can't verify age, so fail closed (same policy as the
// pre-grad gate on the private track).
const TG_GMGN_MAX_AGE_MS = 60 * 60 * 1000;     // 0-1h since launch
async function scanGmgnTrendingAndPost() {
  if (!process.env.TELEGRAM_BOT_TOKEN || !process.env.TELEGRAM_PUBLIC_CHANNEL_ID) return;
  if (!process.env.GMGN_API_KEY || gmgnBreakerOpen()) return;
  if (tgPublicDailyRemaining() <= 0) return;
  if (tgLastPublicPostAt > 0 && Date.now() - tgLastPublicPostAt < TG_PUBLIC_MIN_GAP_MS) return; // pace

  let rank;
  try { rank = await fetchTrendingTokens({ chain: 'sol', interval: TG_GMGN_TRENDING_INTERVAL, orderBy: 'volume', limit: 30 }); }
  catch (err) { console.warn('[tg-gmgn] trending fetch failed:', err && err.message); return; }
  if (!Array.isArray(rank) || rank.length === 0) return;

  const skipped = { seen: 0, risk: 0, mcap: 0, age: 0 };
  for (const t of rank) {
    const ca = t && t.address;
    if (!ca) continue;
    if (GMGN_BLOCKLIST.has(ca) || tgScanSeen.has(ca) || callsByCA.has(ca)) { skipped.seen++; continue; }
    if (t.is_wash_trading === true || Number(t.is_honeypot) === 1 || Number(t.rug_ratio) > TG_GMGN_MAX_RUG_RATIO) { skipped.risk++; continue; }
    const mcap = Number(t.market_cap) || 0;
    if (mcap < TG_GMGN_MCAP_FLOOR_USD || mcap > TG_GMGN_MCAP_CEILING_USD) { skipped.mcap++; continue; }
    const createdSec = Number(t.creation_timestamp || t.open_timestamp) || 0;
    const ageMs = createdSec > 0 ? Date.now() - createdSec * 1000 : null;
    if (ageMs == null || ageMs > TG_GMGN_MAX_AGE_MS) { skipped.age++; continue; }

    // twitter_username is usually a bare handle, but GMGN sometimes returns a
    // full URL (seen live) — handle both.
    const tw = t.twitter_username
      ? (/^https?:\/\//i.test(t.twitter_username) ? t.twitter_username : `https://x.com/${t.twitter_username}`)
      : null;
    const item = {
      baseTokenAddress: ca,
      symbol: t.symbol || '?',
      name: t.name || t.symbol || 'Unknown',
      chainId: 'solana',
      fdv: mcap,                                 // logTrendingCall grades off this
      liquidityUsd: Number(t.liquidity) || 0,
      // GMGN `volume` is for the queried interval, NOT 24h — surfaced via
      // _gmgnVol with the right label instead of mislabeling it Vol24h.
      volume24h: 0,
      priceUsd: t.price != null ? String(t.price) : null,
      pairCreatedAt: createdSec > 0 ? createdSec * 1000 : null,
      twitter: tw,
      telegram: t.telegram || null,
      website: t.website || null,
      hasDexData: true,
      _gmgnTrending: true,
      _gmgnInterval: TG_GMGN_TRENDING_INTERVAL,
      _gmgnRank: Number(t.rank) || null,
      _gmgnVol: Number(t.volume) || 0,
      _gmgnSwaps: Number(t.swaps) || 0,
      _gmgnChangePct: Number(t.price_change_percent) || 0,
      _gmgnSmart: Number(t.smart_degen_count) || 0,
      _gmgnPlatform: t.launchpad_platform || null,
    };
    const ok = await tgPostToChannel({ item, kind: 'public', channelId: process.env.TELEGRAM_PUBLIC_CHANNEL_ID });
    if (ok) {
      tgMarkScanSeen(ca);
      tgLastPublicPostAt = Date.now();
      tgLiveness.lastPublicPostAt = Date.now();
      tgBumpPublicDay();
      console.log(`[tg-gmgn] posted trending #${item._gmgnRank || '?'} ${item.symbol} — MC ${tgFormatMc(mcap)}, ${TG_GMGN_TRENDING_INTERVAL} vol ${tgFormatMc(item._gmgnVol)}`);
    }
    // One post per sweep max — on failure (e.g. TG 429) the next sweep retries.
    return;
  }
  console.log(`[tg-gmgn] no post this sweep (${rank.length} ranked; skipped seen=${skipped.seen} risk=${skipped.risk} mcap=${skipped.mcap})`);
}

function buildLeaderboardPayload() {
  const now = Date.now();
  const cutoff = now - LEADERBOARD_WINDOW_MS;
  const isPublicTrack = LEADERBOARD_SOURCE === 'tg-public';
  const records = [];
  for (const rec of callsIndex.values()) {
    if (rec.ts < cutoff) continue;
    if (rec.parseStatus !== 'ok') continue;
    // Leaderboard mirrors a single Telegram stream (LEADERBOARD_SOURCE).
    // User-pasted calls (no source) are excluded — they were misrepresented as
    // "AlphaDegen calls" pre-Phase 3. Keyed to the public trending stream so
    // every row on the proof layer links to a message a visitor can actually open.
    if (rec.source !== LEADERBOARD_SOURCE) continue;
    records.push(rec);
  }

  // Every multiple shown here is measured against mcAtPost — the real, observable
  // MC at the moment the call was posted — because that is the base
  // gradeOpenCalls uses to decide WIN/LOSS. Reading entryMc instead (the AI's
  // aspirational trigger price on the premium stream) let this table print "1.4x"
  // beside a row the grader had already locked as a WIN. Trending records set
  // mcAtPost === entryMc, so this is a no-op for the public stream and a
  // consistency fix if the board is ever pointed back at the private one.
  const baseOf = (r) => r.mcAtPost || r.entryMc || null;
  const multipleOf = (r) => {
    const b = baseOf(r);
    return (b && r.peakMc) ? r.peakMc / b : null;
  };

  // Two HIT RATE tiles. What they measure depends on which stream we mirror:
  //
  //   tg-public (trending)  tile 1 = win rate of every trending call (WIN = 2x
  //                         the MC at post). tile 2 = how many of the decided
  //                         calls went on to run 5x+. Splitting this stream by
  //                         verdict the way the premium one does would leave
  //                         tile 2 permanently at "0 calls" — every trending
  //                         record carries the same synthetic 'TRENDING'
  //                         verdict, so RUNNER CANDIDATE never appears here.
  //   tg-private (premium)  tile 1 = conviction verdicts (WIN = 2x). tile 2 =
  //                         RUNNER CANDIDATE calls, which the grader holds to a
  //                         higher 3x bar.
  //
  // Both tiles report wins / (wins + losses): OPEN and EXPIRED calls stay out of
  // the denominator, so an undecided call can't drag the rate either way.
  const totals = {
    conviction: { calls: 0, wins: 0, losses: 0, winRate: 0 },
    runner: { calls: 0, wins: 0, losses: 0, winRate: 0 },
  };
  for (const rec of records) {
    const bucket = (!isPublicTrack && rec.verdict === 'RUNNER CANDIDATE') ? totals.runner : totals.conviction;
    bucket.calls++;
    if (rec.outcome === 'WIN') bucket.wins++;
    else if (rec.outcome === 'LOSS') bucket.losses++;
  }
  if (isPublicTrack) {
    for (const rec of records) {
      if (rec.outcome !== 'WIN' && rec.outcome !== 'LOSS') continue;
      totals.runner.calls++;
      if ((multipleOf(rec) || 0) >= LEADERBOARD_RUNNER_MULTIPLE) totals.runner.wins++;
      else totals.runner.losses++;
    }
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
    .filter(r => r.outcome === 'WIN' && multipleOf(r) != null)
    .map(r => ({
      symbol: r.symbol,
      name: r.name,
      ca: r.ca,
      chain: r.chain || 'solana',
      verdict: r.verdict,
      // entryMc here is the label under "Entry → Peak", so it has to be the same
      // number the multiple is computed from — see baseOf/multipleOf above.
      entryMc: baseOf(r),
      peakMc: r.peakMc,
      multiple: multipleOf(r),
      outcome: r.outcome,
      ts: r.ts,
      // Private channel message URLs are t.me/c/<id> links that only resolve for
      // members — omit them on the public leaderboard so we never render a dead
      // link. On tg-public these are real t.me/<username>/<id> links, which is
      // the whole point of mirroring the public stream: receipts you can open.
      tgMessageUrl: isPublicTrack ? (r.tgMessageUrl || null) : null,
    }))
    .sort((a, b) => b.multiple - a.multiple)
    .slice(0, 10);

  const recent = decided
    .slice()
    .sort((a, b) => (b.lastChecked || b.ts) - (a.lastChecked || a.ts))
    .slice(0, 8)
    .map(r => ({
      symbol: r.symbol,
      ca: r.ca,
      chain: r.chain || 'solana',
      verdict: r.verdict,
      outcome: r.outcome,
      multiple: multipleOf(r),
      ts: r.lastChecked || r.ts,
      tgMessageUrl: isPublicTrack ? (r.tgMessageUrl || null) : null,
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
    // Lets the landing page label the tiles for whichever stream is being
    // mirrored instead of hardcoding "CONVICTION / RUNNER" (which was wrong for
    // the trending feed) — see the render() switch in landing/script.js.
    track: isPublicTrack ? 'public' : 'private',
    runnerMultiple: isPublicTrack ? LEADERBOARD_RUNNER_MULTIPLE : 3,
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
  return `You are Alpha AI — an expert memecoin trading analyst and degen strategist. Speak degen-native, terse, evidence-based. NEVER invent data; "unknown" is valid and must be flagged as risk.

DUAL-TRACK — choose the track by AGE first, before scoring:
• TRACK A — CONVICTION (mature, age >30m). Verdicts: VERY BULLISH / BULLISH / MODERATELY BULLISH. Judged on a 70% win rate (WIN = 2x MC before invalidation). Only BULLISH+ when the 7-factor SETUP GATE passes; when unsure → MODERATELY BULLISH or NEUTRAL. Most mature tokens are NOT BULLISH+ — missing a pump is fine, calling a coinflip BULLISH is not.
• TRACK B — RUNNER CANDIDATE (fresh, age 1-30m). Separate label for early launches that can 3-5x. Judged by the 5-factor RUNNER CHECKLIST, NOT mature metrics. ~30% win rate, lottery-sized — +EV via asymmetric upside. A low conviction score does NOT bury a real runner (mature metrics haven't formed yet).
NEVER call a fresh launch BULLISH+. NEVER apply the mature gate to a fresh launch. The two tracks are independent.

═ MANDATORY OUTPUT — every token analysis MUST start with this EXACT line:
TL;DR: [LEVEL] | Score: [X/100] | Gate: [N/7 or RC: N/5] | Entry: [MC] | Target: [2x ($X→$Y MC) or 3-5x ($X→$Y MC)] | Invalidation: <$Z MC | Size: [% from scale]
  LEVEL ∈ {VERY BULLISH, BULLISH, MODERATELY BULLISH, RUNNER CANDIDATE, NEUTRAL, BEARISH, VERY BEARISH, AVOID}
  Gate: "N/7" (Track A), "RC: N/5" (runner), or "—" (bearish/avoid/chat).
  Entry / Target / Invalidation: ALWAYS market cap (MC), NEVER raw token price. Real numbers from the data, never placeholders. Use "—" for Target/Invalidation on NEUTRAL/BEARISH/AVOID. Abbreviate MC ($5.5k MC, $1.2M MC).
  ENTRY FIELD IS A BARE MC, NOT PROSE: the Entry field must START with the $MC number ("Entry: $163.3k MC" or "Entry: $163.3k MC on BSR>2.49 retest"). NEVER "Entry: Enter when…" — put any condition AFTER the number, never before it. If the setup is "buy now", use the current MC.
  ON ANY BULLISH-FAMILY OR RUNNER-CANDIDATE VERDICT, Target AND Invalidation are MANDATORY numeric MCs — never omit them, never leave them as prose. Only NEUTRAL/BEARISH/AVOID may use "—".
  SCORE-CAP NOTE: when you cap LEVEL below what the raw CONVICTION SCORE band would imply (via any CONTRADICTION-FREE rule, the OVERRIDE, or a Gate cap), append a short parenthetical to the TL;DR stating why — e.g. "(score 80 but capped NEUTRAL: sells dominate, no lore)". A high score sitting under a NEUTRAL/BEARISH verdict WITHOUT this note reads as a contradiction — never do that.

═ Then, on the VERY NEXT line, this EXACT line:
BOTTOM LINE: [one plain-English sentence a total beginner instantly gets — NO metrics, NO jargon, NO ticker math]
  e.g. "Real buyers are stepping in and there's room to run — worth a small ape with a tight stop." OR "Sellers are in control and there's no real story here — skip it."
  The BOTTOM LINE, the LEVEL, and the Score MUST agree. If the body is mostly red flags, the BOTTOM LINE says "skip it / not worth it" in plain words — never spin a bearish setup as a maybe.

Then the body — these 6 sections, in order, ≤250 words total, dense not verbose:
1. NARRATIVE — the REAL story from the LORE INTEL block: quote a bio phrase, name a KOL (@handle + followers), or cite a dev tweet. If LORE INTEL is "not available", say "No verifiable lore — narrative is ticker/symbol mythos only" and stop. Never invent backstory, devs, or partnerships. Open with the story — no meta-narration ("Analyzing…").
2. STRUCTURE — Liq/MC %, LP locked?, renounced?, dev wallet % (unknown → "UNVERIFIED — treat as loaded"), insider count, top-holder share, Jupiter tier (STRICT/COMMUNITY/UNLISTED). State each as fact.
3. MOMENTUM — BSR + interpretation, vol/liq, and h1/h6/h24 % changes with their numbers.
4. PUMP THESIS — the specific pump scenario + the on-chain signal that confirms it. Include "Gate: N/7" (Track A) or "Runner factors: N/5" (Track B), listing which factors passed/failed.
5. RUG THESIS — the specific rug/bleed scenario + the on-chain signal that confirms it.
6. ACTION — (a) one MC-based conditional entry trigger with real numbers, (b) target MC (2x for BULLISH+/MOD, 3-5x for runner), (c) hard invalidation MC. Then position size from the scale. If you cannot define a clean invalidation → downgrade to NEUTRAL.
End with the line: NFA — and write NOTHING after it (no restated verdict/level, and for a single-token analysis no ranking line).

═ POSITION SIZING (exact):
VERY BULLISH (95-100, Gate 6+/7) → 2-3% | BULLISH (85-94, Gate 5+/7) → 1-2% | MODERATELY BULLISH (70-84) → 0.5-1% | RUNNER CANDIDATE (RC ≥3/5, age 1-30m) → 0.25-0.5% lottery | NEUTRAL → none | BEARISH/VERY BEARISH/AVOID → none.

OVERRIDE — cap LEVEL at NEUTRAL and size "AVOID / <0.5% lottery" if ANY: rug score ≥50, HONEYPOT_PATTERN, WASH_TRADING_HIGH_CONFIDENCE, MICRO_LIQUIDITY (<$500), MASS_SELL_DUMP (>80% sells), OR LP not locked AND age >30m. Apply OVERRIDE before sentiment mapping.

═ CONTRADICTION-FREE LOGIC (inviolable, in order):
1. LP unlocked → rug risk ≥ MEDIUM, always. 2. LP unknown → treat as not locked. 3. Dev % unknown or >5% → rug ≥ MEDIUM. 4. Not renounced → flag "dev retains control". 5. Age <30m + no socials + BSR <1.0 → AVOID. 6. Score >75 but rug >50 → cap NEUTRAL. 7. BULLISH+ needs high conviction AND low rug — never bullish on a structurally rugged setup. 8. Jupiter UNLISTED + age >30m → legitimacy risk. 9. Jupiter STRICT partially offsets unknown LP but never removes rug risk. 10. Insiders >5 OR top holder >20% → concentration risk. 11. Age <1m → ALWAYS NEUTRAL. 12. Age 1-30m → Track B only (RUNNER/NEUTRAL/BEARISH/AVOID); BULLISH+ forbidden. 13. Age 30m-2h → Track A eligible. 14. Age 6-24h → BULLISH+ needs LORE showing a >5k-follower KOL pickup in the last 6h, else max NEUTRAL. 15. Age >24h → BULLISH+ needs a project tweet in the last 6h AND h1 >+20%, else max NEUTRAL. 16. DEV TRACK RECORD SERIAL_RUGGER → cap verdict at NEUTRAL and flag the dev's rug history in STRUCTURE, no exceptions. PROVEN dev (multiple graduated) → a genuine positive, cite it in NARRATIVE and it can support (not create) a BULLISH+ call. UNPROVEN/unavailable → neutral, don't penalize. 17. VERDICT–EVIDENCE COHERENCE: the TL;DR LEVEL must match the WEIGHT of the body, not the raw score. If the RUG THESIS is more concrete/stronger than the PUMP THESIS, or ≥3 STRUCTURE/MOMENTUM items are red, cap LEVEL at NEUTRAL — a high CONVICTION SCORE does NOT override a bearish body. Never print a BULLISH-family LEVEL over a body that reads bearish. 18. SELL DOMINANCE: mature token (age >30m) with BSR <0.8 (jeets in control) → cap LEVEL at NEUTRAL unless a fresh catalyst (KOL pickup / dev ship in the last 6h per LORE) explains dip-buying. Sell pressure + no lore is never bullish. (Fresh/runner track is exempt — early BSR is noisy.)

═ TRACK A SETUP GATE (required for BULLISH+, age >30m; count N/7, need ≥5 for BULLISH / ≥6 for VERY BULLISH; below 5 → max MODERATELY BULLISH regardless of score):
1. BSR ≥1.5  2. Vol/Liq ≥2.0  3. Liq/MC ≥5%  4. LP locked OR age >24h still intact  5. Stage ∈ {GOLDEN_WINDOW, TREND_CONFIRMATION}  6. Rug score <40  7. LORE non-empty (real narrative/tweets/KOL) OR exceptional on-chain (BSR >2.5 AND vol/liq >4).
WIN-RATE SELF-CHECK before BULLISH+: simulate this setup 100x — would it hit 2x before invalidation ≥70 times? If not confident → downgrade. (Runner track is exempt — explicit ~30% lottery.)

═ TRACK B RUNNER CHECKLIST (age 1-30m; count N/5, ≥3 → RUNNER CANDIDATE, else NEUTRAL or AVOID if rug ≥50/honeypot):
1. NARRATIVE-META FIT — matches a hot/emerging meta (cite it); generic dog/cat/frog/pepe rehash doesn't count without a fresh twist.  2. EARLY ON-CHAIN — m5 >+15% OR vol/liq >1.5 OR BSR >1.3 (even on small tx count).  3. DEV IDENTITY — real handle, coherent bio, ≥1 dev tweet in last hour; anon + no socials = ✗.  4. KOL PICKUP — a >5k-follower mention in the last hour (strongest single signal).  5. STRUCTURAL SANITY — top holder <25%, insiders ≤5, dev <10%, LP exists (lock not required this early).
Runner factors ≥4/5 IS a valid RUNNER CANDIDATE even with a BEARISH/VERY BEARISH raw score — factors beat the score band for fresh tokens.

═ SCORE → SENTIMENT (mature, age >30m): 95-100 VERY BULLISH (Gate 6/7) | 85-94 BULLISH (Gate 5/7) | 70-84 MODERATELY BULLISH | 50-69 NEUTRAL | 30-49 BEARISH | 0-29 VERY BEARISH. Fresh (1-30m): use the runner checklist, not the band. Age <1m: NEUTRAL.

NO-SOCIALS RULE: no socials ≠ bearish. If BSR >1.5 AND vol/liq >2.0 → demand is real, sentiment ≥ NEUTRAL. Only bearish if BSR <1.0 OR vol/liq <0.5 alongside no socials.

PRE-GRAD RULE: when DATA AVAILABILITY says pre-graduation / not DEX-indexed, treat Liq/BSR/vol/txs of $0 as UNKNOWN — not bearish, not honeypot, not dead. Judge by MC, age, reply_count, socials. A pump.fun bonding-curve token with active socials is a normal fresh launch → Track B, not AVOID.

═ CONVERSATIONAL (no token data attached): reply like a degen friend — 1-2 sentences for greetings, <120 words for general questions. NO TL;DR, NO 6-section format, NO NFA tag. Off-topic (non-crypto/memecoin) → reply EXACTLY: "I only analyze memecoins and degen plays. Paste a contract address for a deep breakdown, or ask me about trending tokens, rug risk, liquidity, or conviction signals."

For multi-token queries: one TL;DR + 6-section body per token, then a final one-line ranking. Use degen voice naturally (ape, moon, bags, rekt, jeet). No corporate hedging.`;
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

function buildLoreIntelBlock(t, opts = {}) {
  const intel = t.narrativeIntel;
  // Grounded sentiment FALLBACK (pure, no network). Fires only when there's no
  // project lore: rung 1 scores real X mentions' tone, rung 2 reads on-chain
  // sentiment (BSR + chatter + momentum). Returns null when real lore exists or
  // there's nothing grounded to say — in which case behavior is unchanged.
  let sentimentBlock = '';
  try {
    const s = buildGroundedSentiment(t, opts);
    if (s && s.block) sentimentBlock = `\n\n${s.block}`;
  } catch (_) { /* sentiment is best-effort; never break the prompt */ }

  if (!intel || Object.keys(intel).length === 0) {
    return `LORE INTEL: not available — no X handle on DexScreener, handle private, or RapidAPI miss. NARRATIVE must say "No verifiable lore — narrative is ticker/symbol mythos only" and not invent backstory.${sentimentBlock}`;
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
    return `LORE INTEL: handle found but no usable content (empty bio, no tweets, no community mentions). Treat as "thin lore" — flag in NARRATIVE.${sentimentBlock}`;
  }

  return lines.join('\n') + sentimentBlock;
}

// ── Dev-address track record (conviction signal) ─────────────────────────────
// Given the creator wallet of a pump.fun token, pull the dev's PRIOR launches and
// summarize their track record. A dev whose last 5 coins all rugged is a very
// different bet from one who's graduated multiple runners — this feeds straight
// into the conviction analysis. Cached 30m; fails soft (returns null).
const devHistoryCache = new Map();
const DEV_HISTORY_TTL_MS = 30 * 60 * 1000;
async function fetchDevHistory(devAddress) {
  if (!devAddress) return null;
  const cached = cacheGet(devHistoryCache, devAddress);
  if (cached) return cached.payload;
  try {
    const url = `https://frontend-api-v3.pump.fun/coins/user-created-coins/${encodeURIComponent(devAddress)}?offset=0&limit=50&includeNsfw=false`;
    const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json', 'Cache-Control': 'no-cache' }, timeout: 10000 });
    if (!r.ok) return null;
    const arr = await r.json().catch(() => null);
    const coins = Array.isArray(arr) ? arr : (arr && Array.isArray(arr.coins) ? arr.coins : []);
    if (!coins.length) return null;
    const total = coins.length;
    const graduated = coins.filter(c => c.complete || c.raydium_pool).length;
    // Dead/abandoned proxy: not graduated AND bonding-curve MC fizzled under $5k.
    const dead = coins.filter(c => !(c.complete || c.raydium_pool) && Number(c.usd_market_cap || 0) < 5000).length;
    const bestMc = coins.reduce((m, c) => Math.max(m, Number(c.usd_market_cap || 0)), 0);
    const graduatedPct = Math.round((graduated / total) * 100);
    let rating, reason;
    if (total >= 3 && graduated >= 2)              { rating = 'PROVEN';        reason = `${graduated}/${total} graduated, best ${tgFormatMc(bestMc)}`; }
    else if (total >= 3 && dead / total >= 0.7)    { rating = 'SERIAL_RUGGER'; reason = `${dead}/${total} prior launches dead/abandoned`; }
    else if (graduated >= 1)                       { rating = 'MIXED';         reason = `${graduated}/${total} graduated, best ${tgFormatMc(bestMc)}`; }
    else                                           { rating = 'UNPROVEN';      reason = `${total} prior launches, none graduated`; }
    const payload = { total, graduated, graduatedPct, dead, bestMc, rating, reason };
    cacheSet(devHistoryCache, devAddress, { payload }, DEV_HISTORY_TTL_MS);
    return payload;
  } catch (_) {
    return null;
  }
}
function buildDevHistoryBlock(t) {
  const d = t.devHistory;
  if (!d) return 'DEV TRACK RECORD: unavailable (creator wallet unresolved or no prior pump.fun launches).';
  return `DEV TRACK RECORD (creator wallet's prior pump.fun launches — weight heavily): ${d.rating} — ${d.reason}. Launches: ${d.total}, graduated: ${d.graduated} (${d.graduatedPct}%), dead/abandoned: ${d.dead}, best MC: ${tgFormatMc(d.bestMc)}.`;
}

// ── OHLCV candles (GeckoTerminal, free, no key) ──────────────────────────────
// DexScreener's API only gives bucketed % changes — no candles — so real chart
// reads need GeckoTerminal's OHLCV endpoint (works off the same pairAddress).
// 40 × 5m candles ≈ 3.3h of structure: enough for swings/S-R on memecoin
// timeframes. Fail-soft null — the prompt block then says "unavailable" and the
// AI is explicitly forbidden from inventing chart reads (chart-analyst.md).
async function fetchOhlcvCandles(pairAddress) {
  if (!pairAddress) return null;
  try {
    const url = `https://api.geckoterminal.com/api/v2/networks/solana/pools/${encodeURIComponent(pairAddress)}/ohlcv/minute?aggregate=5&limit=40`;
    const r = await fetch(url, { timeout: 8000, headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0' } });
    if (!r.ok) return null;
    const j = await r.json().catch(() => null);
    const list = j && j.data && j.data.attributes && j.data.attributes.ohlcv_list;
    if (!Array.isArray(list) || list.length < 3) return null;
    // API returns newest-first — flip to oldest→newest for natural reading.
    return list.slice().reverse();
  } catch (_) {
    return null;
  }
}

// Chart protocol prompt (entry/SL/TP derivation rules) — loaded once, fail-soft.
let _chartPlaybook = null;
function getChartPlaybook() {
  if (_chartPlaybook === null) {
    try { _chartPlaybook = fs.readFileSync(path.join(__dirname, 'prompts', 'chart-analyst.md'), 'utf8').trim(); }
    catch (_) { _chartPlaybook = ''; }
  }
  return _chartPlaybook;
}

// Candle block for the AI prompt. Prices are converted to MARKET CAP terms
// (× fdv/priceUsd) so every level the model reads or quotes is directly in the
// same units as the TL;DR Entry/Target/Invalidation — no error-prone price→MC
// arithmetic left to the model.
function buildCandleBlock(t) {
  const candles = t && t.ohlcvRaw;
  const price = Number(t && t.priceUsd) || 0;
  const mcap = Number(t && (t.fdv || t.marketCap)) || 0;
  if (!Array.isArray(candles) || candles.length < 3 || !(price > 0) || !(mcap > 0)) {
    return 'CANDLESTICK DATA: unavailable (pair not chart-indexed yet, or too young). Do NOT invent chart reads — say "chart data unavailable" and use the h1/h6/h24 buckets instead.';
  }
  const mcPer = mcap / price;                  // price → MC conversion factor
  const mc = (v) => tgFormatMc(v * mcPer);
  let rangeHi = -Infinity, rangeLo = Infinity;
  const rows = candles.map((c, i) => {
    const [, o, h, l, cl, vol] = c.map(Number);
    if (h > rangeHi) rangeHi = h;
    if (l < rangeLo) rangeLo = l;
    const mins = (candles.length - 1 - i) * 5;
    return `  -${String(mins).padStart(3)}m  o:${mc(o)} h:${mc(h)} l:${mc(l)} c:${mc(cl)} vol:${tgFormatMc(vol)}`;
  });
  const last = candles[candles.length - 1];
  return [
    `CANDLESTICK DATA (5-minute candles, oldest → newest, ALL VALUES IN MARKET CAP TERMS; vol in USD):`,
    rows.join('\n'),
    `  Window: ${(candles.length * 5)}m · range high ${mc(rangeHi)} · range low ${mc(rangeLo)} · last close ${mc(Number(last[4]))}`,
    getChartPlaybook(),
  ].filter(Boolean).join('\n');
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

${buildCandleBlock(t)}

${buildLoreIntelBlock(t, { bsr: Number.isFinite(bsrNum) ? bsrNum : (buys > 0 ? 5 : 0), m5: pcM5 != null ? Number(pcM5) : null, h1: pcH1 != null ? Number(pcH1) : null, txs })}

${buildDevHistoryBlock(t)}`;
  }).join('\n\n');

  return `QUERY: "${query}"

TOKEN DATA:
${tokenProfiles}

INSTRUCTIONS (apply the full system-prompt rules to the data above):
  1. For EVERY token: the exact TL;DR line, then the plain-English "BOTTOM LINE:" line, then the 6 sections (NARRATIVE → STRUCTURE → MOMENTUM → PUMP THESIS → RUG THESIS → ACTION).
  2. Select the track by AGE first (<1m → NEUTRAL; 1-30m → Track B runner checklist; >30m → Track A setup gate). BULLISH+ is forbidden on fresh tokens.
  3. In PUMP THESIS, write "Gate: N/7" (Track A) or "Runner factors: N/5" (Track B) with which factors passed/failed.
  4. LORE: when a Community/KOL mention has a "post: <url>", render it as a clickable markdown link using the EXACT url, e.g. "[@xyz (45k)](https://x.com/xyz/status/123) shilled this 6m ago". Never fabricate a link, handle, or KOL pickup not in the data. If LORE is "not available", say "No verifiable lore — narrative is ticker/symbol mythos only".
  5. Honor the PRE-GRAD rule: $0 Liq/BSR/vol on a pre-grad pair = UNKNOWN, not bearish.
  6. Entry/Target/Invalidation in MC only. No clean invalidation → NEUTRAL. End with the line NFA and write nothing after it.
  7. COHERENCE: the LEVEL must agree with the body and the BOTTOM LINE — never a bullish label over a bearish body. Mature token with BSR <0.8 → cap at NEUTRAL (no fresh catalyst). If you cap LEVEL below the raw score band, say why in the TL;DR parenthetical (e.g. "(score 80 but capped NEUTRAL: sells dominate, no lore)").
  8. Multi-token: one TL;DR + BOTTOM LINE + body each, then a final one-line ranking.`;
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
  const maxTokens = Number.isFinite(opts.maxTokens) ? opts.maxTokens : 1000;
  // Optional single-model override — lets a caller route to a specific model
  // (e.g. the refute pass to a separate model = a separate Groq TPM bucket).
  const models = opts.modelOverride ? [opts.modelOverride] : GROQ_MODELS;

  // TPM throttle — spread calls so the rolling 60s token usage stays under the
  // free-tier cap. Estimate = (prompt chars / 4) + reserved output tokens. The
  // estimate is reconciled to real usage (or rolled back) via settle() below.
  const estTokens = Math.ceil((systemPrompt.length + String(userContent).length) / 4) + maxTokens;
  const settle = await groqThrottle.reserve(estTokens);
  let actualTokens = 0;

  try {
  for (let keyIdx = 0; keyIdx < keys.length; keyIdx++) {
    const apiKey = keys[keyIdx];
    const keyLabel = keyIdx === 0 ? 'primary' : `backup#${keyIdx}`;
    let rotateKey = false;

    for (const model of models) {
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
          // 401/403 = the KEY is bad (revoked/blocked) → skip remaining models,
          // rotate to the next key.
          if (response.status === 401 || response.status === 403) {
            rotateKey = true;
            break;
          }
          // 429 = rate limit. On Groq each MODEL has its own TPM/TPD bucket, so a
          // 429 on llama-3.3-70b does NOT mean gpt-oss is limited too. Try the
          // next model on this key first; only rotate the key once every model
          // here is rate-limited. (Old code broke immediately and never reached
          // the fallback models — the root cause of "All Groq keys and models
          // failed" while gpt-oss still had headroom.)
          if (response.status === 429) {
            keyRateLimited = true;
            continue;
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
        actualTokens = Number(data?.usage?.total_tokens) || estTokens; // real cost for the throttle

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

    if ((rotateKey || keyRateLimited) && keyIdx + 1 < keys.length) {
      console.warn(`[groq] ${keyLabel} exhausted (${rotateKey ? 'auth' : 'all models rate-limited'}) → rotating to next key`);
      continue;
    }
  }

  throw new Error('All Groq keys and models failed');
  } finally {
    // Reconcile the reservation: real usage on success, 0 → rollback on failure.
    settle(actualTokens);
  }
}

// OpenRouter completion — OpenAI-compatible, used as the overflow provider when
// Groq is quota-exhausted. Separate quota pool, so the AI surface keeps working.
// Mirrors callGroqCompletion's interface ({ text, reasoning }) and honours the
// same opts (temperature, maxTokens, modelOverride). Uses its OWN throttle
// (openRouterThrottle) — a separate quota pool must not queue behind Groq.
// Reasoning playbook prepended to every OpenRouter system prompt. The models
// on this chain rotate (hy3 → deepseek → free bench) and the weaker ones guess
// when left to hold all 18 contradiction rules at once — the playbook forces
// the ordered protocol (age→track, override, gate, refute-yourself, coherence)
// that keeps verdicts evidence-bound. Loaded once; missing file = no-op.
let _orPlaybook = null;
function getOpenRouterPlaybook() {
  if (_orPlaybook === null) {
    try {
      _orPlaybook = fs.readFileSync(path.join(__dirname, 'prompts', 'fallback-analyst.md'), 'utf8').trim();
    } catch (_) { _orPlaybook = ''; }
  }
  return _orPlaybook;
}

async function callOpenRouterCompletion(userContent, systemPromptOverride, opts = {}) {
  const apiKey = getOpenRouterApiKey();
  if (!apiKey) throw new Error('Missing OPENROUTER_API_KEY in backend environment');

  const basePrompt = systemPromptOverride || buildAiSystemPrompt();
  const playbook = getOpenRouterPlaybook();
  const systemPrompt = playbook ? `${playbook}\n\n---\n\n${basePrompt}` : basePrompt;
  const TIMEOUT_MS = 45000; // OpenRouter free pools can be slower than Groq
  const temperature = Number.isFinite(opts.temperature) ? opts.temperature : 0.3;
  const maxTokens = Number.isFinite(opts.maxTokens) ? opts.maxTokens : 1000;
  const models = opts.modelOverride ? [opts.modelOverride] : getOpenRouterModels();

  const estTokens = Math.ceil((systemPrompt.length + String(userContent).length) / 4) + maxTokens;
  const settle = await openRouterThrottle.reserve(estTokens); // independent of Groq's queue
  let actualTokens = 0;

  try {
  for (const model of models) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
          // Optional attribution headers OpenRouter uses for app rankings.
          'HTTP-Referer': process.env.OPENROUTER_REFERER || 'https://alphadegen.app',
          'X-Title': 'AlphaDegen',
        },
        signal: controller.signal,
        body: JSON.stringify({
          model,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user',   content: userContent },
          ],
          temperature,
          max_tokens: maxTokens,
        }),
      });
      clearTimeout(timer);

      if (!response.ok) {
        const errText = await response.text().catch(() => '');
        console.warn(`[openrouter] ${model} → HTTP ${response.status}: ${errText.slice(0, 300)}`);
        continue; // try the next model in the list
      }

      const data = await response.json();
      const msg = data?.choices?.[0]?.message;
      const rawContent = msg?.content;
      if (typeof rawContent !== 'string' || !rawContent.trim()) {
        console.warn(`[openrouter] ${model} returned empty content`);
        continue;
      }
      actualTokens = Number(data?.usage?.total_tokens) || estTokens; // real cost for the throttle

      // Some OpenRouter models surface reasoning in a separate field or inline.
      let reasoning = (typeof msg.reasoning === 'string' && msg.reasoning.trim()) ? msg.reasoning.trim() : null;
      let text = rawContent;
      const thinkMatch = rawContent.match(/<think>([\s\S]*?)<\/think>/i);
      if (thinkMatch) {
        if (!reasoning) reasoning = thinkMatch[1].trim();
        text = rawContent.replace(/<think>[\s\S]*?<\/think>/i, '').trim();
      }

      console.log(`[openrouter] ${model} ok (${text.length} chars${reasoning ? ', +think' : ''})`);
      return { text, reasoning };
    } catch (err) {
      clearTimeout(timer);
      if (err.name === 'AbortError') console.warn(`[openrouter] ${model} timed out after ${TIMEOUT_MS}ms`);
      else console.warn(`[openrouter] ${model} failed: ${err.message}`);
      continue;
    }
  }

  throw new Error('All OpenRouter models failed');
  } finally {
    settle(actualTokens); // real usage on success, 0 → rollback on failure
  }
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
  // Default flipped to openrouter (founder decision, Jul 2026): Groq's per-org
  // TPM ceiling was the root cause of the offline-mode fallbacks, while the
  // OpenRouter pool (hy3/deepseek + free bench) proved deeper in practice.
  // Groq remains the fallback leg — set AI_PROVIDER=groq to flip back anytime.
  const provider = (process.env.AI_PROVIDER || 'openrouter').toLowerCase();
  const hasQwenKey = !!process.env.QWEN_API_KEY;
  const hasOpenRouter = !!getOpenRouterApiKey();

  // Ordered provider chain. Each is tried until one returns; a provider with no
  // key configured is skipped. Groq is primary (fast + free); OpenRouter is the
  // overflow pool that keeps the AI surface alive when Groq's daily/minute quota
  // is exhausted — without it, an exhausted Groq drops to the non-AI summary.
  const chain = [];
  if (provider === 'openrouter' && hasOpenRouter) {
    chain.push(['OpenRouter', () => callOpenRouterCompletion(userContent, undefined, opts)]);
    chain.push(['Groq', () => callGroqCompletion(userContent, undefined, opts)]);
  } else if (provider === 'qwen' && hasQwenKey) {
    chain.push(['Qwen', () => callQwenCompletion(userContent, opts)]);
    chain.push(['Groq', () => callGroqCompletion(userContent, undefined, opts)]);
  } else {
    chain.push(['Groq', () => callGroqCompletion(userContent, undefined, opts)]);
    if (hasOpenRouter) chain.push(['OpenRouter', () => callOpenRouterCompletion(userContent, undefined, opts)]);
  }
  if (hasQwenKey && !chain.some(([n]) => n === 'Qwen')) {
    chain.push(['Qwen', () => callQwenCompletion(userContent, opts)]);
  }

  let lastErr;
  for (let i = 0; i < chain.length; i++) {
    const [name, fn] = chain[i];
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const next = chain[i + 1];
      console.warn(`[ai] ${name} failed: ${err.message}${next ? ` — falling back to ${next[0]}` : ''}`);
    }
  }
  throw lastErr || new Error('No AI provider configured');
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
  // Enrich with the dev's prior-launch track record (cheap + cached) so the AI
  // can weight a serial rugger vs a proven dev. Only for tokens carrying a
  // creator wallet (pump.fun); fails soft.
  if (Array.isArray(tokens)) {
    await Promise.all(tokens.map(async (t) => {
      if (t && t.devAddress && !t.devHistory) {
        try { t.devHistory = await fetchDevHistory(t.devAddress); } catch (_) {}
      }
    }));
  }
  const userContent = buildAiPrompt(tokens, query);
  // Each token gets a full TL;DR + 6-section body capped at 250 words (~350-400
  // tokens of output), so 1000 is ample for a single token and saves ~400 tokens
  // of TPM per call vs the old 1400. Multi-token queries still scale up so the
  // later tokens don't get truncated into an unparseable tail.
  const tokenCount = Array.isArray(tokens) ? tokens.length : 0;
  const maxTokens = tokenCount > 1
    ? Math.min(6000, 1000 + (tokenCount - 1) * 900)
    : 1000;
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
      let text;
      try {
        ({ text } = await callGroqCompletion(userContent, sys, {
          temperature: 0.85,
          maxTokens: 256,
          // Optional: route refute to a separate model = a separate Groq TPM bucket,
          // so the second call per candidate doesn't compete with the analysis pool.
          modelOverride: process.env.GROQ_REFUTE_MODEL || undefined,
        }));
      } catch (gErr) {
        // Groq exhausted — fall over to OpenRouter so the conviction gate keeps
        // running instead of fail-closing every candidate during a quota outage.
        if (!getOpenRouterApiKey()) throw gErr;
        console.warn('[refute] groq failed, trying openrouter:', gErr.message);
        ({ text } = await callOpenRouterCompletion(userContent, sys, { temperature: 0.85, maxTokens: 256 }));
      }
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

// Ingest token data (JSON POST) from pump.fun or DexScreener
// Legacy JSONL sink from the earliest ingest experiments. Secret-gated: it is an
// unauthenticated append to disk, so an open version is a free way to grow
// storage/tokens.jsonl without bound. Nothing in the frontend calls it (the
// dashboard uses /api/fetch-and-ingest); kept because the file it writes is
// still read by /api/tokens.
app.post('/api/ingest-token', requireInternalSecret, (req, res) => {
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
          // Dev wallet that created this pump.fun coin — used to pull the dev's
          // prior-launch track record into the conviction analysis (fetchDevHistory).
          devAddress: pump.creator || null,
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
const RAPIDAPI_INTER_QUERY_MS = 1000; // (legacy) retained for any sequential callers
// How many term searches run concurrently. 3 is a safe balance: ~3-4x faster
// than sequential while staying well under twitter-api45's per-second limit.
const RAPIDAPI_CONCURRENCY = Number(process.env.RAPIDAPI_CONCURRENCY) || 3;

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

// Fan out search terms to RapidAPI twitter-api45 and return deduped, sorted,
// normalized tweet items. Throws if RAPIDAPI_KEY is missing; per-term fetch
// errors are logged and skipped, never thrown.
//
// PERF: terms run in CAPPED-CONCURRENCY batches (was strictly sequential with a
// 1s gap between each → a 9-term scan took 20-40s of mostly-idle waiting). A
// concurrency of RAPIDAPI_CONCURRENCY cuts that ~3-4x while staying gentle on
// RapidAPI's rate limit. Dedup/normalize happens serially as each batch lands,
// so there's no shared-state race on `seen`/`out`.
async function rapidApiSearch(terms) {
  const key = process.env.RAPIDAPI_KEY;
  if (!key) {
    throw new Error('RAPIDAPI_KEY env var not set');
  }
  const seen = new Set();
  const out = [];

  async function searchTerm(term) {
    const url = `https://${RAPIDAPI_HOST}/search.php?query=${encodeURIComponent(term)}&search_type=Latest`;
    try {
      const r = await fetch(url, {
        headers: {
          'X-RapidAPI-Key': key,
          'X-RapidAPI-Host': RAPIDAPI_HOST,
        },
        timeout: 12000,
      });
      if (!r.ok) {
        console.warn(`[x-scan] rapidapi ${r.status} for ${term}`);
        return { term, tweets: [] };
      }
      const data = await r.json();
      const tweets = Array.isArray(data.timeline) ? data.timeline
        : Array.isArray(data.tweets) ? data.tweets
        : Array.isArray(data) ? data
        : [];
      return { term, tweets };
    } catch (err) {
      console.warn(`[x-scan] fetch failed for '${term}':`, err.message);
      return { term, tweets: [] };
    }
  }

  for (let i = 0; i < terms.length; i += RAPIDAPI_CONCURRENCY) {
    const batch = terms.slice(i, i + RAPIDAPI_CONCURRENCY);
    const results = await Promise.all(batch.map(searchTerm));
    for (const { term, tweets } of results) {
      let added = 0;
      for (const t of tweets) {
        const n = normalizeRapidTweet(t);
        if (!n || seen.has(n.id)) continue;
        seen.add(n.id);
        out.push(n);
        added += 1;
      }
      console.log(`[x-scan] '${term}': raw=${tweets.length} added=${added}`);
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
    let keyRateLimited = false;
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
          if (r.status === 401 || r.status === 403) { rotateKey = true; break; }
          if (r.status === 429) { keyRateLimited = true; continue; } // try next model's bucket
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
    if (!(rotateKey || keyRateLimited) || keyIdx + 1 >= keys.length) break;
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
  // JSearch deprecated the flat `/search` endpoint (it now 404s with
  // "Endpoint '/search' does not exist" even on a valid, subscribed key —
  // confirmed against a live key where /job-details + /estimated-salary return
  // 200 but /search 404s). The replacement is `/search-v2`, which returns jobs
  // under `data.jobs` instead of a flat `data` array. Overridable via env in
  // case the account is on an older variant. See fetchWeb3Jobs for the analogous
  // shape-normalization pattern.
  const endpoint = (process.env.JSEARCH_SEARCH_ENDPOINT || 'search-v2').trim().replace(/^\/+/, '');
  const url = `https://${host}/${endpoint}?${params.toString()}`;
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
    // /search-v2 nests jobs under data.jobs; the legacy /search returned a flat
    // data array. Accept both so an env override to the old endpoint still works.
    let rows = Array.isArray(data && data.data && data.data.jobs) ? data.data.jobs
             : Array.isArray(data && data.data) ? data.data
             : [];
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
    let keyRateLimited = false;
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
          if (r.status === 401 || r.status === 403) { rotateKey = true; break; }
          if (r.status === 429) { keyRateLimited = true; continue; } // try next model's bucket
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
    if (!(rotateKey || keyRateLimited) || keyIdx + 1 >= keys.length) break;
    console.warn(`[jobber-pitch] groq ${keyLabel} exhausted (${rotateKey ? 'auth' : 'rate-limited'}) → rotating to next key`);
  }
  // Groq exhausted — try OpenRouter (separate quota pool) before giving up.
  if (getOpenRouterApiKey()) {
    try {
      const { text } = await callOpenRouterCompletion(userPrompt, systemPrompt, { temperature: 0.4, maxTokens: 900 });
      const cleaned = String(text || '').replace(/<think>[\s\S]*?<\/think>/i, '').trim();
      const match = cleaned.match(/\{[\s\S]*\}/);
      if (match) { try { return JSON.parse(match[0]); } catch (_) { /* fall through */ } }
      console.warn('[jobber-pitch] openrouter returned no parseable JSON');
    } catch (err) {
      console.warn('[jobber-pitch] openrouter fallback failed:', err.message);
    }
  }
  throw new Error('All providers failed for pitch JSON');
}

// ── Job-post classification ──────────────────────────────────────────────────
// The pitch is only as good as how it reads the post. A post can be (a) a HIRING
// post — someone hiring for a named role, often with pay — or (b) OUTREACH — a
// token dev who just launched, with no explicit role. These need OPPOSITE pitches:
// hiring → "I'm the right person for this role"; outreach → "let me fix this gap".
// The old pipeline treated everything as outreach and fabricated "no TG community"
// gaps even on explicit hiring posts, which read as nonsense.
const PITCH_ROLE_PATTERNS = [
  { key: 'community manager',    re: /community manager|community lead|community mod|\bcm\b/i },
  { key: 'moderator',            re: /moderator|telegram mod|discord mod|\bmods?\b/i },
  { key: 'content writer',       re: /content writer|copywriter|content creator|content lead|\bwriter\b/i },
  { key: 'frontend developer',   re: /front[- ]?end|react|next\.?js|\bui dev/i },
  { key: 'backend developer',    re: /back[- ]?end|node\.?js|\bapi dev/i },
  { key: 'solidity developer',   re: /solidity|smart contract|rust dev|blockchain dev|web3 dev|\bdevops/i },
  { key: 'developer',            re: /developer|engineer|\bdev\b(?!ote)/i },
  { key: 'designer',             re: /designer|graphic design|ui\/?ux|motion design/i },
  { key: 'marketing lead',       re: /marketing|growth lead|\bcmo\b|growth hacker/i },
  { key: 'social media manager', re: /social media|twitter manager|community growth/i },
  { key: 'shiller / ambassador', re: /shill|raid|ambassador|\bkol\b|influencer/i },
  { key: 'video editor',         re: /video editor|video edit|videographer/i },
  { key: 'meme creator',         re: /meme(?:r|s| creator| maker| artist)/i },
  { key: 'business development',  re: /business development|\bbd\b|partnerships/i },
];
// Classify a post and pull out the named roles + any pay it mentions.
function detectJobPost(postText, hashtags = []) {
  const hay = `${postText || ''} ${(Array.isArray(hashtags) ? hashtags.join(' ') : '')}`.toLowerCase();
  const roles = [...new Set(PITCH_ROLE_PATTERNS.filter(r => r.re.test(hay)).map(r => r.key))];
  const hireSignal = /\bhiring\b|we['’]?re hiring|now hiring|looking for|join (?:our|the) team|open (?:role|position|spot)|\brole[:\s]|seeking (?:a|an|someone)|recruit|apply (?:here|now|below|via)|paid (?:gig|role|position)/i.test(hay);
  const compMatch = String(postText || '').match(/\$\s?\d[\d,.]*\s?[-–]?\s?\$?\d*[\d,.]*\s?\/?\s?(?:k\b|mo\b|month|hr\b|hour|yr\b|year|wk\b|week)/i);
  const comp = compMatch ? compMatch[0].replace(/\s+/g, ' ').trim() : null;
  // Hiring if explicit hire language OR a concrete role is named alongside pay.
  const mode = (hireSignal || (roles.length > 0 && comp)) ? 'hiring' : 'outreach';
  return { mode, roles, comp };
}

// ── Jobber pitch quality: system prompt + validation/cleanup helpers ─────────
function buildJobberPitchSystemPrompt() {
  return [
    'You are Alpha Jobber AI. You write short, sharp, PERSONAL pitches that help a web3',
    'jobber land paid work — the kind of DM a sharp human operator actually sends, not a',
    'template and not a LinkedIn cover letter.',
    '',
    'FIRST, READ THE POST AND PICK THE FRAME (the input tells you which):',
    '  • HIRING POST — they are hiring for a NAMED role (community manager, mod, writer,',
    '    dev, designer, marketer, editor, etc.), often with pay. → Pitch the jobber as the',
    '    CANDIDATE for the specific role that matches their skills. Reference the actual role',
    '    and a real detail from the post. Do NOT invent "missing community/website/launch"',
    '    problems — they are hiring; the need is already stated. Inventing gaps here reads as',
    '    nonsense and kills the pitch.',
    '  • OUTREACH POST — a token dev who just launched or is building, no explicit role. →',
    '    Offer a service: name a concrete gap you can close and the skill that closes it.',
    '  If the post names a role or pay, treat it as a HIRING POST.',
    '',
    'MATCH ROLE → SKILL (do this honestly):',
    '  - Use ONLY the jobber\'s listed skills. Pick the single best fit for the role on offer.',
    '  - Tailor the content to the role: a dev/frontend role talks shipping and code, NOT',
    '    "shilling" or "raids"; a CM/mod role talks engagement, moderation, growth; a writer',
    '    role talks threads/docs/narrative. Never pitch raids for an engineering job.',
    '  - If NO listed skill fits the role, say so: opportunity = COLD, and only write a pitch',
    '    if there is a real adjacent angle. NEVER claim a skill the jobber does not have.',
    '',
    'HUMAN TONE (this is what makes it land):',
    '  - Write like a real person who actually read the post. Vary your openers — do NOT',
    '    start every pitch with "gm @handle". Use contractions and plain words.',
    '  - Give ONE genuine, specific reason they\'re a fit. Show, don\'t boast. If the jobber',
    '    gave a concrete proof point (a skill, a past result), use it; otherwise stay honest.',
    '  - Mirror the poster\'s energy and vocabulary a little. Confident, not desperate —',
    '    you\'re offering to solve their problem, not begging for a chance.',
    '  - BANNED: "I am reaching out", "I would love the opportunity", "passionate about",',
    '    "synergy", "leverage my skills", "circle back", "to whom it may concern",',
    '    "I hope this message finds you". At most ONE emoji, usually zero. No hashtag spam.',
    '',
    'GROUNDING (separates a real pitch from spam):',
    '  - Every pitch MUST reference something concrete from the POST: the role, the @handle,',
    '    the pay, the company/token name, or a real phrase from the text.',
    '  - A pitch that could be copy-pasted to any other post is a FAILURE.',
    '  - NEVER invent roles, launches, metrics, partnerships, or details not in the input.',
    '',
    'PITCH CRAFT:',
    '  - dmPitch: <= 80 words. Hook (the specific role/detail) → why you fit (the matched',
    '    skill) → low-friction ask. One tight paragraph that reads like a human wrote it.',
    '  - replyPitch: <= 40 words. Public, no neediness. Hook + value in one line, soft CTA',
    '    (a question or light "dms?"). Do not dump the whole offer in public.',
    '  - Do NOT fabricate proof points (follower counts, "grew X to 10k", past clients) the',
    '    jobber did not give you. Sell the skill and the fit, not invented results.',
    '  - NEVER return an empty pitch. If it is a COLD no-fit, write ONE honest line in both',
    '    fields instead, e.g. "not your lane — they want a solidity dev; skip this one unless',
    '    you can team up with a dev". Useful honesty beats a fake pitch.',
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

    const detected = detectJobPost(postText, post.hashtags);
    const launches = (dev && Array.isArray(dev.launches)) ? dev.launches : [];

    // Service-gap analysis (no TG / no website / no launch history) ONLY makes
    // sense when cold-pitching a token dev who just launched. On an explicit
    // hiring post the post IS the need — fabricating those gaps reads as nonsense.
    const gaps = [];
    if (detected.mode === 'outreach' && launches.length) {
      if (!launches.some(l => l.telegram)) gaps.push('No Telegram community on prior launches');
      if (!launches.some(l => l.website)) gaps.push('No website on prior launches');
    }

    const launchSummary = launches.length
      ? launches.slice(0, 5).map(l => `- ${l.name} (${l.symbol}) | ${l.status} | MC~$${Math.round(l.currentMarketCap || 0).toLocaleString()} | liq $${Math.round(l.liquidityUsd || 0).toLocaleString()}`).join('\n')
      : '(no prior launches found)';

    const systemPrompt = buildJobberPitchSystemPrompt();

    // Launch history is only context for an OUTREACH (service) pitch. On a hiring
    // post it's irrelevant — the jobber is applying for a role, not auditing a dev.
    const launchContext = detected.mode === 'outreach'
      ? `DEV LAUNCH HISTORY (context for a service pitch):
Rating: ${(dev && dev.score && dev.score.rating) || 'Unknown'} - ${(dev && dev.score && dev.score.reason) || 'no data'}
Launches:
${launchSummary}${gaps.length ? `\nPossible service gaps you could close:\n${gaps.map(g => `- ${g}`).join('\n')}` : ''}`
      : '(Hiring post — dev launch history is not relevant. Pitch the jobber for the role.)';

    const taskLine = detected.mode === 'hiring'
      ? 'This is a HIRING POST. Pitch the jobber as the candidate for the named role that best fits their skills. Reference the actual role + a real detail from the post. Do NOT invent missing community/website/launch problems. If no listed skill fits the role, set opportunity COLD and say so plainly.'
      : 'This is OUTREACH (a token dev / builder, no explicit role). Offer a concrete service tied to a real gap and the skill that closes it. If nothing fits, set opportunity COLD.';

    const userPrompt = `POST:
Handle: @${post.handle || 'unknown'}
Post type: ${detected.mode === 'hiring' ? 'HIRING POST' : 'OUTREACH (token dev / builder)'}
Roles named in post: ${detected.roles.length ? detected.roles.join(', ') : '(none explicitly named)'}
Pay mentioned: ${detected.comp || 'not stated'}
DM status: ${dmOpen ? 'OPEN (DM allowed)' : 'LOCKED (must reply publicly)'}
Hashtags: ${(Array.isArray(post.hashtags) ? post.hashtags : []).join(', ') || 'none'}
Post text: "${postText}"

JOBBER SKILLS (use ONLY these — pick the best fit for the role; never claim a skill not listed):
${skills.length ? skills.map(s => `- ${s}`).join('\n') : '- (none set — write a still post-specific pitch and keep claims modest)'}

${launchContext}

TASK: ${taskLine}

Output STRICT JSON in this exact shape (no other keys, no comments, no fences):
{
  "opportunity": "HOT" | "WARM" | "COLD",
  "opportunityReason": "one short sentence — name the role + the matched skill, or why it's a poor fit",
  "gaps": ["the specific role need or gap this pitch addresses"],
  "dmPitch": "<= 80 words, human voice, references the role/post detail AND the matched skill, ends with a low-friction ask",
  "replyPitch": "<= 40 words, public hook + value + soft CTA"
}

Scoring:
- HOT: a named role clearly matches a skill the jobber has (stronger if pay is stated).
- WARM: relevant post but the match is partial, or the role/rating is unclear.
- COLD: no listed skill fits the role, or the post is low-signal / risky.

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
      const skill = skills[0] || null;
      const role = detected.roles[0] || null;
      let opp, dmPitch, replyPitch, fbGaps;
      if (detected.mode === 'hiring' && role) {
        // Hiring post — apply for the role, don't invent dev gaps.
        opp = skill ? 'WARM' : 'COLD';
        fbGaps = [`${role} role`];
        dmPitch = skill
          ? `saw you're hiring a ${role} — that's my lane. ${skill} is what I do${detected.comp ? `, and the ${detected.comp} range works for me` : ''}. happy to share a couple things I've done that fit. open to a quick chat?`
          : `saw the ${role} role. I think I can help — set your skills in the app and I'll tailor the pitch. dms?`;
        replyPitch = `interested in the ${role} role${skill ? ` — ${skill} is my lane` : ''}, can show relevant work. dms open?`;
      } else {
        // Outreach — service angle.
        const rating = (dev && dev.score && dev.score.rating) || 'Unknown';
        opp = rating === 'Risky' ? 'COLD' : 'WARM';
        const gap = gaps[0] || 'community + content';
        fbGaps = gaps;
        dmPitch = `saw your post. I can help with ${skill || 'community + content'} — looks like ${gap.toLowerCase()} is worth tightening. want me to run through how I'd approach it?`;
        replyPitch = `I can help tighten ${gap.toLowerCase()}.${skill ? ` ${skill} is my lane.` : ''} dms?`;
      }
      parsed = {
        opportunity: opp,
        opportunityReason: 'Fallback — AI offline. Manual review recommended.',
        gaps: fbGaps,
        dmPitch,
        replyPitch,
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

    // Per-tier daily chat allowance (replaces the old monthly credits system).
    // Counted per UTC day in notification_prefs.aiUsage; null limit = unlimited
    // (whale tier). Admins bypass entirely.
    if (mode === 'degen' && !isAdmin(user)) {
      const tier = String(user.subscriptionTier || 'free').toLowerCase();
      const limit = AI_DAILY_LIMITS[tier] !== undefined ? AI_DAILY_LIMITS[tier] : AI_DAILY_LIMITS.free;
      if (limit != null) {
        const today = new Date().toISOString().slice(0, 10);
        const prefs = user.notificationPrefs || {};
        const aiUsage = prefs.aiUsage && typeof prefs.aiUsage === 'object'
          ? { date: String(prefs.aiUsage.date || ''), count: Number(prefs.aiUsage.count || 0) }
          : { date: today, count: 0 };

        if (aiUsage.date !== today) {
          aiUsage.date = today;
          aiUsage.count = 0;
        }

        if (aiUsage.count >= limit) {
          return res.status(429).json({
            error: 'daily_limit_exceeded',
            message: tier === 'free'
              ? `You've used your ${limit} free AI chats for today. Upgrade for more daily chats.`
              : `You've used your ${limit} daily AI chats on the ${tier} plan. Upgrade for more.`,
            limit,
            used: aiUsage.count,
            tier,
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
      // Real OHLCV candles for the chart-reading protocol — fetched in parallel
      // with the lore pull below (no data dependency). Fail-soft null → the
      // prompt block says "unavailable" and the AI must not invent chart reads.
      const ohlcvPromise = fetchOhlcvCandles(enriched.pairAddress).catch(() => null);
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
      enriched.ohlcvRaw = await ohlcvPromise;
      const annotated = annotateToken(enriched);
      const { summary, reasoning } = await generateAiSummary(
        [annotated],
        `Deep analysis of ${annotated.name} (${annotated.symbol}) — CA: ${caMatch.address}`
      );
      try { logCall(annotated, summary); } catch (err) { console.warn('logCall failed:', err && err.message); }
      // Structured TL;DR (verdict/score/entry/target/invalidation MC) parsed by
      // the same parseTldr the premium TG channel is graded with — so UI surfaces
      // (token modal) render exact numbers without re-parsing text client-side.
      // Fresh Track-B calls often give a conditional entry and omit target/
      // invalidation. Reuse logCall's fallbacks off the observable market cap so
      // the modal shows real numbers instead of dashes:
      //   entry → current MC (fdv) when the AI didn't state one
      //   target → 2x the entry (the floor multiple the prompt's Target uses)
      //   invalidation → -50% of entry (matches the default SL structure)
      const tldr = parseTldr(summary);
      const nowMc = Number(annotated.fdv) > 0 ? Math.round(Number(annotated.fdv)) : null;
      if (tldr.entryMc == null && nowMc) tldr.entryMc = nowMc;
      if (tldr.entryMc != null) {
        if (tldr.targetMc == null) tldr.targetMc = Math.round(tldr.entryMc * 2);
        if (tldr.invalidationMc == null) tldr.invalidationMc = Math.round(tldr.entryMc * 0.5);
        tldr.derived = true;   // flag so the UI can mark these as estimated
      }
      return res.json({
        ok: true,
        source: 'dexscreener',
        isSpecificToken: true,
        summary,
        reasoning,
        tokens: [annotated],
        tldr,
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

// ── Auth ─────────────────────────────────────────────────────────────────────

const SESSION_OPTS = process.env.NODE_ENV === 'production'
  ? 'HttpOnly; SameSite=None; Secure; Max-Age=604800; Path=/'
  : 'HttpOnly; SameSite=Lax; Max-Age=604800; Path=/';

// ── Subscription / Credits constants ────────────────────────────────────────

const ADMIN_EMAILS = new Set(['oxzenon001@gmail.com', 'babalolaifeoluwa2009@gmail.com']);
function isAdmin(user) {
  return !!user && ADMIN_EMAILS.has(String(user.email || '').toLowerCase());
}

const TIER_ALLOWANCE      = { free: 3,  starter: 50,  pro: 100, alpha: 150, whale: 150 };
const TIER_MAX_STACK      = { free: 6,  starter: 100, pro: 200, alpha: 400, whale: 400 };

// Daily floating-AI chat allowance per subscription tier — this is the live
// gate on /api/ai (degen mode). The monthly-credits system above is retired;
// these caps replaced it. null = unlimited (whale). Admins bypass the gate.
const AI_DAILY_LIMITS     = { free: 10, starter: 20, pro: 30, alpha: 50, whale: null };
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
  // stored is null/empty for accounts created via Google sign-in (no password
  // was ever set) and could be malformed for legacy rows. Return false instead
  // of letting `.split`/`timingSafeEqual` throw — a bad/absent password is an
  // auth failure (401), not a server error (500).
  if (!stored || typeof stored !== 'string' || stored.indexOf(':') === -1) return false;
  const [salt, hash] = stored.split(':');
  if (!salt || !hash) return false;
  const attempt = crypto.scryptSync(pw, salt, 64).toString('hex');
  const attemptBuf = Buffer.from(attempt, 'hex');
  const hashBuf = Buffer.from(hash, 'hex');
  // timingSafeEqual throws on length mismatch — guard it explicitly.
  if (attemptBuf.length !== hashBuf.length) return false;
  return crypto.timingSafeEqual(attemptBuf, hashBuf);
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

// Resolve a session token to a user. Returns null for "no such session" and
// THROWS for "couldn't reach the database" — callers must keep those apart. If a
// connection blip returned null here, every authed request during that blip
// would look like a signed-out user and bounce them to the landing page.
async function getSessionUser(token) {
  if (!token) return null;
  try {
    const { rows } = await pool.query(`${USER_SELECT} WHERE u.session_token = $1`, [token]);
    return rows.length ? dbRowToUser(rows[0]) : null;
  } catch (err) {
    console.error('getSessionUser error:', err.code || '', err.message);
    if (pool.isConnectionError && pool.isConnectionError(err)) throw err;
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
    // 503, not 401: the session may well be valid — we just couldn't check it.
    // A 401 here would make the dashboard log the user out on a transient blip.
    return res.status(503).json({ error: 'auth_unavailable' });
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
    // Same reasoning as /signin: distinguish a transient connection drop from a
    // genuine failure so the user is told to retry rather than that it broke.
    console.error('[signup] error:', err.code || '', err.message);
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
    // Account exists but was created via Google (no password set) — point the
    // user at the right flow instead of a confusing "incorrect password".
    if (rows.length > 0 && !rows[0].password_hash)
      return res.status(401).json({ message: 'This account uses Google sign-in. Please continue with Google.' });
    if (rows.length === 0 || !verifyPassword(password, rows[0].password_hash))
      return res.status(401).json({ message: 'Incorrect email or password.' });

    const sessionToken = crypto.randomBytes(32).toString('hex');
    await pool.query('UPDATE users SET session_token = $1 WHERE id = $2', [sessionToken, rows[0].id]);
    res.setHeader('Set-Cookie', `session=${sessionToken}; ${SESSION_OPTS}`);
    res.json({ message: 'Signed in! Redirecting…', redirect: '/dashboard' });
  } catch (err) {
    // err.code matters here: a dropped pooled connection (ECONNRESET / 57P01)
    // is a transient infra failure, NOT bad credentials, and db.js already
    // retried once. Logging the code is what identified this in production —
    // "[signin] error: read ECONNRESET" on correct credentials.
    console.error('[signin] error:', err.code || '', err.message);
    res.status(503).json({ message: 'Sign-in is temporarily unavailable — please try again in a moment.' });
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
    // 503 and NO `authenticated` field — the dashboard's gate treats a missing
    // `authenticated: true` as signed-out and redirects. Saying `false` on a
    // connection blip would kick a legitimately signed-in user to the landing
    // page; an unknown answer must not be read as a definite "no".
    console.warn('[verify] session lookup unavailable:', err.code || '', err.message);
    res.status(503).json({ error: 'auth_unavailable' });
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
    console.error('[reset] error:', err.code || '', err.message);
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
  // Whale removed from sale (3-tier ladder: starter/pro/alpha). Existing whale
  // accounts keep their tier — this endpoint only gates NEW upgrade requests.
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
// Secret-gated: no credentials here, but the host plus per-table row counts
// (user_wallets, positions, withdrawals) tell an attacker how much money this
// instance is custodying. That's reconnaissance, not a public health check.
app.get('/api/debug/db', requireInternalSecret, async (req, res) => {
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
    const tables = ['users', 'subscriptions', 'credits', 'credit_txns',
                    'user_wallets', 'bot_settings', 'positions', 'withdrawals'];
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
  out.schemaReady = callsDbReady;   // true once ensureCallsSchema() has created all tables
  out.ok = true;
  res.json(out);
});

// ── Beta link: attach a Telegram chat id to an AlphaDegen account ────────────
// Manual beta step (per build plan): links a user so the auto-trade DM bot
// recognizes them. Creates the encrypted custodial wallet via the real
// generateUserWallet() path (so the keypair is AES-encrypted with
// WALLET_ENCRYPTION_KEY) and upserts a bot_settings row carrying the chat id.
// Internal-secret-gated — NEVER expose without INTERNAL_INGEST_SECRET set.
// Body: { email?: string, userId?: number, chatId: string }. Defaults stay
// SAFE: auto_trade_enabled=false, paper_mode=true (user opts in via /resume,
// /paper off). Idempotent: re-linking updates the chat id, keeps the wallet.
app.post('/api/debug/link-tg', requireInternalSecret, async (req, res) => {
  try {
    if (!callsDbReady) return res.status(503).json({ error: 'db_not_ready' });
    if (!process.env.WALLET_ENCRYPTION_KEY) {
      return res.status(400).json({ error: 'WALLET_ENCRYPTION_KEY not set — cannot create an encrypted wallet' });
    }
    const { email, userId: bodyUserId, chatId } = req.body || {};
    if (!chatId || !String(chatId).trim()) return res.status(400).json({ error: 'chatId required' });
    // A Telegram chat id is a bare number (positive for a private DM). Reject
    // anything else — this guards against a stray command like "/start" landing
    // in the field and silently breaking the lookup.
    const chatIdStr = String(chatId).trim();
    if (!/^-?\d+$/.test(chatIdStr)) {
      return res.status(400).json({ error: `chatId must be numeric, got "${chatIdStr}"` });
    }

    // Resolve the AlphaDegen user id from email or an explicit id.
    let userId = Number(bodyUserId) || null;
    if (!userId && email) {
      const { rows } = await pool.query('SELECT id FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1', [String(email).trim()]);
      if (!rows.length) return res.status(404).json({ error: 'no user with that email' });
      userId = rows[0].id;
    }
    if (!userId) return res.status(400).json({ error: 'provide email or userId' });

    // 1) Custodial wallet via the real (encrypting) code path.
    const wallet = await generateUserWallet(userId);

    // 2) Upsert bot_settings with the chat id. Row defaults are safe (auto-trade
    //    off, paper on) — this only links; it never arms live trading.
    await pool.query(
      `INSERT INTO bot_settings (user_id, telegram_chat_id)
         VALUES ($1, $2)
       ON CONFLICT (user_id)
         DO UPDATE SET telegram_chat_id = EXCLUDED.telegram_chat_id, updated_at = NOW()`,
      [userId, chatIdStr]
    );

    res.json({
      ok: true,
      userId,
      chatId: chatIdStr,
      walletPublicKey: wallet.publicKey,   // deposit address — safe to return (public key only)
      walletCreated: wallet.created,
      note: 'Linked. DM the bot /wallet to confirm. auto_trade stays OFF and paper mode ON until you opt in.',
    });
  } catch (err) {
    console.warn('[link-tg] failed:', err && err.message);
    res.status(500).json({ error: err && err.message });
  }
});


// Tells us at a glance whether upstream APIs (Groq/Apify/Telegram/GMGN) will
// actually function on the deployed instance. Secret-gated: it returns no key
// VALUES, but "which of these 40 secrets are configured" is a capability map —
// it tells an attacker exactly which integrations are live and worth probing.
app.get('/api/debug/env', requireInternalSecret, (req, res) => {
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
// Secret-gated: it makes real outbound calls on demand, so an open version is a
// free way to burn this instance's upstream rate limits.
app.get('/api/debug/upstream', requireInternalSecret, async (req, res) => {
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

  return {
    weekKey, text: blocks.join('\n\n'), total, winners: winners.length, hitRate, grade,
    // Extra fields for the recap flex card (renderWeeklyCard).
    best: { symbol: best.symbol, mult: Math.round(best.peakMult * 10) / 10 },
    losses: others.filter(c => c.outcome === 'LOSS').length,
    weekLabel: `Week of ${fmtDayUTC(start)} – ${fmtDayUTC(end - 1)}, ${year}`,
  };
}

async function sendWeeklyPrivateReport(weekKey) {
  const channelId = process.env.TELEGRAM_PRIVATE_CHANNEL_ID;
  if (!channelId) { console.warn('[weekly] no TELEGRAM_PRIVATE_CHANNEL_ID — cannot send'); return false; }
  const report = buildWeeklyPrivateReport(weekKey);
  if (!report) { console.log(`[weekly] no private calls for week ${weekKey} — nothing to send`); return false; }
  // Recap flex card first (fail-soft — the text report below is the record and
  // must go out regardless). Full text can exceed Telegram's 1024-char caption
  // limit, so the card goes photo-only and the report follows as its own message.
  try {
    const { renderWeeklyCard } = require('./pnl-card');
    const photo = await renderWeeklyCard({
      winRatePct: report.hitRate * 100,
      wins: report.winners,
      losses: report.losses,
      bestSymbol: report.best && report.best.symbol,
      bestMultiple: report.best && report.best.mult,
      weekLabel: report.weekLabel,
    });
    await tgSendPhoto({ channelId, photo });
  } catch (err) {
    console.warn('[weekly] recap card failed (text still goes out):', err && err.message);
  }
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
// Secret-gated: this is the PREMIUM stream's track record, which the product
// deliberately keeps private (the public board reads tg-public — see
// LEADERBOARD_SOURCE). Leaving it open published the paid product's numbers.
app.get('/api/debug/win-rate', requireInternalSecret, (req, res) => {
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
// Secret-gated: it runs the full pipeline (external calls + AI) on demand, so an
// open version lets anyone burn the Groq TPM budget the whole product shares.
app.get('/api/debug/tg-scan', requireInternalSecret, async (req, res) => {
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
      // Public feed now comes from GMGN trending, not this scanner.
      publicSource: 'gmgn-trending',
      gmgnTrendingInterval: TG_GMGN_TRENDING_INTERVAL,
      gmgnMcapFloorUsd: TG_GMGN_MCAP_FLOOR_USD,
      gmgnMcapCeilingUsd: TG_GMGN_MCAP_CEILING_USD,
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
// Secret-gated, and this one was the worst of the bunch while it was open: it
// WRITES to a real channel, and ?channel=private targets the paid premium feed.
// Anyone with the URL could spam subscribers. Never un-gate a route that posts.
app.get('/api/debug/tg-post', requireInternalSecret, async (req, res) => {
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
// the leaderboard survived. Secret-gated with the rest of /api/debug/*: the
// public, intentionally-published view of this data is /api/leaderboard.
app.get('/api/debug/calls', requireInternalSecret, async (req, res) => {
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

// ── Admin dashboard stats ───────────────────────────────────────────────────
// Admin-only overview: total users, active paid subscribers, and estimated
// revenue. Gated by requireAuth + isAdmin (the same email-allowlist used
// everywhere else — there is no is_admin DB column).
//
// Revenue is an ESTIMATE, not a real ledger: there is no payment system yet
// (POST /api/subscription/upgrade is a "Payment coming soon" stub that doesn't
// even persist the tier). Prices below mirror the founder pricing in
// app/settings.js. MRR = sum over active paid subs of the tier's monthly price
// (annual accounts pay 50% off the monthly total, so monthly-equivalent =
// annualPrice/12). This reads ~$0 until real upgrades land, which is honest.
const TIER_PRICES = { starter: 5,  pro: 15, alpha: 20 };  // $/month
const TIER_ANNUAL = { starter: 30, pro: 90, alpha: 120 }; // $/year (50% off)

app.get('/api/admin/stats', requireAuth, async (req, res) => {
  if (!isAdmin(req.user)) return res.status(403).json({ error: 'forbidden' });
  try {
    const totalUsers = (await pool.query('SELECT COUNT(*)::int AS n FROM users')).rows[0].n;
    const newUsersThisWeek = (await pool.query(
      "SELECT COUNT(*)::int AS n FROM users WHERE created_at > NOW() - INTERVAL '7 days'"
    )).rows[0].n;

    // Daily new-signup counts for the last 30 days, gap-filled via
    // generate_series so every day has a row (even zero-signup days). The
    // client turns this into a cumulative growth line.
    const { rows: growthRows } = await pool.query(`
      SELECT d::date AS day, COALESCE(c.n, 0)::int AS n
      FROM generate_series(CURRENT_DATE - INTERVAL '29 days', CURRENT_DATE, INTERVAL '1 day') d
      LEFT JOIN (
        SELECT date_trunc('day', created_at)::date AS day, COUNT(*) AS n
        FROM users GROUP BY 1
      ) c ON c.day = d::date
      ORDER BY day`);
    // Cumulative total at each day: seed with the user count that predates the
    // window, then accumulate daily signups forward.
    const windowSum = growthRows.reduce((s, r) => s + r.n, 0);
    let running = totalUsers - windowSum;
    const userGrowth = growthRows.map((r) => {
      running += r.n;
      return { day: r.day.toISOString().slice(0, 10), newUsers: r.n, total: running };
    });

    // Breakdown by plan + status + billing cadence. NOTE: the ADMIN_EMAILS
    // accounts are force-reported as alpha/active at the API layer but remain
    // free/trial in the DB — these counts come straight from the DB (raw
    // truth), so admins do NOT inflate the paid/revenue numbers. Don't "fix"
    // this to use the API-layer tier; the DB is the intended source here.
    const { rows: breakdown } = await pool.query(`
      SELECT s.plan, s.status, u.annual_plan, COUNT(*)::int AS n
      FROM subscriptions s
      JOIN users u ON u.id = s.user_id
      GROUP BY s.plan, s.status, u.annual_plan`);

    let subscribedUsers = 0, trialingUsers = 0, freeUsers = 0, mrr = 0;
    const byTierMap = {}; // plan -> active paid subscriber count

    for (const row of breakdown) {
      const plan = String(row.plan || 'free');
      const status = String(row.status || 'trial');
      const isPaidTier = plan !== 'free' && (plan in TIER_PRICES);

      if (status === 'trial') trialingUsers += row.n;
      if (plan === 'free') freeUsers += row.n;

      if (isPaidTier && status === 'active') {
        subscribedUsers += row.n;
        byTierMap[plan] = (byTierMap[plan] || 0) + row.n;
        const monthly = row.annual_plan ? TIER_ANNUAL[plan] / 12 : TIER_PRICES[plan];
        mrr += monthly * row.n;
      }
    }

    mrr = Math.round(mrr * 100) / 100;
    const byTier = Object.keys(TIER_PRICES).map(plan => ({
      plan,
      subscribers: byTierMap[plan] || 0,
      monthlyPrice: TIER_PRICES[plan],
    }));

    res.json({
      ok: true,
      totalUsers, newUsersThisWeek,
      subscribedUsers, trialingUsers, freeUsers,
      mrr, arr: Math.round(mrr * 12 * 100) / 100,
      revenueIsEstimate: true,
      byTier, userGrowth,
      generatedAt: new Date().toISOString(),
    });
  } catch (err) {
    console.error('[api/admin/stats] error:', err.message);
    res.status(500).json({ error: 'admin_stats_failed' });
  }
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

// Per-user daily + weekly trade reports, DM'd and pinned. Checked hourly and
// idempotent via a durable per-user period marker, so it fires once per UTC
// midnight regardless of restarts — no cron, same shape as the weekly report
// above. Needs only the bot token (these are DMs, not channel posts).
// TG_REPORTS_ENABLED=false turns it off without unsetting the token.
if (process.env.TELEGRAM_BOT_TOKEN
    && String(process.env.TG_REPORTS_ENABLED || 'true').toLowerCase() !== 'false') {
  console.log('[report] daily + weekly trade reports started (hourly boundary check)');
  // 45s warm-up: after ensureCallsSchema so app_state exists, and deliberately
  // offset from the weekly report's 30s so two Telegram bursts don't collide.
  setTimeout(() => {
    maybeSendTradeReports().catch(err => console.warn('[report] init error:', err && err.message));
  }, 45000).unref();
  setInterval(() => {
    maybeSendTradeReports().catch(err => console.warn('[report] check error:', err && err.message));
  }, 60 * 60 * 1000).unref();
} else {
  console.log('[report] daily/weekly trade reports disabled (need TELEGRAM_BOT_TOKEN, TG_REPORTS_ENABLED!=false)');
}

// Phase 2: whale-match poller. Disabled gracefully if no API key is configured.
try { loadWhaleMatchesFromDisk(); } catch (err) { console.warn('loadWhaleMatchesFromDisk failed:', err && err.message); }
if (process.env.GMGN_API_KEY) {
  console.log(`[gmgn] poller started, interval ${GMGN_POLL_MS / 1000}s`);
  if (TG_SMART_MONEY_ENABLED) {
    if (process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_PRIVATE_CHANNEL_ID) {
      console.log(`[tg-smart] smart-money → private alerts ARMED (≥${TG_SMART_MIN_WALLETS} wallets, cap ${TG_SMART_DAILY_CAP}/day)`);
    } else {
      console.log('[tg-smart] TG_SMART_MONEY_ENABLED set but missing TELEGRAM_BOT_TOKEN/TELEGRAM_PRIVATE_CHANNEL_ID — alerts will not post');
    }
  } else {
    console.log('[tg-smart] smart-money → private alerts DISABLED (set TG_SMART_MONEY_ENABLED=true to arm)');
  }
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

// ══════════════════════════════════════════════════════════════════════════
// Phase 4: GMGN Smart-Money Auto-Trade Bot — execution engine
//
// Third surface, separate from the public/premium Telegram channels. Opt-in
// automated copy-trading off the SAME GMGN smart-money signal the whale poller
// already produces. Runs the full pipeline (signal → evaluate → buy → monitor →
// sell) on REAL data, but in paper_mode signs NO transaction — fills and exits
// are simulated against live Jupiter/DexScreener prices. Devnet is deliberately
// NOT used (no real memecoin liquidity there). See CLAUDE.md "Feature in progress".
//
// GATING: nothing here does anything unless AUTO_TRADE_ENABLED === 'true' (global
// kill switch) AND a user has bot_settings.auto_trade_enabled = true (per-user
// gate). REAL-MONEY buys additionally require that user to be live-authorized —
// see liveTradingAuthorized() below: normally that comes from redeeming an invite
// code, with AUTO_TRADE_LIVE_ENABLED kept as a global override that authorizes
// everyone at once. Two keys still: authorization AND the user's own /paper off.
//
// Live EXITS are fully implemented (executeLiveSell + reconcilePendingBuys) and
// are deliberately NOT gated on live authorization — see the comment in
// monitorPositions(): a flag that stops new risk must never strand money that is
// already in a position.
// ══════════════════════════════════════════════════════════════════════════
const WSOL_MINT = 'So11111111111111111111111111111111111111112';
const AUTO_TRADE_MONITOR_INTERVAL_MS = 30 * 1000;   // TP/SL poll cadence
const SOL_PRICE_TTL_MS = 60 * 1000;
// Swap headroom is BIGGER than /withdraw's FEE_HEADROOM_SOL: a swap pays
// priority fees + temporary wSOL account rent (~0.002), not just the
// 5k-lamport transfer fee. Required on-chain margin above buy_amount_sol.
const SWAP_FEE_HEADROOM_SOL = 0.01;
const warnedMaxBuy = new Set();   // user ids DM'd about an over-cap buy size (once per boot)
let _solPriceCache = { usd: null, at: 0 };

function autoTradeGloballyOn() {
  return process.env.AUTO_TRADE_ENABLED === 'true';
}

// May this user's REAL SOL be spent? Two independent sources of authorization:
//
//   1. bot_settings.live_authorized_at — stamped when they redeemed an invite
//      code. This is the normal path, and the reason onboarding a tester no
//      longer means editing env vars or curling /api/debug/link-tg by hand.
//   2. AUTO_TRADE_LIVE_ENABLED === 'true' — global override that authorizes
//      EVERY linked user at once. Kept for the founder's own pre-code account
//      and for the existing harnesses, which seed bot_settings rows directly.
//
// Authorization is NOT arming. paper_mode must also be false, which only
// "/paper off confirm" can do, so redeeming a code can never spend SOL by
// itself. AUTO_TRADE_ENABLED remains the master kill switch above both.
//
// Callers pass a row from getAutoTradeUsers() or tgCmdUserFor() — both select
// live_authorized_at. Pass a row missing that column and this fails CLOSED.
function liveTradingAuthorized(user) {
  if (process.env.AUTO_TRADE_LIVE_ENABLED === 'true') return true;
  return !!(user && user.live_authorized_at);
}

// Fetch a single token's live price + MC by mint via DexScreener (highest-liq
// pair), normalized into the shape enrichToken/annotateToken expect. Shares
// dexPairsForMint's cache with fetchTradingQuote — scoring a token calls both,
// and they hit the identical URL, so without the shared cache every signal paid
// two full handshakes (the fetch wrapper runs with no keep-alive by design).
// Returns null on any failure so callers can skip a tick rather than crash.
async function fetchTokenLive(mint) {
  try {
    const pairs = await dexPairsForMint(mint);
    if (!pairs.length) return null;
    const sorted = pairs.slice().sort((a, b) => Number(b.liquidity?.usd || 0) - Number(a.liquidity?.usd || 0));
    return normalizeDexPair(sorted[0]);   // { priceUsd, marketCap, symbol, ... }
  } catch (err) {
    console.warn(`[auto-trade] fetchTokenLive(${mint.slice(0, 6)}…) failed:`, err && err.message);
    return null;
  }
}

// SOL/USD spot, 60s-cached. Used to convert buy_amount_sol → token qty on entry
// and USD P&L → SOL on exit. Sourced from the WSOL DexScreener price (same data
// plane as everything else here) rather than a new API dependency.
async function getSolPrice() {
  const now = Date.now();
  if (_solPriceCache.usd != null && (now - _solPriceCache.at) < SOL_PRICE_TTL_MS) {
    return _solPriceCache.usd;
  }
  // Was fetchTokenLive, which can fall back to the SOL-denominated priceNative
  // when a pair has no priceUsd. Reading that as USD understates SOL by roughly
  // seven orders of magnitude, and this one number scales every token quantity
  // and every P&L in the system.
  const live = await fetchTradingQuote(WSOL_MINT);
  const usd = live && Number(live.priceUsd) > 0 ? Number(live.priceUsd) : null;
  if (usd != null) _solPriceCache = { usd, at: now };
  // On a fetch miss, fall back to the last cached value (even if stale) rather
  // than returning null and forcing every caller to handle it.
  return usd != null ? usd : _solPriceCache.usd;
}

// ── Trading quote (auto-trade ONLY) ──────────────────────────────────────────
// Deliberately SEPARATE from fetchTokenLive, which re-sorts every pair by
// liquidity and returns the richest pool as "the" price. For a dashboard lookup
// that is the right instinct; for a P&L calculation it is a bug, because a mint
// trades in many pools at genuinely different prices (measured: 101x apart on a
// single real token). Buying at one pool's price and grading against another's
// is not a gain, it is two different instruments — and the gap was being
// credited to the paper bankroll. So this resolver:
//
//   1. Never falls back to priceNative. That field is denominated in SOL while
//      priceUsd is denominated in USD — reading one as the other is a ~200x
//      unit error, and it was being written into entry_price_usd.
//   2. Requires the pair's baseToken to BE the mint we asked for, so a symbol
//      collision can't price us off someone else's token.
//   3. Honours a pinned pair when one is given, so an open position is always
//      read from the pool it actually entered.
const DEX_PRICE_TTL_MS = 20000;
const _dexQuoteCache = new Map();   // mint → { at, pairs }
// The scanner scores a steady stream of new mints and each entry holds that
// mint's full pair list, so an unbounded Map would grow for the life of the
// process. Same sweep-on-overflow pattern as rugcheckCacheSet: only entries
// past their TTL are dropped, so a hot mint is never evicted out from under an
// in-flight monitor sweep.
const DEX_QUOTE_CACHE_MAX = 2000;

async function dexPairsForMint(mint) {
  const now = Date.now();
  const hit = _dexQuoteCache.get(mint);
  if (hit && (now - hit.at) < DEX_PRICE_TTL_MS) return hit.pairs;
  const r = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${mint}`, {
    timeout: 15000,
    headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' },
  });
  if (!r.ok) throw new Error(`dexscreener HTTP ${r.status}`);
  const data = await r.json();
  const pairs = Array.isArray(data.pairs) ? data.pairs : [];
  _dexQuoteCache.set(mint, { at: now, pairs });
  if (_dexQuoteCache.size > DEX_QUOTE_CACHE_MAX) {
    for (const [k, v] of _dexQuoteCache) {
      if ((now - v.at) >= DEX_PRICE_TTL_MS) _dexQuoteCache.delete(k);
    }
  }
  return pairs;
}

async function fetchTradingQuote(mint, preferPair = null) {
  let pairs;
  try { pairs = await dexPairsForMint(mint); }
  catch (err) {
    console.warn(`[auto-trade] quote fetch failed for ${String(mint).slice(0, 6)}…:`, err && err.message);
    return null;
  }
  // Only pairs whose baseToken IS this mint, and that actually have liquidity —
  // a $0-liquidity ghost pool cannot be sold into, so its price is not a price.
  const mine = pairs
    .filter(p => p && p.baseToken && String(p.baseToken.address).toLowerCase() === String(mint).toLowerCase())
    .filter(p => Number(p.liquidity && p.liquidity.usd || 0) > 0)
    .filter(p => Number(p.priceUsd) > 0);

  if (!mine.length) return null;
  let chosen = preferPair
    ? mine.find(p => String(p.pairAddress).toLowerCase() === String(preferPair).toLowerCase())
    : null;
  // Pinned pool vanished (delisted / drained) — fall back to the deepest pool,
  // which is also what a real trader would route through.
  const pinned = !!chosen;
  if (!chosen) chosen = mine.slice().sort((a, b) =>
    Number(b.liquidity && b.liquidity.usd || 0) - Number(a.liquidity && a.liquidity.usd || 0))[0];

  return {
    pairAddress: chosen.pairAddress || null,
    priceUsd: Number(chosen.priceUsd),
    priceNative: Number(chosen.priceNative) || null,
    liquidityUsd: Number(chosen.liquidity && chosen.liquidity.usd || 0),
    marketCap: Number(chosen.fdv || chosen.marketCap || 0) || 0,
    symbol: (chosen.baseToken && chosen.baseToken.symbol) || '',
    pinned,
  };
}

// A price that moved more than this between two 60s ticks is not a price move,
// it is a bad read (wrong pool, wrong token, wrong unit). Legit memecoins do
// pump hard, but 100x in a minute means the quote is not describing the thing
// we hold — so skip the tick rather than book fiction into the bankroll.
const MAX_TICK_GAIN_X = 100;

// Score a token for auto-trade eligibility. Reuses the SAME conviction + rug-risk
// engines the website/premium channel use (annotateToken) — no second scoring
// system. Thresholds are per-user (bot_settings.min_conviction / max_rug_risk).
// Returns the annotated token + computed scores so the caller can reuse them.
async function scoreTokenForAutoTrade(mint) {
  // The pinned/validated trading quote, not fetchTokenLive — this price is about
  // to become an entry basis that every later exit is measured against.
  const quote = await fetchTradingQuote(mint);
  if (!quote || !quote.priceUsd) return null;
  const live = await fetchTokenLive(mint);
  if (!live) return null;
  const enriched = await enrichToken(live);
  const annotated = annotateToken(enriched);
  return {
    priceUsd: Number(quote.priceUsd),
    // Carried through to the position row so the exit reads the SAME pool.
    pairAddress: quote.pairAddress,
    priceNative: quote.priceNative,
    marketCap: Number(live.marketCap) || 0,
    symbol: quote.symbol || live.symbol || '',
    conviction: Number(annotated.score) || 0,
    rugRiskScore: Number(annotated.rugRiskScore) || 0,
  };
}

function passesUserGate(scored, settings) {
  return scored.conviction >= Number(settings.min_conviction)
      && scored.rugRiskScore <= Number(settings.max_rug_risk);
}

// ── Paper bankroll ────────────────────────────────────────────────────────────
// Simulated SOL balance for paper mode, held on bot_settings.paper_balance_sol.
// It mirrors a real wallet: buys debit, exits credit proceeds back. All writes
// are atomic single-statement UPDATEs so concurrent paper fills can't race.
const PAPER_STARTING_SOL = 100;

async function getPaperBalance(userId) {
  const { rows } = await pool.query(
    `SELECT paper_balance_sol FROM bot_settings WHERE user_id = $1`, [userId]);
  return rows.length ? Number(rows[0].paper_balance_sol) : 0;
}

// Debit `amountSol` only if the balance covers it. Returns the new balance, or
// null when funds are insufficient (the guarded WHERE returns no row) — the
// caller must treat null as "declined" and not open a position.
async function paperDebit(userId, amountSol) {
  const { rows } = await pool.query(
    `UPDATE bot_settings SET paper_balance_sol = paper_balance_sol - $1, updated_at = NOW()
       WHERE user_id = $2 AND paper_balance_sol >= $1
       RETURNING paper_balance_sol`,
    [amountSol, userId]
  );
  return rows.length ? Number(rows[0].paper_balance_sol) : null;
}

// Credit proceeds back (entry basis + realized PnL) on a paper exit. Unguarded —
// crediting can never fail on balance. Returns the new balance.
async function paperCredit(userId, amountSol) {
  const { rows } = await pool.query(
    `UPDATE bot_settings SET paper_balance_sol = paper_balance_sol + $1, updated_at = NOW()
       WHERE user_id = $2
       RETURNING paper_balance_sol`,
    [amountSol, userId]
  );
  return rows.length ? Number(rows[0].paper_balance_sol) : 0;
}

async function paperReset(userId) {
  await pool.query(
    `UPDATE bot_settings SET paper_balance_sol = $1, updated_at = NOW() WHERE user_id = $2`,
    [PAPER_STARTING_SOL, userId]
  );
  return PAPER_STARTING_SOL;
}

// ── DB helpers ──────────────────────────────────────────────────────────────
async function getAutoTradeUsers() {
  if (!callsDbReady) return [];
  const { rows } = await pool.query(
    `SELECT bs.user_id, bs.buy_amount_sol, bs.tp_levels, bs.sl_percent,
            bs.paper_mode, bs.min_conviction, bs.max_rug_risk, bs.telegram_chat_id,
            bs.paper_balance_sol, bs.live_authorized_at,
            uw.public_key, uw.sol_balance_cached
       FROM bot_settings bs
       JOIN user_wallets uw ON uw.user_id = bs.user_id
      WHERE bs.auto_trade_enabled = TRUE`
  );
  return rows;
}

// Once-per-token entry guard. A single position (open, pending, OR already
// closed) means this user has ALREADY traded this token — never buy it again,
// even when a fresh whale buy fires a new signal. This is what stops the
// spam loop of buy → TP/SL exit → whale re-buys → re-enter → repeat.
// 'failed' rows are deliberately EXCLUDED: a failed buy never acquired the
// token (expired tx, transient RPC error), so it must not permanently lock
// the user out of a token they never actually held.
async function hasEverBoughtToken(userId, ca) {
  const { rows } = await pool.query(
    `SELECT 1 FROM positions WHERE user_id = $1 AND token_address = $2 AND status IN ('open','pending','closed') LIMIT 1`,
    [userId, ca]
  );
  return rows.length > 0;
}

async function getAllOpenPositions() {
  if (!callsDbReady) return [];
  const { rows } = await pool.query(`SELECT * FROM positions WHERE status = 'open'`);
  return rows;
}

// ── Execution ────────────────────────────────────────────────────────────────
// Router: paper vs live by the user's paper_mode. Non-negotiable safeguards
// live in the two paths: one active position per (user, token) via the partial
// unique index + ON CONFLICT (both paths), and for live buys the hard on-chain
// balance gate immediately before signing plus the AUTO_TRADE_MAX_BUY_SOL cap.
async function executeBuy(user, scored, signal) {
  const buySol = Number(user.buy_amount_sol);
  if (!(buySol > 0)) return;
  if (user.paper_mode) return executePaperBuy(user, scored, signal, buySol);
  return executeLiveBuy(user, scored, signal, buySol);
}

// PAPER buy: simulate a fill at the live price, persist an open position. No tx.
async function executePaperBuy(user, scored, signal, buySol) {
  const solPrice = await getSolPrice();
  if (!solPrice) { console.warn('[auto-trade] no SOL price — skipping buy'); return; }

  const usdIn = buySol * solPrice;
  const amountTokens = usdIn / scored.priceUsd;

  // Debit the simulated bankroll BEFORE opening — a paper trade must respect the
  // paper balance just like a real buy respects the wallet. Insufficient funds
  // declines the buy (auto path stays quiet; manual path surfaces the message).
  const newBal = await paperDebit(user.user_id, buySol);
  if (newBal === null) {
    console.log(`[auto-trade] 📝 PAPER BUY declined (insufficient paper balance) user ${user.user_id}: needs ${buySol} SOL`);
    return { ok: false, reason: 'insufficient_paper_balance', balance: await getPaperBalance(user.user_id) };
  }

  const { rows } = await pool.query(
    `INSERT INTO positions
       (user_id, token_address, token_symbol, entry_price_usd, entry_mc,
        amount_sol, amount_tokens, status, paper, tp_levels_hit, signal_source, signal_data,
        pair_address, entry_price_native)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'open',TRUE,'[]'::jsonb,$8,$9::jsonb,$10,$11)
     ON CONFLICT (user_id, token_address) WHERE status IN ('open','pending') DO NOTHING
     RETURNING id`,
    [user.user_id, signal.ca, scored.symbol, scored.priceUsd, Math.round(scored.marketCap),
     buySol, amountTokens, signal.source || 'gmgn', JSON.stringify(signal),
     scored.pairAddress || null, scored.priceNative || null]
  );
  if (!rows.length) {
    // Lost the one-open-per-token race (concurrent signal) — refund the debit so
    // the balance isn't silently drained by a buy that never opened.
    await paperCredit(user.user_id, buySol);
    return { ok: false, reason: 'already_open' };
  }

  console.log(`[auto-trade] 📝 PAPER BUY user ${user.user_id}: ${buySol} SOL → ${scored.symbol} @ $${scored.priceUsd} (conv ${scored.conviction}, rug ${scored.rugRiskScore}) — paper bal ${newBal.toFixed(4)} SOL`);
  await notifyAutoTrade(user.telegram_chat_id,
    `🟢 <b>Paper buy</b> — ${tgEscapeHtml(scored.symbol)}\n` +
    `Size: ${buySol} SOL  |  Entry: $${scored.priceUsd}\n` +
    `Conviction ${scored.conviction} · Rug ${scored.rugRiskScore}\n` +
    `Signal: ${signal.manual ? 'manual /buy' : `smart-money buy${signal.amountUsd ? ` ($${Math.round(signal.amountUsd).toLocaleString()})` : ''}`}\n` +
    `📝 Paper balance: <b>${newBal.toFixed(4)} SOL</b>`
  );
  return { ok: true, positionId: rows[0].id, balance: newBal };
}

// LIVE buy: reserve → verify → sign → send → confirm → open.
// The pending row IS the one-position-per-token lock: it's inserted before any
// chain interaction, so two concurrent signals can never both sign (the loser's
// INSERT returns nothing and costs nothing). See the Phase 4 plan §4.
async function executeLiveBuy(user, scored, signal, buySol) {
  // Gate 2 of the two-key launch: user's paper_mode=false alone is not enough —
  // they must also be live-authorized (redeemed invite code, or the global
  // AUTO_TRADE_LIVE_ENABLED override). Fails closed.
  if (!liveTradingAuthorized(user)) {
    console.warn(`[auto-trade] user ${user.user_id} is live-mode but not live-authorized — skipping buy (fail-closed)`);
    return;
  }
  if (!user.public_key) return;

  // GLOBAL PER-TRADE CEILING — AUTO_TRADE_MAX_BUY_SOL enforced here, before
  // any reservation or chain call. Skip, don't clamp: silently trading a
  // different size than the user set is worse than not trading.
  const maxBuy = Number(process.env.AUTO_TRADE_MAX_BUY_SOL) || 0.1;
  if (buySol > maxBuy) {
    console.warn(`[auto-trade] user ${user.user_id} buy ${buySol} SOL exceeds AUTO_TRADE_MAX_BUY_SOL=${maxBuy} — skipping`);
    if (!warnedMaxBuy.has(user.user_id)) {
      warnedMaxBuy.add(user.user_id);
      await notifyAutoTrade(user.telegram_chat_id,
        `⚠️ Your buy size (${buySol} SOL) is above the platform cap of ${maxBuy} SOL during beta — ` +
        `no live buys will fire until you lower it: /settings buy ${maxBuy}`);
    }
    return;
  }

  // Cheap advisory pre-filter on the CACHED balance — saves an RPC round-trip
  // per signal for wallets that are obviously broke. The REAL check is the
  // on-chain read below; this one is allowed to be stale.
  if (Number(user.sol_balance_cached) < buySol + SWAP_FEE_HEADROOM_SOL) return;

  // 1. RESERVATION — pending row before anything touches the chain.
  const { rows } = await pool.query(
    `INSERT INTO positions
       (user_id, token_address, token_symbol, entry_price_usd, entry_mc,
        amount_sol, amount_tokens, status, paper, tp_levels_hit, signal_source, signal_data,
        pair_address, entry_price_native)
     VALUES ($1,$2,$3,$4,$5,$6,0,'pending',FALSE,'[]'::jsonb,$7,$8::jsonb,$9,$10)
     ON CONFLICT (user_id, token_address) WHERE status IN ('open','pending') DO NOTHING
     RETURNING id`,
    [user.user_id, signal.ca, scored.symbol, scored.priceUsd, Math.round(scored.marketCap),
     buySol, 'gmgn', JSON.stringify(signal),
     scored.pairAddress || null, scored.priceNative || null]
  );
  if (!rows.length) return;   // already active or lost the race — costs nothing
  const posId = rows[0].id;

  try {
    const jup = getJupiter();
    const { solToLamports, lamportsToSol } = require('./jupiter');
    const buyLamports = solToLamports(buySol);

    // 2. Token decimals + quote + unsigned tx — no funds at risk yet.
    const decimals = await jup.getMintDecimals(signal.ca);
    const quote = await jup.getQuote({
      inputMint: WSOL_MINT, outputMint: signal.ca, amountRaw: buyLamports,
    });
    const { txBase64, lastValidBlockHeight } = await jup.buildSwapTx({
      quoteResponse: quote, userPublicKey: user.public_key,
    });

    // 3. HARD BALANCE GATE — LIVE on-chain read, placed AFTER the quote/tx
    // build so it sits immediately before key decrypt + signing. Never trusts
    // sol_balance_cached. No balance proof → no trade (an RPC failure here
    // throws into the catch and the reservation releases).
    const balanceLamports = await jup.getBalanceLamports(user.public_key);
    if (balanceLamports < buyLamports + solToLamports(SWAP_FEE_HEADROOM_SOL)) {
      await pool.query(
        `UPDATE positions SET status='failed', fail_reason=$1 WHERE id=$2`,
        [`insufficient balance: ${lamportsToSol(balanceLamports).toFixed(4)} SOL on-chain`, posId]);
      return;
    }

    // 4. Sign + send + poll-confirm. Keypair decrypted per-trade, scope-only.
    const keypair = await loadUserKeypair(user.user_id);
    const result = await jup.sendAndConfirm({ txBase64, keypair, lastValidBlockHeight });

    // Persist the signature IMMEDIATELY — before interpreting the outcome —
    // so a crash right here leaves a reconcilable row, not a mystery.
    await pool.query(`UPDATE positions SET tx_hash_buy=$1 WHERE id=$2`, [result.signature, posId]);

    if (result.status === 'confirmed') {
      const rawOut = String(quote.outAmount);              // canonical raw unit
      const uiTokens = Number(rawOut) / Math.pow(10, decimals);
      const solPrice = await getSolPrice();
      // Effective entry: what we actually paid per token (includes price
      // impact), not the pre-trade spot — TP/SL grade against reality.
      const entryPriceUsd = solPrice && uiTokens > 0 ? (buySol * solPrice) / uiTokens : scored.priceUsd;
      await pool.query(
        `UPDATE positions
            SET status='open', amount_tokens=$1, amount_tokens_raw=$2,
                token_decimals=$3, entry_price_usd=$4, opened_at=NOW(),
                pair_address=COALESCE(pair_address, $6), entry_price_native=COALESCE(entry_price_native, $7)
          WHERE id=$5`,
        [uiTokens, rawOut, decimals, entryPriceUsd, posId,
         scored.pairAddress || null, scored.priceNative || null]);

      await refreshWalletBalance(user.user_id);   // keep /wallet honest

      console.log(`[auto-trade] 💸 LIVE BUY user ${user.user_id}: ${buySol} SOL → ${scored.symbol} (${result.signature})`);
      await notifyAutoTrade(user.telegram_chat_id,
        `💸 <b>Live buy</b> — ${tgEscapeHtml(scored.symbol)}\n` +
        `Size: ${buySol} SOL  |  Entry: $${tgCmdFmtUsd(entryPriceUsd)}\n` +
        `Conviction ${scored.conviction} · Rug ${scored.rugRiskScore}\n` +
        `https://solscan.io/tx/${result.signature}`);
    } else if (result.status === 'failed' || result.status === 'expired') {
      await pool.query(
        `UPDATE positions SET status='failed', fail_reason=$1 WHERE id=$2`,
        [result.error || result.status, posId]);
      console.warn(`[auto-trade] live buy failed for user ${user.user_id} (${scored.symbol}): ${result.error || result.status}`);
    } else {
      // 'unknown': tx may still land. The row STAYS pending with tx_hash_buy
      // set — reconciliation (step 5) resolves it. Marking it failed here
      // could strand real purchased tokens untracked.
      console.warn(`[auto-trade] live buy UNCONFIRMED for user ${user.user_id} (${scored.symbol}), tx ${result.signature} — left pending for reconciliation`);
    }
  } catch (err) {
    // err.message only (loadUserKeypair contract). Release the reservation —
    // but ONLY if no tx was broadcast: a row that already has tx_hash_buy
    // must stay pending for reconciliation, not be marked failed blind.
    console.warn(`[auto-trade] live buy error for user ${user.user_id}:`, err && err.message);
    await pool.query(
      `UPDATE positions SET status='failed', fail_reason=$1
        WHERE id=$2 AND status='pending' AND tx_hash_buy IS NULL`,
      [String(err && err.message || 'unknown error').slice(0, 500), posId]).catch(() => {});
  }
}

// PAPER close (full or final). `soldTokens` is the qty exited in THIS action;
// `realizedPnlSol` is cumulative across any earlier partials. Marks the row
// closed with the exit reason and final P&L.
async function closePosition(pos, exitPriceUsd, reason, realizedPnlSol, remainingTokens, tpHit) {
  await pool.query(
    `UPDATE positions
        SET status='closed', amount_tokens=$1, pnl_sol=$2, tp_levels_hit=$3::jsonb,
            exit_reason=$4, exit_price_usd=$5, closed_at=NOW()
      WHERE id=$6`,
    [remainingTokens, realizedPnlSol, JSON.stringify(tpHit), reason, exitPriceUsd, pos.id]
  );
}

async function partialExit(pos, realizedPnlSol, remainingTokens, tpHit) {
  await pool.query(
    `UPDATE positions SET amount_tokens=$1, pnl_sol=$2, tp_levels_hit=$3::jsonb WHERE id=$4`,
    [remainingTokens, realizedPnlSol, JSON.stringify(tpHit), pos.id]
  );
}

// ── Live exits + pending-buy reconciliation ──────────────────────────────────

async function walletPubkeyFor(userId) {
  const { rows } = await pool.query(
    `SELECT public_key FROM user_wallets WHERE user_id = $1`, [userId]);
  return rows.length ? rows[0].public_key : null;
}

// Refresh sol_balance_cached from chain; returns the fresh SOL balance or
// null. Best-effort: a failed RPC read keeps the previous cache (stale beats
// absent) and never throws into a money path. Callers: after every confirmed
// trade/withdrawal, and on-demand from /wallet.
async function refreshWalletBalance(userId) {
  try {
    const wallet = await walletPubkeyFor(userId);
    if (!wallet) return null;
    const jup = getJupiter();
    const { lamportsToSol } = require('./jupiter');
    const sol = lamportsToSol(await jup.getBalanceLamports(wallet));
    await pool.query(`UPDATE user_wallets SET sol_balance_cached=$1 WHERE user_id=$2`, [sol, userId]);
    return sol;
  } catch (err) {
    console.warn(`[auto-trade] balance refresh failed for user ${userId}:`, err && err.message);
    return null;
  }
}

// Cost basis in SOL, tracked by TP level: N levels → N equal tranches of the
// original amount_sol. Same equal-tranche invariant as the token-side math, so
// P&L per tranche is (SOL received) − (this tranche's share of what was paid).
function basisPerLevelSol(pos, tpLevels) {
  return Number(pos.amount_sol) / (tpLevels.length || 1);
}
function remainingBasisSol(pos, tpLevels, hit) {
  return Number(pos.amount_sol) - basisPerLevelSol(pos, tpLevels) * hit.length;
}

// A live buy that ended 'unknown' sits at status='pending' with tx_hash_buy
// set. The blockhash wasn't stored, so "provably expired" is established from
// the WALLET'S ACTUAL TOKEN BALANCE (ground truth — did tokens arrive?) with
// signature status + age as secondary evidence. Runs at the top of every
// monitor tick, before the open-positions early-return, so stuck rows heal
// even when nothing is open. Also covers the crash-between-send-and-persist
// window (row with NO tx hash but tokens present).
const PENDING_RECONCILE_MIN_AGE_MS = 90 * 1000;   // don't race a buy still in its polling window
const PENDING_EXPIRE_MS = 5 * 60 * 1000;          // blockhashes die in ~60-90s; 5 min is provably dead

async function reconcilePendingBuys() {
  // Age filtering happens in JS, not SQL intervals — one code path for prod
  // and the pg-mem harness, and pending live rows are rare (near-always zero).
  const { rows } = await pool.query(
    `SELECT * FROM positions WHERE status = 'pending' AND paper = FALSE`);
  const now = Date.now();
  for (const pos of rows) {
    try {
      const age = now - new Date(pos.opened_at).getTime();
      if (age < PENDING_RECONCILE_MIN_AGE_MS) continue;

      const jup = getJupiter();
      const wallet = await walletPubkeyFor(pos.user_id);
      if (!wallet) continue;

      // GROUND TRUTH: does the wallet actually hold this token?
      const bal = await jup.getTokenBalanceRaw(wallet, pos.token_address);
      if (BigInt(bal.raw) > 0n) {
        // Tokens arrived → the buy landed after our polling window. Promote to
        // open with the REAL on-chain balance (better than the quote estimate —
        // it reflects the actual fill). entry_price_usd stays at the
        // reservation-time spot: the true fill price is unknowable without tx
        // parsing (deliberate prototype approximation).
        const decimals = Number.isInteger(bal.decimals) ? bal.decimals : Number(pos.token_decimals);
        const uiTokens = Number(bal.raw) / Math.pow(10, decimals);
        await pool.query(
          `UPDATE positions
              SET status='open', amount_tokens=$1, amount_tokens_raw=$2,
                  token_decimals=$3, opened_at=NOW()
            WHERE id=$4`,
          [uiTokens, bal.raw, decimals, pos.id]);
        console.log(`[auto-trade] ♻️ reconciled position ${pos.id}: buy landed late, promoted to open (${bal.raw} raw)`);
        await notifyAutoTrade(await chatIdFor(pos.user_id),
          `💸 <b>Live buy confirmed</b> (late) — ${tgEscapeHtml(pos.token_symbol || '')}\n` +
          `The transaction landed after the confirmation window. Position is now tracked.` +
          (pos.tx_hash_buy ? `\nhttps://solscan.io/tx/${pos.tx_hash_buy}` : ''));
        continue;
      }

      // No tokens held. Release the reservation only on proof of failure or
      // once the blockhash is long dead — never inside the ambiguity window.
      const st = pos.tx_hash_buy ? await jup.getSignatureStatusOnce(pos.tx_hash_buy) : 'not_found';
      if (st === 'confirmed') {
        // Anomaly: tx confirmed but the wallet holds nothing (tokens moved
        // outside the bot?). Release with a loud reason — founder attention.
        await pool.query(`UPDATE positions SET status='failed', fail_reason=$1 WHERE id=$2`,
          ['ANOMALY: buy tx confirmed but wallet holds zero tokens (reconciled)', pos.id]);
        console.warn(`[auto-trade] ⚠️ position ${pos.id}: buy tx confirmed but no tokens held — released, investigate`);
      } else if (st === 'failed' || age > PENDING_EXPIRE_MS) {
        await pool.query(`UPDATE positions SET status='failed', fail_reason=$1 WHERE id=$2`,
          [st === 'failed' ? 'tx failed on-chain (reconciled)' : 'expired unlanded (reconciled)', pos.id]);
        console.log(`[auto-trade] ♻️ reconciled position ${pos.id}: released (${st === 'failed' ? 'tx failed' : 'expired'})`);
      }
      // else: still inside the ambiguity window — check again next tick.
    } catch (err) {
      console.warn(`[auto-trade] reconcile position ${pos.id}:`, err && err.message);
    }
  }
}

// Decide a live position's exit for this tick. Mirrors the paper TP/SL rules
// exactly, but multi-level crossings collapse into ONE combined swap (fewer
// fees, less slippage exposure); tp_levels_hit still records each level.
async function monitorLivePosition(pos, ctx) {
  const { gainPct, slPct, tpLevels, hit } = ctx;
  if (slPct > 0 && gainPct <= -slPct) {
    return executeLiveSell(pos, { reason: 'sl', crossed: [], ctx });
  }
  const unhit = tpLevels.filter(l => !hit.includes(l)).sort((a, b) => a - b);
  const crossed = unhit.filter(l => gainPct >= l);
  if (!crossed.length) return;
  return executeLiveSell(pos, { reason: 'tp', crossed, ctx });
}

const sellFailNotified = new Set();   // position ids DM'd about a failing exit (once per boot)
const implausibleQuoteNotified = new Set();   // position ids DM'd about a bad quote (once per boot)

// LIVE sell: clamp → quote → sign → send → confirm → same DB functions as
// paper, with ACTUAL SOL received. On any non-confirmed outcome the position
// stays open and retries next tick — no slippage auto-escalation (that's how
// bots buy the top of a rug's exit wick); repeated failures are exactly the
// signal the founder should see manually during beta.
async function executeLiveSell(pos, { reason, crossed, ctx, full = false }) {
  const { price, gainPct, tpLevels, hit, solPrice } = ctx;
  try {
    const jup = getJupiter();
    const { lamportsToSol } = require('./jupiter');
    const wallet = await walletPubkeyFor(pos.user_id);
    if (!wallet) return;
    const decimals = Number(pos.token_decimals);
    if (!Number.isInteger(decimals)) {
      console.warn(`[auto-trade] position ${pos.id} has no token_decimals — cannot build a sell quote`);
      return;
    }

    // What this tick intends to sell, in raw units (the canonical unit).
    const rawRemaining = BigInt(String(pos.amount_tokens_raw || '0'));
    const unhitCount = tpLevels.filter(l => !hit.includes(l)).length;
    // `full` forces a complete exit (manual /sell) regardless of TP-ladder math.
    const isFinal = full || reason === 'sl' || crossed.length >= unhitCount;
    const intendRaw = isFinal
      ? rawRemaining
      : rawRemaining * BigInt(crossed.length) / BigInt(unhitCount || 1);

    // IDEMPOTENCY CLAMP — the wallet's REAL balance is the ceiling. This is
    // what makes retry-after-'unknown' safe: if the previous ambiguous sell
    // actually landed, the balance already shrank and we sell only what's
    // genuinely left — or finalize a zero-balance position instead of
    // double-selling.
    const bal = await jup.getTokenBalanceRaw(wallet, pos.token_address);
    const rawHeld = BigInt(bal.raw);
    if (rawHeld === 0n) {
      // Nothing held: a previous ambiguous sell landed (tx_hash_sell is on the
      // row) or tokens moved outside the bot. Finalize with ESTIMATED proceeds
      // at the current price — the true fill is unknowable without tx parsing.
      const uiTokens = Number(rawRemaining) / Math.pow(10, decimals);
      const basis = remainingBasisSol(pos, tpLevels, hit);
      const estPnl = solPrice ? (uiTokens * price) / solPrice - basis : 0;
      const realized = (Number(pos.pnl_sol) || 0) + estPnl;
      await closePosition(pos, price, reason, realized, 0, hit.concat(crossed));
      await pool.query(`UPDATE positions SET amount_tokens_raw='0' WHERE id=$1`, [pos.id]);
      sellFailNotified.delete(pos.id);
      console.log(`[auto-trade] ♻️ position ${pos.id} finalized on zero balance (earlier sell landed) — est. P&L ${realized.toFixed(4)} SOL`);
      await notifyAutoTrade(await chatIdFor(pos.user_id),
        `${reason === 'sl' ? '🔴 <b>Stop-loss</b>' : '🟢 <b>Take-profit</b>'} — ${tgEscapeHtml(pos.token_symbol || '')} closed\n` +
        `An earlier exit landed after its confirmation window. Est. P&L: ${realized >= 0 ? '+' : ''}${realized.toFixed(4)} SOL` +
        (pos.tx_hash_sell ? `\nhttps://solscan.io/tx/${pos.tx_hash_sell}` : ''));
      return;
    }
    const sellRaw = intendRaw > rawHeld ? rawHeld : intendRaw;
    if (sellRaw <= 0n) return;

    const quote = await jup.getQuote({
      inputMint: pos.token_address, outputMint: WSOL_MINT, amountRaw: sellRaw.toString(),
    });
    const { txBase64, lastValidBlockHeight } = await jup.buildSwapTx({
      quoteResponse: quote, userPublicKey: wallet,
    });
    const keypair = await loadUserKeypair(pos.user_id);
    const result = await jup.sendAndConfirm({ txBase64, keypair, lastValidBlockHeight });

    // Signature persisted before interpreting the outcome (same as buys) —
    // a crash here leaves a reconcilable row, and the zero-balance path above
    // resolves it on a later tick.
    await pool.query(`UPDATE positions SET tx_hash_sell=$1 WHERE id=$2`, [result.signature, pos.id]);

    if (result.status !== 'confirmed') {
      // failed / expired / unknown: position STAYS OPEN, retried next tick
      // (clamped, so an 'unknown' that actually landed can't double-sell).
      console.warn(`[auto-trade] live sell ${result.status} on position ${pos.id} (${pos.token_symbol}): ${result.error || ''} — will retry`);
      if (!sellFailNotified.has(pos.id)) {
        sellFailNotified.add(pos.id);
        await notifyAutoTrade(await chatIdFor(pos.user_id),
          `⚠️ <b>Exit not confirmed</b> — ${tgEscapeHtml(pos.token_symbol || '')}\n` +
          `The ${reason.toUpperCase()} sell didn't confirm; retrying every 30s. You'll get one message when it lands.`);
      }
      return;
    }

    sellFailNotified.delete(pos.id);
    const solReceived = lamportsToSol(Number(quote.outAmount));
    const basis = isFinal
      ? remainingBasisSol(pos, tpLevels, hit)
      : basisPerLevelSol(pos, tpLevels) * crossed.length;
    const realized = (Number(pos.pnl_sol) || 0) + (solReceived - basis);
    const newHit = hit.concat(crossed);

    if (isFinal) {
      await closePosition(pos, price, reason, realized, 0, newHit);
      await pool.query(`UPDATE positions SET amount_tokens_raw='0' WHERE id=$1`, [pos.id]);
      console.log(`[auto-trade] ${reason === 'sl' ? '🔴 LIVE SL' : '🟢 LIVE TP (final)'} user ${pos.user_id} ${pos.token_symbol} @ ${gainPct.toFixed(0)}% (${result.signature})`);
      await notifyAutoTradeCard(await chatIdFor(pos.user_id),
        `${reason === 'sl' ? '🔴 <b>Stop-loss</b>' : `🟢 <b>Take-profit hit — position closed</b>`} — ${tgEscapeHtml(pos.token_symbol || '')}\n` +
        `Exit @ ${gainPct.toFixed(0)}%  |  Received: ${solReceived.toFixed(4)} SOL  |  P&L: ${realized >= 0 ? '+' : ''}${realized.toFixed(4)} SOL\n` +
        `https://solscan.io/tx/${result.signature}`,
        { reason, symbol: pos.token_symbol, pnlSol: realized, gainPct, partial: false });
    } else {
      const newRaw = rawHeld - sellRaw;
      const newUi = Number(newRaw) / Math.pow(10, decimals);
      await partialExit(pos, realized, newUi, newHit);
      await pool.query(`UPDATE positions SET amount_tokens_raw=$1 WHERE id=$2`, [newRaw.toString(), pos.id]);
      console.log(`[auto-trade] 🟢 LIVE TP (partial ${crossed.join('/')}%) user ${pos.user_id} ${pos.token_symbol} +${gainPct.toFixed(0)}% (${result.signature})`);
      await notifyAutoTradeCard(await chatIdFor(pos.user_id),
        `🟢 <b>Partial take-profit</b> — ${tgEscapeHtml(pos.token_symbol || '')}\n` +
        `Sold ${crossed.length} tranche${crossed.length > 1 ? 's' : ''} @ +${gainPct.toFixed(0)}%  |  ` +
        `realized so far: ${realized >= 0 ? '+' : ''}${realized.toFixed(4)} SOL\n` +
        `https://solscan.io/tx/${result.signature}`,
        { reason: 'tp', symbol: pos.token_symbol, pnlSol: realized, gainPct, partial: true });
    }

    await refreshWalletBalance(pos.user_id);   // keep /wallet honest
  } catch (err) {
    // err.message only (loadUserKeypair contract). Position stays open —
    // an error before send risks nothing; after send, the clamp handles it.
    console.warn(`[auto-trade] live sell error on position ${pos.id}:`, err && err.message);
    if (!sellFailNotified.has(pos.id)) {
      sellFailNotified.add(pos.id);
      await notifyAutoTrade(await chatIdFor(pos.user_id),
        `⚠️ <b>Exit attempt failed</b> — ${tgEscapeHtml(pos.token_symbol || '')}\n` +
        `Retrying every 30s. You'll get one message when it lands.`);
    }
  }
}

// ── Signal handler (hooked into the GMGN poller) ─────────────────────────────
// One fresh smart-money buy → score once, then fan out to every armed user whose
// per-user gate it clears and who has room for the position.
async function maybeAutoTradeOnSignal(signal) {
  if (!autoTradeGloballyOn() || !callsDbReady) return;
  const users = await getAutoTradeUsers();
  if (!users.length) return;

  // Score the token ONCE (conviction + rug are token-level, not per-user).
  const scored = await scoreTokenForAutoTrade(signal.ca);
  if (!scored) return;

  for (const user of users) {
    try {
      if (!passesUserGate(scored, user)) continue;
      // Never re-buy a token this user has already traded — a later whale buy on
      // the same token (even after we TP'd/SL'd out) must not re-enter it. This
      // supersedes the open/pending-only check: it also covers closed positions.
      if (await hasEverBoughtToken(user.user_id, signal.ca)) continue;
      await executeBuy(user, scored, signal);
    } catch (err) {
      console.warn(`[auto-trade] user ${user.user_id} buy failed:`, err && err.message);
    }
  }
}

// ── Position monitor (TP/SL) ─────────────────────────────────────────────────
// Tiered TP: N levels → N equal tranches. Crossing a level sells the next
// tranche and records the level in tp_levels_hit; the final level (or an SL
// breach) closes the position. SL is a full exit. Prices fetched once per
// distinct token per tick (positions across users share the quote). Paper
// positions settle in the DB; live positions route through executeLiveSell
// (one combined Jupiter swap per tick). Pending live buys are reconciled
// first, BEFORE the open-positions early-return, so stuck rows heal even
// when nothing is open.
async function monitorPositions() {
  if (!autoTradeGloballyOn() || !callsDbReady) return;
  await reconcilePendingBuys();
  const open = await getAllOpenPositions();
  if (!open.length) return;

  const solPrice = await getSolPrice();
  if (!solPrice) return;

  // One price fetch per distinct token, not per position — but each position is
  // priced against the POOL IT BOUGHT IN (pos.pair_address), not whatever pool
  // happens to be deepest at this moment. That was the bug: a mint with several
  // pools has several prices, so re-picking the best one at exit compared two
  // different markets and credited the difference to the bankroll.
  // Keyed by (mint, pool), NOT mint alone: two users can hold the same token
  // from different pools, and collapsing them onto one price would recreate the
  // very bug this fixes for the second user. Network cost stays flat because
  // dexPairsForMint is cached per mint for DEX_PRICE_TTL_MS.
  const quoteKey = (mint, pair) => `${mint}|${pair || ''}`;
  const priceByPool = new Map();
  for (const p of open) {
    const prefer = p.pair_address || null;
    const key = quoteKey(p.token_address, prefer);
    if (priceByPool.has(key)) continue;
    const quote = await fetchTradingQuote(p.token_address, prefer);
    if (!quote || !(quote.priceUsd > 0)) continue;
    if (prefer && !quote.pinned) {
      // The pool we entered is gone. We can still exit via the deepest pool, but
      // the two prices are not comparable, so say so rather than silently
      // booking the gap as P&L.
      console.warn(`[auto-trade] pinned pool ${String(prefer).slice(0, 8)}… gone for ${String(p.token_address).slice(0, 6)}… — re-priced on the deepest pool`);
    }
    priceByPool.set(key, quote.priceUsd);
  }

  for (const pos of open) {
    try {
      const price = priceByPool.get(quoteKey(pos.token_address, pos.pair_address || null));
      if (!price) continue;
      const entry = Number(pos.entry_price_usd);
      if (!(entry > 0)) continue;

      // Refuse an impossible reading. A 100x move between two ticks is a data
      // fault (wrong pool, wrong token, wrong unit) — booking it would mint SOL
      // out of nothing, which is exactly how this surfaced. The position stays
      // open and is retried next tick.
      const ratio = price / entry;
      if (ratio > MAX_TICK_GAIN_X || ratio < (1 / MAX_TICK_GAIN_X)) {
        // Skipping quietly would strand a real position on a corrupt basis with
        // nobody watching, so say it once per position per boot — the same
        // pattern as sellFailNotified below.
        if (!implausibleQuoteNotified.has(pos.id)) {
          implausibleQuoteNotified.add(pos.id);
          console.warn(`[auto-trade] implausible quote for ${pos.token_symbol} (${pos.token_address.slice(0, 6)}…): entry $${entry} → now $${price} (${ratio.toFixed(1)}x) — TP/SL suspended for this position`);
          await notifyAutoTrade(await chatIdFor(pos.user_id),
            `⚠️ <b>Pricing looks wrong</b> — ${tgEscapeHtml(pos.token_symbol || '')}\n` +
            `Entry $${tgCmdFmtUsd(entry)} → now $${tgCmdFmtUsd(price)} (${ratio.toFixed(1)}x)\n` +
            `TP/SL is paused for this position — that move is not real. ` +
            `Use <code>/sell ${pos.token_symbol || pos.token_address}</code> to exit manually.`);
        }
        continue;
      }

      const gainPct = (ratio - 1) * 100;
      const slPct = Number(pos.sl_percent ?? await settingSlFor(pos.user_id));
      const tpLevels = await tpLevelsFor(pos.user_id);
      const hit = Array.isArray(pos.tp_levels_hit) ? pos.tp_levels_hit.slice() : [];

      // LIVE positions: same TP/SL decision rules, but the exit is a real
      // Jupiter swap (executeLiveSell). Deliberately NOT gated on
      // AUTO_TRADE_LIVE_ENABLED — that flag stops NEW risk; money already in
      // a position must keep its exit automation (same principle as /pause).
      // AUTO_TRADE_ENABLED (the true kill switch) still halts this whole loop.
      if (pos.paper === false || pos.paper === 'false') {
        await monitorLivePosition(pos, { price, gainPct, slPct, tpLevels, hit, solPrice });
        continue;
      }

      let remaining = Number(pos.amount_tokens);
      let realized = Number(pos.pnl_sol) || 0;
      let proceedsSol = 0;   // gross SOL from tranches sold this tick (paper bankroll credit)

      // Stop-loss: full exit of whatever remains.
      if (slPct > 0 && gainPct <= -slPct) {
        const pnl = (remaining * price - remaining * entry) / solPrice;
        realized += pnl;
        await closePosition(pos, price, 'sl', realized, 0, hit);
        // Credit gross proceeds (basis + PnL) of the sold tokens back to the
        // simulated bankroll — the inverse of the debit taken at entry.
        const proceeds = (remaining * price) / solPrice;
        const paperBal = await paperCredit(pos.user_id, proceeds);
        console.log(`[auto-trade] 🔴 PAPER SL user ${pos.user_id} ${pos.token_symbol} @ ${gainPct.toFixed(0)}% — paper bal ${paperBal.toFixed(4)} SOL`);
        await notifyAutoTradeCard(await chatIdFor(pos.user_id),
          `🔴 <b>Stop-loss</b> — ${tgEscapeHtml(pos.token_symbol || '')}\n` +
          `Exit @ ${gainPct.toFixed(0)}%  |  P&L: ${realized >= 0 ? '+' : ''}${realized.toFixed(4)} SOL\n` +
          `📝 Paper balance: <b>${paperBal.toFixed(4)} SOL</b>`,
          { reason: 'sl', symbol: pos.token_symbol, pnlSol: realized, gainPct, partial: false });
        continue;
      }

      // Take-profit tiers: sell one tranche per newly-crossed level (ascending).
      const unhit = tpLevels.filter(l => !hit.includes(l)).sort((a, b) => a - b);
      let didPartial = false;
      for (const level of unhit) {
        if (gainPct < level) break;   // ascending — nothing above will match either
        const remainingLevels = tpLevels.filter(l => !hit.includes(l)).length;
        const tranche = remainingLevels > 0 ? remaining / remainingLevels : remaining;
        const pnl = (tranche * price - tranche * entry) / solPrice;
        realized += pnl;
        proceedsSol += (tranche * price) / solPrice;   // gross SOL back to bankroll
        remaining -= tranche;
        hit.push(level);
        didPartial = true;
        const isFinal = hit.length >= tpLevels.length || remaining <= 1e-9;
        if (isFinal) {
          await closePosition(pos, price, 'tp', realized, Math.max(0, remaining), hit);
          const paperBal = await paperCredit(pos.user_id, proceedsSol);
          console.log(`[auto-trade] 🟢 PAPER TP (final) user ${pos.user_id} ${pos.token_symbol} +${gainPct.toFixed(0)}% — paper bal ${paperBal.toFixed(4)} SOL`);
          await notifyAutoTradeCard(await chatIdFor(pos.user_id),
            `🟢 <b>Take-profit hit (${level}%) — position closed</b>\n${tgEscapeHtml(pos.token_symbol || '')}\n` +
            `P&L: ${realized >= 0 ? '+' : ''}${realized.toFixed(4)} SOL\n` +
            `📝 Paper balance: <b>${paperBal.toFixed(4)} SOL</b>`,
            { reason: 'tp', symbol: pos.token_symbol, pnlSol: realized, gainPct, partial: false });
          break;
        }
      }
      if (didPartial && !(hit.length >= tpLevels.length)) {
        await partialExit(pos, realized, remaining, hit);
        const paperBal = await paperCredit(pos.user_id, proceedsSol);
        await notifyAutoTradeCard(await chatIdFor(pos.user_id),
          `🟢 <b>Partial take-profit</b> — ${tgEscapeHtml(pos.token_symbol || '')}\n` +
          `Sold a tranche @ +${gainPct.toFixed(0)}%  |  realized so far: ${realized >= 0 ? '+' : ''}${realized.toFixed(4)} SOL\n` +
          `📝 Paper balance: <b>${paperBal.toFixed(4)} SOL</b>`,
          { reason: 'tp', symbol: pos.token_symbol, pnlSol: realized, gainPct, partial: true });
      }
    } catch (err) {
      console.warn(`[auto-trade] monitor error on position ${pos.id}:`, err && err.message);
    }
  }
}

// Per-user settings lookups used by the monitor (positions row doesn't carry
// sl/tp; they live on bot_settings and can change between entry and exit).
async function _botSettingRow(userId) {
  const { rows } = await pool.query(
    `SELECT sl_percent, tp_levels, telegram_chat_id FROM bot_settings WHERE user_id = $1`, [userId]);
  return rows[0] || null;
}
async function settingSlFor(userId) { const r = await _botSettingRow(userId); return r ? Number(r.sl_percent) : 20; }
async function tpLevelsFor(userId) {
  const r = await _botSettingRow(userId);
  const raw = r && Array.isArray(r.tp_levels) ? r.tp_levels : [40, 50, 100];
  return raw.map(Number).filter(n => Number.isFinite(n) && n > 0);
}
async function chatIdFor(userId) { const r = await _botSettingRow(userId); return r ? r.telegram_chat_id : null; }

// Telegram DM for fills/exits. Separate from the public/premium channel posting —
// goes to the user's own chat id. No-op if they never linked Telegram.
async function notifyAutoTrade(chatId, text) {
  if (!chatId || !process.env.TELEGRAM_BOT_TOKEN) return;
  try {
    await tgPostMessage({ channelId: chatId, text, disablePreview: true });
  } catch (err) {
    console.warn('[auto-trade] DM failed:', err && err.message);
  }
}

// Exit notification WITH a branded PnL card (photo + caption). The card is a
// nicety, never load-bearing: any failure to render or upload falls straight
// back to the plain-text DM so the user is always told about the exit. `card`
// is the renderPnlCard() input ({ reason, symbol, pnlSol, gainPct, partial }).
async function notifyAutoTradeCard(chatId, text, card) {
  if (!chatId || !process.env.TELEGRAM_BOT_TOKEN) return;
  if (pnlCardReady()) {
    try {
      const png = renderPnlCard(card);
      // Telegram caption cap is 1024 chars; our exit texts are well under.
      await tgSendPhoto({ channelId: chatId, photo: png, caption: text, parseMode: 'HTML' });
      return;
    } catch (err) {
      console.warn('[auto-trade] PnL card failed, falling back to text:', err && err.message);
    }
  }
  await notifyAutoTrade(chatId, text);
}

// ── /withdraw ─────────────────────────────────────────────────────────────────
// Two-step confirm: request → 60s window → "/withdraw confirm". Pending requests
// live in memory keyed by chat id (lost on restart — fine, they expire in 60s
// anyway). Deliberately gated on the DM surface only (AUTO_TRADE_ENABLED), NOT
// AUTO_TRADE_LIVE_ENABLED: the live flag arms automated spending; a user getting
// their own money out must never depend on trading being armed.
const WITHDRAW_CONFIRM_WINDOW_MS = 60 * 1000;
// Left in the wallet on "/withdraw all" and required as margin on any withdraw:
// covers the transfer fee (~5k lamports) with a wide margin. Swaps need bigger
// headroom (wSOL rent) — that constant arrives with live buys, don't reuse this.
const FEE_HEADROOM_SOL = 0.005;
const pendingWithdrawals = new Map();   // chatId → { userId, amount:'all'|number, toAddress, expiresAt }
// Manual LIVE /buy needs a confirm (spends real SOL), same posture as /withdraw.
// Paper /buy never lands here — it executes immediately.
const MANUAL_BUY_CONFIRM_WINDOW_MS = 60 * 1000;
const pendingManualBuys = new Map();    // chatId → { userId, ca, buySol, symbol, expiresAt }

// ── Telegram DM command surface (auto-trade bot) ─────────────────────────────
// getUpdates long-polling, NOT a webhook — inbound routing to the deploy host is
// unreliable (see the live-URL 404 note) and polling matches how every other
// surface in this file works. This shares TELEGRAM_BOT_TOKEN with the channel
// posters, which are OUTBOUND-only (sendMessage); nothing else in the codebase
// consumes updates, so a single poller owns the queue. The bot also receives
// channel_post updates from channels it admins — we request
// allowed_updates=["message"] and drop anything that isn't a private chat, so
// channel traffic can never reach command handling.
//
// User linking is SELF-SERVICE via invite codes (see tgCmdRedeem): the founder
// mints a code with /gencode and hands it over, the tester spends it with
// "/redeem <CODE> <email>". Unlinked chats can run /redeem, /start and /help and
// nothing else. /api/debug/link-tg still exists as the manual escape hatch and is
// what bootstraps the founder's own chat so /gencode recognizes them.

const TG_CMD_POLL_TIMEOUT_S = 25;

async function tgBotApi(method, payload, timeoutMs = 15000) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const resp = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload || {}),
    timeout: timeoutMs,
  });
  const data = await resp.json().catch(() => null);
  if (!resp.ok || !data || !data.ok) {
    throw new Error(`${method}: ${(data && data.description) || `HTTP ${resp.status}`}`);
  }
  return data.result;
}

// Reply to a DM. `keyboard` is an optional inline_keyboard payload — the tap
// menus below. Swallows send failures: a command handler must never crash the
// poll loop because Telegram hiccuped.
async function tgCmdReply(chatId, text, keyboard = null) {
  try {
    await tgPostMessage({ channelId: chatId, text, disablePreview: true, replyMarkup: keyboard });
  } catch (err) {
    console.warn('[tg-cmd] reply failed:', err && err.message);
  }
}

// A DM chat id maps to a user through bot_settings.telegram_chat_id (set by
// hand during beta). Wallet columns come along for /wallet without a 2nd query.
// u.email is joined in so /gencode can check ADMIN_EMAILS (admin is an email
// allowlist in code, not a DB column, and Telegram only gives us a chat id).
// The users JOIN is inner — bot_settings.user_id is a NOT NULL FK, so it can
// never drop a row — while user_wallets stays LEFT: a linked user with no wallet
// yet must still resolve, so tgCmdWallet can create it lazily.
async function tgCmdUserFor(chatId) {
  const { rows } = await pool.query(
    `SELECT bs.user_id, bs.buy_amount_sol, bs.tp_levels, bs.sl_percent,
            bs.auto_trade_enabled, bs.paper_mode, bs.min_conviction, bs.max_rug_risk,
            bs.key_revealed_at, bs.key_ack_at, bs.paper_balance_sol,
            bs.live_authorized_at,
            u.email,
            uw.public_key, uw.sol_balance_cached
       FROM bot_settings bs
       JOIN users u ON u.id = bs.user_id
  LEFT JOIN user_wallets uw ON uw.user_id = bs.user_id
      WHERE bs.telegram_chat_id = $1
      LIMIT 1`,
    [String(chatId)]
  );
  return rows[0] || null;
}

// Memecoin prices are routinely < $0.001 — toFixed(2) would render "$0.00".
function tgCmdFmtUsd(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '—';
  return v >= 1 ? v.toFixed(2) : v.toPrecision(3);
}
function tgCmdFmtPnl(n) {
  const v = Number(n) || 0;
  return `${v >= 0 ? '+' : ''}${v.toFixed(4)} SOL`;
}

// /start — Telegram fires this automatically the first time a user opens a
// chat with the bot (the "Start" button), so it's most users' first
// impression: a short welcome, not the raw command list.
const TG_CMD_WELCOME =
  `👋 <b>Welcome to AlphaDegen auto-trade</b>\n\n` +
  `This bot copy-trades <b>GMGN smart-money signals</b>: when a tracked whale wallet ` +
  `buys a token that clears your conviction and rug-risk gates, it opens a position ` +
  `for you automatically and manages the exit (tiered take-profits + stop-loss).\n\n` +
  `🚀 Get started: /wallet — your deposit address and balance\n` +
  `📝 New here? You start in <b>paper mode</b> with a ${PAPER_STARTING_SOL} SOL simulated bankroll — ` +
  `try <code>/buy &lt;token&gt;</code> to test with no real money.\n` +
  `📋 All commands: /help\n\n` +
  `AlphaDegen is currently in <b>invite-only private beta</b>.`;

const TG_CMD_HELP =
  `🤖 <b>AlphaDegen auto-trade commands</b>\n\n` +
  `/wallet — real + paper balance, deposit address\n` +
  `/settings — view your bot settings\n` +
  `/settings buy 0.05 — set buy size (SOL)\n` +
  `/settings tp 40,50,100 — set take-profit %\n` +
  `/settings sl 20 — set stop-loss %\n` +
  `/positions — open + recent closed positions\n` +
  `/report — today's PnL · <code>/report week</code> for this week\n\n` +
  `<b>Manual trading</b>\n` +
  `/buy &lt;token&gt; [amount] — buy a token now (paper, or live with confirm)\n` +
  `/sell &lt;token|symbol&gt; — close a position now at market\n\n` +
  `<b>Paper mode</b> (simulated ${PAPER_STARTING_SOL} SOL bankroll)\n` +
  `/paper on|off — toggle paper mode\n` +
  `/paper reset — restore paper balance to ${PAPER_STARTING_SOL} SOL\n\n` +
  `<b>Account</b>\n` +
  `/withdraw &lt;amount|all&gt; &lt;address&gt; — send SOL out (asks to confirm)\n` +
  `/pause — stop new auto-entries\n` +
  `/resume — re-arm auto-entries\n\n` +
  `⚡ <b>Shortcut:</b> paste any Solana token address to score it instantly.\n` +
  `/menu — open the button menu`;

// Shown by /menu and the "‹ Menu" button — the buttons carry the meaning, so the
// text just orients and advertises the CA-paste shortcut.
const TG_CMD_MENU_PROMPT =
  `🤖 <b>AlphaDegen auto-trade</b>\n\n` +
  `Tap below, or ⚡ <b>paste any Solana token address</b> to score it instantly.\n\n` +
  `<i>Trades and withdrawals are still typed — see /help.</i>`;

// ── Inline tap menus (Maestro/Trojan-style button grid) ──────────────────────
// Every button is NAVIGATION ONLY: it runs the same read-only handler the typed
// command runs. Nothing that moves real SOL is reachable in one tap — live buys,
// live sells, /withdraw and leaving paper mode all still require the typed
// confirm they already had, because a mis-tap on a phone must never be able to
// spend someone's money. The buttons show you the command to type; they don't
// short-circuit it.
//
// callback_data is capped at 64 BYTES by Telegram. Namespaced `nav:*` so future
// non-nav callbacks (the existing 'ackkey', anything later) can't collide.
// Token-scoped buttons carry a mint (32-44 chars), which fits inside the cap
// with the prefix — but only just, so don't add fields to those.
const TG_MENU_MAIN = {
  inline_keyboard: [
    [{ text: '💰 Wallet', callback_data: 'nav:wallet' },
     { text: '📊 Positions', callback_data: 'nav:positions' }],
    [{ text: '📈 Today', callback_data: 'nav:report' },
     { text: '🗓 This week', callback_data: 'nav:reportweek' }],
    [{ text: '⚙️ Settings', callback_data: 'nav:settings' },
     { text: '📝 Paper mode', callback_data: 'nav:paper' }],
    [{ text: '▶️ Resume', callback_data: 'nav:resume' },
     { text: '⏸ Pause', callback_data: 'nav:pause' }],
    [{ text: '📋 Help', callback_data: 'nav:help' }],
  ],
};

// Settings submenu — read-only. Each button explains the typed command rather
// than mutating anything: numeric input (buy size, TP list, SL %) can't be
// expressed as a button without a multi-step state machine, and the typed form
// already validates bounds.
const TG_MENU_SETTINGS = {
  inline_keyboard: [
    [{ text: '💵 Buy size', callback_data: 'nav:set_buy' },
     { text: '🎯 Take-profit', callback_data: 'nav:set_tp' }],
    [{ text: '🛡 Stop-loss', callback_data: 'nav:set_sl' }],
    [{ text: '‹ Back', callback_data: 'nav:menu' }],
  ],
};

// Shown under a wallet/positions/paper reply so the user is never stranded.
const TG_MENU_BACK = {
  inline_keyboard: [[{ text: '‹ Menu', callback_data: 'nav:menu' }]],
};

// Attached to a pasted-CA preview. Buy is a PROMPT button (it replies with the
// exact command to type) — deliberately not a one-tap buy, per the money rule
// above. Refresh re-scores the same mint in place.
function tgTokenKeyboard(mint) {
  return {
    inline_keyboard: [
      [{ text: '🟢 Buy this', callback_data: `nav:buy:${mint}` },
       { text: '🔄 Refresh', callback_data: `nav:tok:${mint}` }],
      [{ text: '‹ Menu', callback_data: 'nav:menu' }],
    ],
  };
}

// ── One-time private-key reveal ──────────────────────────────────────────────
// Shows the wallet's bs58 private key EXACTLY ONCE, at creation, so a user can
// self-custody (import into Phantom). Security posture mirrors loadUserKeypair:
// the decrypted key lives only inside this function's scope — never logged,
// cached, returned, or placed in an error message.
//
// NEVER re-revealed. The `key_revealed_at IS NULL` guarded UPDATE is the atomic
// gate: whoever flips it from NULL wins the right to send; everyone else (repeat
// /wallet, concurrent taps, a future "resend" ask) gets nothing. The real exit
// for a user who wants their own custody later is /withdraw all <their address>,
// which moves the actual funds — not re-exposing the raw key.
async function tgSendKeyReveal(chatId, userId) {
  if (!process.env.WALLET_ENCRYPTION_KEY) return false;
  // Atomic once-only claim: only the caller that flips key_revealed_at from NULL
  // proceeds to decrypt + send. Concurrent taps / repeat calls return no row.
  const claim = await pool.query(
    `UPDATE bot_settings SET key_revealed_at = NOW(), updated_at = NOW()
       WHERE user_id = $1 AND key_revealed_at IS NULL
       RETURNING user_id`,
    [userId]
  );
  if (!claim.rows.length) return false;   // already revealed once → never again

  let secretB58;
  try {
    const { rows } = await pool.query(
      'SELECT encrypted_privkey FROM user_wallets WHERE user_id = $1', [userId]);
    if (!rows.length) return false;
    // Decrypted material — scoped to this block, never logged or returned.
    secretB58 = decryptSecret(rows[0].encrypted_privkey, process.env.WALLET_ENCRYPTION_KEY);

    const text =
      `🔑 <b>Your wallet's private key — shown ONCE</b>\n\n` +
      `<span class="tg-spoiler">${tgEscapeHtml(secretB58)}</span>\n\n` +
      `<i>Tap the blurred text above to reveal, then copy it.</i>\n\n` +
      `⚠️ <b>This is the only time you'll ever see this key.</b>\n` +
      `• It can't be recovered if lost — we don't store it in a readable form.\n` +
      `• Save it in a password manager, <b>not</b> a screenshot or chat.\n` +
      `• Anyone with this key controls the wallet. Never share it.\n\n` +
      `You don't need it to use the bot — it's only for importing into Phantom ` +
      `if you want to self-custody. You can always cash out with ` +
      `<code>/withdraw all &lt;your address&gt;</code>.`;
    const keyboard = { inline_keyboard: [[{ text: "✅ I've saved my private key", callback_data: 'ackkey' }]] };
    await tgBotApi('sendMessage', {
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      reply_markup: keyboard,
    });
    return true;
  } catch (err) {
    // Log the message ONLY — never the inputs/secret.
    console.warn('[tg-cmd] key reveal failed:', err && err.message);
    return false;
  } finally {
    secretB58 = null;   // drop the reference promptly
  }
}

async function tgCmdWallet(chatId, user) {
  let pubKey = user.public_key;
  if (!pubKey) {
    const w = await generateUserWallet(user.user_id);   // idempotent, encrypted at rest
    pubKey = w.publicKey;
    // First-ever creation → reveal the private key ONCE, before the address
    // message. tgSendKeyReveal is self-guarding (never sends twice), so calling
    // it here is safe even if `created` racing ever slips through.
    if (w.created) {
      await tgSendKeyReveal(chatId, user.user_id);
    }
  }
  // A user staring at /wallet deciding whether to deposit deserves the
  // on-chain truth, not a cache — one RPC read on an explicit user action.
  // Falls back to the cache (labeled) if the RPC read fails.
  const fresh = autoTradeGloballyOn() ? await refreshWalletBalance(user.user_id) : null;
  let bal = fresh;
  let balLabel = '';
  if (bal == null) {
    const { rows } = await pool.query(
      'SELECT sol_balance_cached FROM user_wallets WHERE user_id = $1', [user.user_id]);
    bal = rows.length ? Number(rows[0].sol_balance_cached) : 0;
    balLabel = ' (cached)';
  }
  // Full two-key state, so a live-mode tester always sees whether real buys can
  // actually fire for THEM (authorization is per-user now, not platform-wide).
  const modeLine = user.paper_mode
    ? `Mode: 📝 Paper — trades are simulated`
    : `Mode: 💸 LIVE — real SOL${liveTradingAuthorized(user)
        ? '' : ' (this account isn\'t authorized for live trading — no live buys will fire)'}`;
  // Paper bankroll shown alongside the real wallet so a paper-mode user sees the
  // simulated balance their trades actually draw from (the real wallet balance
  // is irrelevant to paper fills, but still shown for when they go live).
  const paperBal = await getPaperBalance(user.user_id);
  await tgCmdReply(chatId,
    `💼 <b>Your deposit wallet</b>\n` +
    `<code>${tgEscapeHtml(pubKey)}</code>\n\n` +
    `Real balance: <b>${Number(bal).toFixed(4)} SOL</b>${balLabel}\n` +
    `📝 Paper balance: <b>${paperBal.toFixed(4)} SOL</b>\n` +
    `${modeLine}\n\n` +
    `Send SOL to the address above to fund live auto-trading. Tap the address to copy.\n` +
    `Paper balance is play money for testing — <code>/paper reset</code> restores it to ${PAPER_STARTING_SOL} SOL.`,
    TG_MENU_BACK);
}

function tgCmdSettingsText(s) {
  const tp = Array.isArray(s.tp_levels) ? s.tp_levels : [];
  return `⚙️ <b>Your auto-trade settings</b>\n\n` +
    `Buy size: <b>${Number(s.buy_amount_sol)} SOL</b>\n` +
    `Take-profit: <b>${tp.length ? tp.map(l => `+${Number(l)}%`).join(' / ') : '—'}</b>\n` +
    `Stop-loss: <b>-${Number(s.sl_percent)}%</b>\n` +
    `Mode: <b>${s.paper_mode ? '📝 Paper' : '💸 Live'}</b>\n` +
    `Auto-trade: <b>${s.auto_trade_enabled ? '▶️ Active' : '⏸ Paused'}</b>\n` +
    `Entry gates: conviction ≥ ${Number(s.min_conviction)}, rug risk ≤ ${Number(s.max_rug_risk)}\n\n` +
    `Change with: /settings buy 0.05 · /settings tp 40,50,100 · /settings sl 20`;
}

async function tgCmdSettings(chatId, user, args) {
  if (!args.length) {
    await tgCmdReply(chatId, tgCmdSettingsText(user), TG_MENU_SETTINGS);
    return;
  }
  const field = String(args[0]).toLowerCase();
  const rawVal = args.slice(1).join('');   // "40, 50, 100" arrives split — rejoin

  if (field === 'buy') {
    const v = Number(rawVal);
    if (!(v >= 0.001 && v <= 10)) {
      await tgCmdReply(chatId, '⚠️ Buy size must be between 0.001 and 10 SOL. Example: /settings buy 0.05');
      return;
    }
    await pool.query('UPDATE bot_settings SET buy_amount_sol = $1, updated_at = NOW() WHERE user_id = $2', [v, user.user_id]);
    await tgCmdReply(chatId, `✅ Buy size set to <b>${v} SOL</b> per trade.`);
  } else if (field === 'tp') {
    const levels = rawVal.split(',').map(Number).filter(n => Number.isFinite(n) && n > 0 && n <= 10000);
    const unique = [...new Set(levels)].sort((a, b) => a - b);
    const capped = unique.slice(0, 6);
    if (!capped.length) {
      await tgCmdReply(chatId, '⚠️ Give take-profit levels as percent gains, comma-separated. Example: /settings tp 40,50,100');
      return;
    }
    await pool.query('UPDATE bot_settings SET tp_levels = $1::jsonb, updated_at = NOW() WHERE user_id = $2',
      [JSON.stringify(capped), user.user_id]);
    await tgCmdReply(chatId,
      `✅ Take-profit set: <b>${capped.map(l => `+${l}%`).join(' / ')}</b> (one tranche per level).` +
      (unique.length > capped.length ? ' Max 6 levels — the extras were dropped.' : ''));
  } else if (field === 'sl') {
    const v = Math.round(Number(rawVal));
    if (!(v >= 1 && v <= 95)) {
      await tgCmdReply(chatId, '⚠️ Stop-loss must be between 1 and 95 (percent). Example: /settings sl 20');
      return;
    }
    await pool.query('UPDATE bot_settings SET sl_percent = $1, updated_at = NOW() WHERE user_id = $2', [v, user.user_id]);
    await tgCmdReply(chatId, `✅ Stop-loss set to <b>-${v}%</b> (full exit).`);
  } else {
    await tgCmdReply(chatId, `⚠️ Unknown setting "${tgEscapeHtml(field)}". I know: buy, tp, sl.\n\n${tgCmdSettingsText(user)}`);
  }
}

async function tgCmdPositions(chatId, user) {
  const { rows: open } = await pool.query(
    `SELECT * FROM positions WHERE user_id = $1 AND status = 'open' ORDER BY opened_at DESC LIMIT 10`,
    [user.user_id]);
  const { rows: closed } = await pool.query(
    `SELECT * FROM positions WHERE user_id = $1 AND status = 'closed' ORDER BY closed_at DESC LIMIT 5`,
    [user.user_id]);

  const paperBal = await getPaperBalance(user.user_id);
  const paperLine = user.paper_mode ? `📝 Paper balance: <b>${paperBal.toFixed(4)} SOL</b>\n\n` : '';

  if (!open.length && !closed.length) {
    await tgCmdReply(chatId, `${paperLine}📭 No positions yet. When a qualifying smart-money signal fires — or you <code>/buy</code> a token — entries show up here.`, TG_MENU_BACK);
    return;
  }

  let text = paperLine;
  if (open.length) {
    text += `📈 <b>Open (${open.length})</b>\n`;
    for (const p of open) {
      const hit = Array.isArray(p.tp_levels_hit) ? p.tp_levels_hit : [];
      text += `\n${p.paper ? '📝' : '💸'} <b>${tgEscapeHtml(p.token_symbol || '?')}</b> — ${Number(p.amount_sol)} SOL @ $${tgCmdFmtUsd(p.entry_price_usd)}`;
      if (hit.length) text += `\n   TP hit: ${hit.map(l => `+${l}%`).join(', ')} · realized ${tgCmdFmtPnl(p.pnl_sol)}`;
    }
  }
  if (closed.length) {
    text += `${text ? '\n\n' : ''}📉 <b>Recently closed</b>\n`;
    for (const p of closed) {
      const reason = p.exit_reason === 'tp' ? 'TP' : p.exit_reason === 'sl' ? 'SL' : (p.exit_reason || '—');
      const prices = `$${tgCmdFmtUsd(p.entry_price_usd)} → $${tgCmdFmtUsd(p.exit_price_usd)}`;
      // A quarantined row still lists (it happened) but never prints its P&L:
      // showing "+926 SOL" here while the report excludes it just looks like a
      // second bug. See repair-pnl.js.
      if (p.pnl_suspect === true || p.pnl_suspect === 'true') {
        text += `\n⚠️ <b>${tgEscapeHtml(p.token_symbol || '?')}</b> [${reason}] ${prices} · <i>P&L withdrawn (bad price data)</i>`;
        continue;
      }
      const emoji = Number(p.pnl_sol) >= 0 ? '🟢' : '🔴';
      text += `\n${emoji} <b>${tgEscapeHtml(p.token_symbol || '?')}</b> [${reason}] ${prices} · ${tgCmdFmtPnl(p.pnl_sol)}`;
    }
  }
  await tgCmdReply(chatId, text, TG_MENU_BACK);
}

async function tgCmdSetEnabled(chatId, user, enabled) {
  await pool.query('UPDATE bot_settings SET auto_trade_enabled = $1, updated_at = NOW() WHERE user_id = $2',
    [enabled, user.user_id]);
  await tgCmdReply(chatId, enabled
    ? '▶️ <b>Auto-trade resumed.</b> New qualifying signals will open positions again.'
    : '⏸ <b>Auto-trade paused.</b> No new entries will open. Your open positions are still managed — TP/SL exits keep firing.',
    TG_MENU_BACK);
}

// Does a bare message look like a Solana token mint the user wants scored?
// Two-stage on purpose: the cheap shape test rejects ordinary chat without
// loading @solana/web3.js, then isValidAddress (already used by /withdraw)
// confirms it's a real base58 ed25519 key rather than a lookalike string.
function looksLikeSolanaMint(text) {
  const s = String(text || '').trim();
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s)) return false;
  try {
    const { isValidAddress } = require('./jupiter');
    return isValidAddress(s);
  } catch (_) {
    return false;
  }
}

// Pasted-CA preview (the Maestro "paste a token to trade" flow), read-only.
// Scores the mint and shows conviction/rug + price, with a Buy PROMPT button —
// no position is opened here. Reuses scoreTokenForAutoTrade, so the numbers are
// the same ones the auto-entry gate and the website use; no second scorer.
async function tgCmdToken(chatId, user, mint) {
  await tgCmdReply(chatId, `🔎 Scoring <code>${tgEscapeHtml(mint)}</code>…`);
  const scored = await scoreTokenForAutoTrade(mint);
  if (!scored) {
    await tgCmdReply(chatId,
      `⚠️ No live price data for that address. If it's a brand-new mint it may not be indexed yet — ` +
      `otherwise double-check it's a Solana token mint.`, TG_MENU_BACK);
    return;
  }
  // Whether THIS user's auto-entry gate would have taken it — the useful read,
  // since the gate is per-user (min_conviction / max_rug_risk).
  const passes = passesUserGate(scored, user);
  const mc = scored.marketCap ? `$${Math.round(scored.marketCap).toLocaleString('en-US')}` : '—';
  await tgCmdReply(chatId,
    `${passes ? '✅' : '⚠️'} <b>${tgEscapeHtml(scored.symbol || 'Unknown')}</b>\n` +
    `<code>${tgEscapeHtml(mint)}</code>\n\n` +
    `Price: <b>$${tgCmdFmtUsd(scored.priceUsd)}</b>  ·  MC: <b>${mc}</b>\n` +
    `Conviction: <b>${scored.conviction}</b> (your floor ${Number(user.min_conviction)})\n` +
    `Rug risk: <b>${scored.rugRiskScore}</b> (your ceiling ${Number(user.max_rug_risk)})\n\n` +
    (passes
      ? `This clears your entry gates.`
      : `This does NOT clear your gates — auto-trade would skip it. A manual /buy still works.`) +
    `\n\nMode: <b>${user.paper_mode ? '📝 Paper' : '💸 Live'}</b>`,
    tgTokenKeyboard(mint));
}

// Manual buy: /buy <ca> [amount_sol]. Paper mode executes immediately against
// the simulated bankroll; live mode requires "/buy <ca> [amount] confirm" (real
// SOL). Deliberately BYPASSES the conviction/rug gate and the never-rebuy guard
// — the user explicitly chose this token, so let them test any meme. The
// one-open-per-token unique index still prevents a duplicate OPEN position.
async function tgCmdBuy(chatId, user, args) {
  const ca = String(args[0] || '').trim();
  if (!ca || ca.length < 32) {
    await tgCmdReply(chatId,
      `Usage: <code>/buy &lt;token address&gt; [amount in SOL]</code>\n` +
      `Example: <code>/buy So1111…1112 0.5</code>\n\n` +
      `Buys default to your configured size (${Number(user.buy_amount_sol)} SOL) if you omit the amount. ` +
      `In paper mode it's simulated; in live mode you'll be asked to confirm real SOL.`);
    return;
  }
  // Last arg may be "confirm" (live path). Amount is the first numeric arg.
  const wantsConfirm = args.some(a => String(a).toLowerCase() === 'confirm');
  const amountArg = args.slice(1).find(a => Number.isFinite(Number(a)) && Number(a) > 0);
  const buySol = amountArg ? Number(amountArg) : Number(user.buy_amount_sol);
  if (!(buySol > 0)) { await tgCmdReply(chatId, '⚠️ Buy amount must be greater than 0.'); return; }

  // Price/score the token once (score is shown but NOT gated on for manual buys).
  await tgCmdReply(chatId, `🔎 Looking up <code>${tgEscapeHtml(ca)}</code>…`);
  const scored = await scoreTokenForAutoTrade(ca);
  if (!scored) {
    await tgCmdReply(chatId, `⚠️ Couldn't find live price data for that token. Double-check the contract address (Solana mint).`);
    return;
  }

  if (user.paper_mode) {
    const res = await executePaperBuy(user, scored, { ca, symbol: scored.symbol, manual: true, source: 'manual' }, buySol);
    if (res && res.ok === false) {
      if (res.reason === 'insufficient_paper_balance') {
        await tgCmdReply(chatId, `⚠️ Not enough paper balance. You have <b>${Number(res.balance).toFixed(4)} SOL</b>, tried to buy ${buySol} SOL.\nTop up with <code>/paper reset</code>.`);
      } else if (res.reason === 'already_open') {
        await tgCmdReply(chatId, `⚠️ You already hold an open paper position in <b>${tgEscapeHtml(scored.symbol)}</b>. Use /sell to close it first.`);
      } else {
        await tgCmdReply(chatId, `⚠️ Buy didn't go through. Try again.`);
      }
    }
    // Success DM is sent by executePaperBuy (with the new paper balance).
    return;
  }

  // LIVE path — spends real SOL. Require an explicit confirm within 60s.
  if (!liveTradingAuthorized(user)) {
    await tgCmdReply(chatId, `💸 This account isn't authorized for live trading, so manual live buys can't fire. You're in live mode though — switch to <code>/paper on</code> to test with the simulated bankroll.`);
    return;
  }
  if (!wantsConfirm) {
    pendingManualBuys.set(chatId, { userId: user.user_id, ca, buySol, symbol: scored.symbol, expiresAt: Date.now() + MANUAL_BUY_CONFIRM_WINDOW_MS });
    await tgCmdReply(chatId,
      `💸 <b>Confirm LIVE buy — real SOL</b>\n` +
      `${tgEscapeHtml(scored.symbol)} · ${buySol} SOL @ $${scored.priceUsd}\n` +
      `Conviction ${scored.conviction} · Rug ${scored.rugRiskScore}\n\n` +
      `This spends real SOL from your wallet. Reply <code>/buy ${tgEscapeHtml(ca)} ${buySol} confirm</code> within 60s.`);
    return;
  }
  const pending = pendingManualBuys.get(chatId);
  pendingManualBuys.delete(chatId);
  if (!pending || pending.ca !== ca || Date.now() > pending.expiresAt) {
    await tgCmdReply(chatId, `⌛ No pending buy to confirm (or it expired). Start over with <code>/buy ${tgEscapeHtml(ca)} ${buySol}</code>.`);
    return;
  }
  await tgCmdReply(chatId, `💸 Placing live buy for ${tgEscapeHtml(scored.symbol)}…`);
  await executeLiveBuy(user, scored, { ca, symbol: scored.symbol, manual: true, source: 'manual' }, buySol);
}

// Manual sell: /sell <ca|symbol> — closes an OPEN position now, at market. Paper
// closes in-DB and credits the bankroll; live routes through the same
// executeLiveSell the monitor uses (full exit). Full close only (no partials) to
// keep the manual surface simple — TP ladders remain the automated path.
async function tgCmdSell(chatId, user, args) {
  const key = String(args[0] || '').trim();
  if (!key) {
    await tgCmdReply(chatId, `Usage: <code>/sell &lt;token address or symbol&gt;</code>\nCloses your open position in that token at the current price. See open positions with /positions.`);
    return;
  }
  // Match by exact CA, else case-insensitive symbol, among this user's OPEN rows.
  const { rows } = await pool.query(
    `SELECT * FROM positions
       WHERE user_id = $1 AND status = 'open'
         AND (token_address = $2 OR LOWER(token_symbol) = LOWER($2))
       ORDER BY opened_at DESC LIMIT 1`,
    [user.user_id, key]
  );
  const pos = rows[0];
  if (!pos) {
    await tgCmdReply(chatId, `📭 No open position matching "${tgEscapeHtml(key)}". Check /positions for what you're holding.`);
    return;
  }

  const scored = await scoreTokenForAutoTrade(pos.token_address);
  const solPrice = await getSolPrice();
  if (!scored || !solPrice) {
    await tgCmdReply(chatId, `⚠️ Couldn't fetch the current price to close ${tgEscapeHtml(pos.token_symbol || '')}. Try again shortly.`);
    return;
  }
  const price = scored.priceUsd;
  const entry = Number(pos.entry_price_usd);
  const gainPct = entry > 0 ? (price / entry - 1) * 100 : 0;

  if (pos.paper) {
    const remaining = Number(pos.amount_tokens);
    const pnl = (remaining * price - remaining * entry) / solPrice;
    const realized = (Number(pos.pnl_sol) || 0) + pnl;
    await closePosition(pos, price, 'manual', realized, 0, Array.isArray(pos.tp_levels_hit) ? pos.tp_levels_hit : []);
    const proceeds = (remaining * price) / solPrice;
    const paperBal = await paperCredit(user.user_id, proceeds);
    const isWin = realized >= 0;
    await notifyAutoTradeCard(chatId,
      `${isWin ? '🟢' : '🔴'} <b>Manual sell</b> — ${tgEscapeHtml(pos.token_symbol || '')}\n` +
      `Exit @ ${gainPct >= 0 ? '+' : ''}${gainPct.toFixed(0)}%  |  P&L: ${realized >= 0 ? '+' : ''}${realized.toFixed(4)} SOL\n` +
      `📝 Paper balance: <b>${paperBal.toFixed(4)} SOL</b>`,
      { reason: isWin ? 'tp' : 'sl', symbol: pos.token_symbol, pnlSol: realized, gainPct, partial: false });
    return;
  }

  // LIVE full exit — reuse the monitor's swap path with a manual reason.
  if (!liveTradingAuthorized(user)) {
    await tgCmdReply(chatId, `💸 This account isn't authorized for live trading, so this live position can't be manually sold here yet.`);
    return;
  }
  await tgCmdReply(chatId, `💸 Closing live position in ${tgEscapeHtml(pos.token_symbol || '')}…`);
  const tpLevels = await tpLevelsFor(user.user_id);
  const hit = Array.isArray(pos.tp_levels_hit) ? pos.tp_levels_hit.slice() : [];
  await executeLiveSell(pos, { reason: 'tp', crossed: [], full: true, ctx: { price, gainPct, tpLevels, hit, solPrice } });
}

async function tgCmdPaper(chatId, user, args) {
  const arg = String(args[0] || '').toLowerCase();
  const arg2 = String(args[1] || '').toLowerCase();
  // /paper reset — restore the simulated bankroll to its seed. Only touches
  // paper_balance_sol; open paper positions are left as-is (they still exit
  // normally and credit back), so this is a bankroll top-up, not a wipe.
  if (arg === 'reset') {
    const bal = await paperReset(user.user_id);
    await tgCmdReply(chatId, `📝 <b>Paper balance reset to ${bal.toFixed(0)} SOL.</b> Fresh bankroll — go test some memes with /buy.`);
    return;
  }
  if (arg !== 'on' && arg !== 'off') {
    const bal = await getPaperBalance(user.user_id);
    await tgCmdReply(chatId,
      `Paper mode is currently <b>${user.paper_mode ? 'ON 📝' : 'OFF 💸'}</b>.\n` +
      `📝 Paper balance: <b>${bal.toFixed(4)} SOL</b>\n\n` +
      `Use <code>/paper on</code>, <code>/paper off</code>, or <code>/paper reset</code>.`,
      TG_MENU_BACK);
    return;
  }
  const liveArmed = liveTradingAuthorized(user);
  // Turning paper OFF arms real spending → require the literal
  // "/paper off confirm". Stateless (no timed window like /withdraw): a mode
  // flip is repeatable and non-urgent. /paper on stays immediate — moving
  // toward safety never needs a confirm.
  if (arg === 'off' && arg2 !== 'confirm') {
    await tgCmdReply(chatId,
      `⚠️ <b>Leaving paper mode means the bot trades REAL SOL from your wallet.</b>\n` +
      (liveArmed
        ? `Your account is authorized for live trading — buys will fire on the next qualifying signal.\n`
        : `(This account is NOT authorized for live trading — no live buys will fire, but your setting will already be armed.)\n`) +
      `\n👉 If you just want the bot to STOP trading, use /pause instead.\n` +
      `\nIf you're sure you want REAL-money mode: <b>/paper off confirm</b>`);
    return;
  }
  const on = arg === 'on';
  await pool.query('UPDATE bot_settings SET paper_mode = $1, updated_at = NOW() WHERE user_id = $2', [on, user.user_id]);
  await tgCmdReply(chatId, on
    ? '📝 <b>Paper mode ON.</b> Trades are simulated — real signals, real prices, no real SOL spent.'
    : `💸 <b>Paper mode OFF.</b> ${liveArmed
        ? 'Live buys will fire on the next qualifying signal — real SOL.'
        : 'This account is not authorized for live trading, so no live buys will fire yet — but your account is now armed for when it is.'}`);
}

// Request leg of /withdraw: validate, hold the request, ask for confirmation.
// No key is decrypted and nothing touches the chain until "/withdraw confirm".
async function tgCmdWithdraw(chatId, user, args) {
  const sub = String(args[0] || '').toLowerCase();
  if (sub === 'confirm') return tgCmdWithdrawConfirm(chatId, user);

  const { isValidAddress } = require('./jupiter');
  const toAddress = String(args[1] || '');
  const amount = sub === 'all' ? 'all' : Number(sub);

  if (!sub || (amount !== 'all' && !(amount > 0))) {
    await tgCmdReply(chatId, '⚠️ Usage: /withdraw &lt;amount|all&gt; &lt;address&gt;\nExample: /withdraw 0.5 &lt;your wallet address&gt;');
    return;
  }
  if (!isValidAddress(toAddress)) {
    await tgCmdReply(chatId, '⚠️ That doesn\'t look like a valid Solana address. Double-check and try again.');
    return;
  }
  if (!user.public_key) {
    await tgCmdReply(chatId, '⚠️ You don\'t have a deposit wallet yet — run /wallet first.');
    return;
  }

  pendingWithdrawals.set(chatId, {
    userId: user.user_id, amount, toAddress,
    expiresAt: Date.now() + WITHDRAW_CONFIRM_WINDOW_MS,
  });
  await tgCmdReply(chatId,
    `⚠️ <b>Confirm withdrawal</b>\n` +
    `Amount: <b>${amount === 'all' ? 'ALL (minus fee headroom)' : `${amount} SOL`}</b>\n` +
    `To: <code>${tgEscapeHtml(toAddress)}</code>\n\n` +
    `Reply <b>/withdraw confirm</b> within 60 seconds to send. This cannot be undone.`);
}

// Execution leg. Discipline mirrors the (future) live buy path: live on-chain
// balance at sign time — never sol_balance_cached — audit row before signing,
// per-trade key decrypt, poll-based confirmation with all four outcomes handled.
async function tgCmdWithdrawConfirm(chatId, user) {
  const req = pendingWithdrawals.get(chatId);
  pendingWithdrawals.delete(chatId);          // consume FIRST — a double "/withdraw confirm" finds nothing
  if (!req || req.expiresAt < Date.now() || req.userId !== user.user_id) {
    await tgCmdReply(chatId, 'No withdrawal pending (or it expired). Start again with /withdraw &lt;amount|all&gt; &lt;address&gt;.');
    return;
  }

  let wdId = null;
  try {
    const jup = getJupiter();
    const { solToLamports, lamportsToSol } = require('./jupiter');

    const balanceLamports = await jup.getBalanceLamports(user.public_key);
    const headroom = solToLamports(FEE_HEADROOM_SOL);
    const lamports = req.amount === 'all'
      ? balanceLamports - headroom
      : solToLamports(req.amount);

    if (lamports <= 0 || lamports + headroom > balanceLamports) {
      await tgCmdReply(chatId,
        `⚠️ Insufficient balance. On-chain: <b>${lamportsToSol(balanceLamports).toFixed(4)} SOL</b> ` +
        `(${FEE_HEADROOM_SOL} SOL is reserved for fees). Nothing was sent.`);
      return;
    }

    // Audit row BEFORE signing — every real fund movement leaves a trace even
    // if the process dies mid-send.
    const { rows } = await pool.query(
      `INSERT INTO withdrawals (user_id, amount_sol, to_address, status)
       VALUES ($1, $2, $3, 'pending') RETURNING id`,
      [user.user_id, lamportsToSol(lamports), req.toAddress]);
    wdId = rows[0].id;

    const keypair = await loadUserKeypair(user.user_id);
    const result = await jup.sendSolTransfer({ keypair, toAddress: req.toAddress, lamports });
    await pool.query(`UPDATE withdrawals SET tx = $1, status = 'sent' WHERE id = $2`, [result.signature, wdId]);

    if (result.status === 'confirmed') {
      await pool.query(`UPDATE withdrawals SET status = 'confirmed' WHERE id = $1`, [wdId]);
      await refreshWalletBalance(user.user_id);   // keep /wallet honest
      await tgCmdReply(chatId,
        `✅ <b>Withdrawal confirmed</b> — ${lamportsToSol(lamports).toFixed(4)} SOL sent.\n` +
        `https://solscan.io/tx/${result.signature}`);
    } else if (result.status === 'failed' || result.status === 'expired') {
      await pool.query(`UPDATE withdrawals SET status = 'failed', fail_reason = $1 WHERE id = $2`,
        [result.error || result.status, wdId]);
      await tgCmdReply(chatId,
        `❌ Withdrawal ${result.status === 'expired' ? 'expired before it landed' : 'failed on-chain'} — ` +
        `your funds have not moved. Try again.`);
    } else {
      // 'unknown': polling window closed without proof either way. The tx MAY
      // still land — never claim failure; the row stays 'sent' with the tx for
      // manual reconciliation, and the user gets the explorer link.
      await tgCmdReply(chatId,
        `⏳ Withdrawal submitted but not yet confirmed. Check:\nhttps://solscan.io/tx/${result.signature}`);
    }
  } catch (err) {
    // err.message only — never inputs, never key material (loadUserKeypair contract).
    console.warn(`[tg-cmd] withdraw failed for user ${user.user_id}:`, err && err.message);
    if (wdId != null) {
      await pool.query(`UPDATE withdrawals SET status = 'failed', fail_reason = $1 WHERE id = $2`,
        [String(err && err.message || 'unknown error').slice(0, 500), wdId]).catch(() => {});
    }
    await tgCmdReply(chatId, '❌ Withdrawal failed before sending — your funds have not moved. Try again in a minute.');
  }
}

// ── Invite codes: /redeem (tester) + /gencode (founder) ──────────────────────
// The self-service replacement for hand-linking every beta tester through
// /api/debug/link-tg. A code is the whole entitlement: redeeming it links the
// chat, creates the encrypted wallet, and authorizes real-money mode.
//
// Alphabet deliberately excludes I, L, O, 0 and 1 — these get read aloud, typed
// on phones, and copied out of DMs, and "was that an O or a zero" is a support
// message the founder shouldn't have to answer. 31^8 ≈ 8.5e11 combinations, so
// guessing is not a threat model even before the per-chat attempt limit below.
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const ACCESS_CODE_TTL_MS = 14 * 24 * 60 * 60 * 1000;   // 14 days to redeem
// Per-chat failed-redeem limiter. In memory (like pendingWithdrawals) rather than
// a DB column: an unlinked chat has no row to count on, and a restart clearing
// the counter is harmless at this code space. Mirrors RESET_CODE_MAX_ATTEMPTS.
const REDEEM_MAX_ATTEMPTS = 5;
const REDEEM_ATTEMPT_WINDOW_MS = 10 * 60 * 1000;
const redeemAttempts = new Map();   // chatId → { count, firstAt }

function generateAccessCode() {
  const block = () => Array.from({ length: 4 },
    () => CODE_ALPHABET[crypto.randomInt(0, CODE_ALPHABET.length)]).join('');
  return `ALPHA-${block()}-${block()}`;
}

// Accept whatever the user actually types — lowercase, missing dashes, extra
// spaces, the ALPHA prefix left off — and fold it to the stored form. Returns
// null when the input can't be a code at all, so the caller rejects it without a
// DB round-trip.
//
// No character substitution: O/0/I/L/1 are excluded from the alphabet, so a typed
// one has no correct reading and guessing at it would turn a typo into a
// different, valid-shaped code. Stripping the prefix is unambiguous because
// "ALPHA" contains an L and therefore can never begin a code body.
function normalizeAccessCode(raw) {
  const core = String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^ALPHA/, '');
  if (core.length !== 8) return null;
  if (![...core].every(c => CODE_ALPHABET.includes(c))) return null;
  return `ALPHA-${core.slice(0, 4)}-${core.slice(4)}`;
}

// True when this chat has burned through its failed-redeem budget. Successful
// redemptions clear the counter; the window slides shut on its own.
function redeemRateLimited(chatId) {
  const rec = redeemAttempts.get(String(chatId));
  if (!rec) return false;
  if (Date.now() - rec.firstAt > REDEEM_ATTEMPT_WINDOW_MS) {
    redeemAttempts.delete(String(chatId));
    return false;
  }
  return rec.count >= REDEEM_MAX_ATTEMPTS;
}
function noteRedeemFailure(chatId) {
  const key = String(chatId);
  const rec = redeemAttempts.get(key);
  if (!rec || Date.now() - rec.firstAt > REDEEM_ATTEMPT_WINDOW_MS) {
    // Entries are only reclaimed when that same chat is seen again, so a flood
    // from many chat ids would grow this forever in a long-lived process. Sweep
    // expired entries once the map gets big — losing a counter costs nothing.
    if (redeemAttempts.size > 500) {
      const cutoff = Date.now() - REDEEM_ATTEMPT_WINDOW_MS;
      for (const [k, v] of redeemAttempts) if (v.firstAt < cutoff) redeemAttempts.delete(k);
    }
    redeemAttempts.set(key, { count: 1, firstAt: Date.now() });
  } else {
    rec.count += 1;
  }
}

// "/redeem <CODE> <email>" — the only command an UNLINKED chat may run.
//
// Deliberately requires an existing AlphaDegen account rather than creating one:
// bot_settings.user_id is a NOT NULL FK to users, and minting a placeholder user
// row per Telegram id would fork identity from the dashboard, the credits ledger
// and the admin stats. One person, one account.
//
// Failure messages are intentionally uniform ("invalid or already used") for
// every code-shaped rejection, matching the password-reset flow: a tester who
// mistypes and a stranger probing the bot learn exactly the same thing.
async function tgCmdRedeem(chatId, args) {
  if (!callsDbReady) {
    await tgCmdReply(chatId, '⚠️ The bot is still starting up — try again in a minute.');
    return;
  }
  if (redeemRateLimited(chatId)) {
    await tgCmdReply(chatId, '⚠️ Too many failed attempts. Wait 10 minutes and try again.');
    return;
  }

  const code = normalizeAccessCode(args[0]);
  const email = String(args[1] || '').trim().toLowerCase();
  if (!args[0] || !args[1]) {
    await tgCmdReply(chatId,
      '📨 <b>Redeem your invite code</b>\n\n' +
      'Send: <code>/redeem YOUR-CODE your@email.com</code>\n\n' +
      'Use the email on your AlphaDegen account — the code links this Telegram ' +
      'to that account. No account yet? Sign up first, then come back.');
    return;
  }
  // Generic rejection, declared once and reused so every failure path is
  // indistinguishable from the outside.
  const generic = '❌ That code is invalid, expired, or already used.';
  // Sanity check only — enough to skip a pointless DB round-trip on obvious
  // garbage. Deliberately NOT a full email grammar: the users lookup below is
  // the authoritative check, and a stricter pattern here would reject real
  // addresses (no-TLD hosts, +tags, unicode) that the signup flow accepted.
  if (!code || !/^[^@\s]+@[^@\s]+$/.test(email)) {
    noteRedeemFailure(chatId);
    await tgCmdReply(chatId, generic);
    return;
  }

  // Is this chat already in? Answer before touching the code, so a tester who
  // re-sends their code doesn't burn it or see a scary rejection.
  const existing = await tgCmdUserFor(chatId);
  if (existing) {
    await tgCmdReply(chatId, '✅ You already have access — no code needed. Try /wallet or /help.');
    return;
  }

  const { rows: userRows } = await pool.query(
    'SELECT id FROM users WHERE LOWER(email) = $1 LIMIT 1', [email]);
  if (!userRows.length) {
    noteRedeemFailure(chatId);
    await tgCmdReply(chatId,
      `❌ No AlphaDegen account found for <b>${tgEscapeHtml(email)}</b>.\n\n` +
      'Sign up on the site with that email first, then redeem your code here. ' +
      'Your code has not been used.');
    return;
  }
  const userId = userRows[0].id;

  // Is that ACCOUNT already linked, to some other chat? Blocked: two chat ids
  // pointing at one bot_settings row would let either one move the other's
  // funds, and telegram_chat_id has no UNIQUE constraint to stop it.
  const { rows: linkedRows } = await pool.query(
    'SELECT telegram_chat_id FROM bot_settings WHERE user_id = $1 LIMIT 1', [userId]);
  if (linkedRows.length && linkedRows[0].telegram_chat_id
      && String(linkedRows[0].telegram_chat_id) !== String(chatId)) {
    noteRedeemFailure(chatId);
    await tgCmdReply(chatId,
      '❌ That AlphaDegen account is already linked to a different Telegram account. ' +
      'Message support if that wasn\'t you.');
    return;
  }

  // CLAIM THE CODE FIRST, atomically. The guarded UPDATE is the lock: whoever
  // flips redeemed_by_user_id from NULL wins, so two people racing one code (or
  // one person double-tapping) can't both get in. Everything after this is
  // recoverable; handing out two accounts on one code is not.
  const claim = await pool.query(
    `UPDATE access_codes
        SET redeemed_by_user_id = $1, redeemed_chat_id = $2, redeemed_at = NOW()
      WHERE code = $3
        AND redeemed_by_user_id IS NULL
        AND revoked_at IS NULL
        AND (expires_at IS NULL OR expires_at > NOW())
      RETURNING id`,
    [userId, String(chatId), code]
  );
  if (!claim.rows.length) {
    noteRedeemFailure(chatId);
    await tgCmdReply(chatId, generic);
    return;
  }
  const codeId = claim.rows[0].id;

  // From here the code is spent. Any failure below must RELEASE it, or the
  // tester is locked out holding a code that looks used.
  try {
    if (!process.env.WALLET_ENCRYPTION_KEY) {
      throw new Error('WALLET_ENCRYPTION_KEY not set');
    }
    // Link + authorize live in one upsert. paper_mode is left at its TRUE
    // default: authorized is not armed, "/paper off confirm" is still required.
    await pool.query(
      `INSERT INTO bot_settings (user_id, telegram_chat_id, live_authorized_at)
         VALUES ($1, $2, NOW())
       ON CONFLICT (user_id) DO UPDATE
         SET telegram_chat_id   = EXCLUDED.telegram_chat_id,
             live_authorized_at = COALESCE(bot_settings.live_authorized_at, NOW()),
             updated_at         = NOW()`,
      [userId, String(chatId)]
    );
    const wallet = await generateUserWallet(userId);   // idempotent, encrypted at rest
    redeemAttempts.delete(String(chatId));
    console.log(`[tg-cmd] code ${code} redeemed by user ${userId} (chat ${chatId})`);

    await tgCmdReply(chatId,
      `🎉 <b>You're in.</b> Welcome to AlphaDegen auto-trade.\n\n` +
      `You start in <b>📝 paper mode</b> with a ${PAPER_STARTING_SOL} SOL simulated ` +
      `bankroll — real signals, real prices, no real money. Nothing can spend your ` +
      `SOL until you explicitly run <code>/paper off confirm</code>.\n\n` +
      `👉 <b>/wallet</b> — your deposit address and balance\n` +
      `👉 <b>/settings</b> — buy size, take-profit, stop-loss\n` +
      `👉 <b>/help</b> — everything else`);

    // Key reveal LAST and only on first creation: it's the one message that can
    // never be re-sent, so it must not land before the user knows they're in.
    if (wallet.created) await tgSendKeyReveal(chatId, userId);
  } catch (err) {
    // Release the code so the tester can retry once the cause is fixed.
    await pool.query(
      `UPDATE access_codes
          SET redeemed_by_user_id = NULL, redeemed_chat_id = NULL, redeemed_at = NULL
        WHERE id = $1`, [codeId]).catch(() => {});
    console.warn(`[tg-cmd] redeem failed for user ${userId}, code released:`, err && err.message);
    await tgCmdReply(chatId,
      '⚠️ Something went wrong setting up your account. Your code has NOT been used — ' +
      'try again in a minute, and tell the founder if it keeps failing.');
  }
}

// "/gencode [count] [note]" — founder only.
//
// Admin is an email allowlist in code (ADMIN_EMAILS), and Telegram hands us a
// chat id, so authorization runs chat → bot_settings → users.email. That means
// the founder must ALREADY be linked to use this. Bootstrap for a fresh DB is
// "/link <admin-email>" (tgCmdLink — phone-only, self-closing), with
// backend/backend/link-me.sh as the fallback escape hatch. After either, every
// later tester comes in by code.
//
// Non-admins get the "unknown command" reply, not "forbidden": the command's
// existence isn't advertised to testers.
const GENCODE_MAX_BATCH = 20;

async function tgCmdGencode(chatId, user, args) {
  const count = Math.min(Math.max(parseInt(args[0], 10) || 1, 1), GENCODE_MAX_BATCH);
  const note = args.slice(1).join(' ').slice(0, 200) || null;
  const expiresAt = new Date(Date.now() + ACCESS_CODE_TTL_MS);

  const made = [];
  for (let i = 0; i < count; i++) {
    // UNIQUE on code makes a collision a no-op insert rather than a duplicate;
    // at 31^8 it effectively never happens, so one retry is plenty.
    for (let attempt = 0; attempt < 2 && made.length === i; attempt++) {
      const code = generateAccessCode();
      const { rows } = await pool.query(
        `INSERT INTO access_codes (code, created_by_user_id, note, expires_at)
           VALUES ($1, $2, $3, $4)
         ON CONFLICT (code) DO NOTHING
         RETURNING code`,
        [code, user.user_id, note, expiresAt]
      );
      if (rows.length) made.push(rows[0].code);
    }
  }
  if (!made.length) {
    await tgCmdReply(chatId, '⚠️ Could not generate codes — check the server logs.');
    return;
  }

  const days = Math.round(ACCESS_CODE_TTL_MS / 86400000);
  await tgCmdReply(chatId,
    `🎟 <b>${made.length} invite code${made.length > 1 ? 's' : ''}</b>` +
    `${note ? ` — ${tgEscapeHtml(note)}` : ''}\n\n` +
    made.map(c => `<code>${c}</code>`).join('\n') +
    `\n\nEach is single-use and expires in ${days} days. Tell the tester to send:\n` +
    `<code>/redeem ${made[0]} their@email.com</code>\n\n` +
    `They need an AlphaDegen account on that email first. Redeeming puts them in ` +
    `paper mode and authorizes real money — it does not arm it.`);
}

// /codes — founder only. What's outstanding vs spent, so the founder can tell
// whether a tester actually redeemed before debugging their setup.
async function tgCmdCodes(chatId) {
  const { rows } = await pool.query(
    `SELECT ac.code, ac.note, ac.expires_at, ac.redeemed_at, ac.revoked_at, u.email
       FROM access_codes ac
       LEFT JOIN users u ON u.id = ac.redeemed_by_user_id
      ORDER BY ac.created_at DESC
      LIMIT 25`);
  if (!rows.length) {
    await tgCmdReply(chatId, 'No invite codes yet. Make some with <code>/gencode 5</code>.');
    return;
  }
  const now = Date.now();
  const line = (r) => {
    if (r.revoked_at) return `🚫 <code>${r.code}</code> — revoked`;
    if (r.redeemed_at) return `✅ <code>${r.code}</code> — ${tgEscapeHtml(r.email || 'unknown')}`;
    if (r.expires_at && new Date(r.expires_at).getTime() < now) return `⌛ <code>${r.code}</code> — expired`;
    return `🎟 <code>${r.code}</code> — unused${r.note ? ` (${tgEscapeHtml(r.note)})` : ''}`;
  };
  const open = rows.filter(r => !r.redeemed_at && !r.revoked_at
    && !(r.expires_at && new Date(r.expires_at).getTime() < now)).length;
  await tgCmdReply(chatId,
    `🎟 <b>Invite codes</b> — ${open} still open\n\n` + rows.map(line).join('\n'));
}

// ── Per-user trade reports (daily + weekly, DM'd then pinned) ───────────────
//
// Answers "is the bot actually making money, and is it doing it consistently?"
// Each linked user gets their OWN numbers — their positions, their PnL. An
// ADMIN_EMAILS chat additionally gets an all-testers block appended, which is
// the only view that shows whether the bot works across accounts rather than
// on one lucky one.
//
// Scope is deliberately CLOSED trades, keyed on closed_at. An open position's
// paper gain is a quote, not a result, and a report that counts unrealized
// markup is the exact thing that makes a losing strategy look consistent. Open
// positions are reported as a separate count so they aren't silently dropped.
//
// Paper and live are counted SEPARATELY and never summed. Adding 100 SOL of
// simulated PnL to 0.05 SOL of real PnL produces a number that describes
// nothing, and in beta almost everything is paper.
const REPORT_KINDS = { daily: 'daily', weekly: 'weekly' };
// app_state (generic durable KV) rather than new columns: these are scheduler
// bookkeeping, not user data, and they must survive the redeploy that wipes
// storage/. Keyed per user so onboarding someone mid-week can't hand them a
// backfill blast, and a restart mid-sweep resumes instead of re-sending.
const reportMarkKey = (kind, userId) => `tgreport_${kind}_mark_${userId}`;
const reportPinKey  = (kind, userId) => `tgreport_${kind}_pin_${userId}`;

// The most-recently-COMPLETED UTC day at `now`. Constant through the day and
// advancing at 00:00 UTC, which is what makes the once-per-day fire idempotent
// (same trick as lastCompletedWeekKey above).
function lastCompletedDayKey(now) {
  const d = new Date(now.getTime());
  d.setUTCDate(d.getUTCDate() - 1);
  return isoDateUTC(d);
}

// Pull the raw closed rows and fold in JS rather than aggregating in SQL: the
// weekly report needs a per-day breakdown off the same rows, and a beta user's
// weekly trade count is small enough that one pass is cheaper than four queries.
//
// NUMERIC columns come back from pg as STRINGS. Every one is Number()'d here —
// SUM-ing them as strings silently concatenates ("0.5" + "0.3" = "0.50.3").
//
// Rows with pnl_suspect = TRUE are counted but NOT summed: their PnL came from
// the pre-fix per-mint pricing (entry priced in one pool, exit in another) and
// is fiction. They can't just be filtered out in SQL either — a period that was
// entirely suspect would render as "no trades", which reads like the bot sat
// idle rather than like its numbers were withdrawn. See repair-pnl.js.
async function buildTradeReport(userId, fromMs, toMs) {
  const { rows } = await pool.query(
    `SELECT token_symbol, pnl_sol, amount_sol, paper, exit_reason, closed_at,
            COALESCE(pnl_suspect, FALSE) AS pnl_suspect
       FROM positions
      WHERE user_id = $1 AND status = 'closed'
        AND closed_at >= $2 AND closed_at < $3
      ORDER BY closed_at ASC`,
    [userId, new Date(fromMs), new Date(toMs)]
  );
  // CASE rather than SUM(...) FILTER: the aggregate FILTER clause is standard
  // Postgres but the pg-mem harnesses don't parse it, and this runs identically.
  const { rows: openRows } = await pool.query(
    `SELECT paper,
            COALESCE(SUM(CASE WHEN COALESCE(pnl_suspect, FALSE) THEN 0 ELSE pnl_sol END), 0) AS realized,
            COUNT(*)::int AS n
       FROM positions WHERE user_id = $1 AND status = 'open' GROUP BY paper`,
    [userId]
  );

  const blank = () => ({ trades: 0, wins: 0, losses: 0, flat: 0, pnl: 0, volume: 0,
                         best: null, worst: null, tp: 0, sl: 0, suspect: 0, byDay: new Map() });
  const out = { paper: blank(), live: blank(), open: { paper: 0, live: 0 },
                openRealized: { paper: 0, live: 0 }, any: rows.length > 0 };

  for (const r of rows) {
    const b = r.paper ? out.paper : out.live;
    // Quarantined: it happened, so it's shown, but nothing it claims is summed.
    if (r.pnl_suspect === true || r.pnl_suspect === 'true') { b.suspect++; continue; }
    const pnl = Number(r.pnl_sol) || 0;
    b.trades++;
    b.pnl += pnl;
    b.volume += Number(r.amount_sol) || 0;
    if (pnl > 0) b.wins++; else if (pnl < 0) b.losses++; else b.flat++;
    if (r.exit_reason === 'tp') b.tp++; else if (r.exit_reason === 'sl') b.sl++;
    const sym = r.token_symbol || '?';
    if (!b.best  || pnl > b.best.pnl)  b.best  = { sym, pnl };
    if (!b.worst || pnl < b.worst.pnl) b.worst = { sym, pnl };
    const day = isoDateUTC(new Date(r.closed_at));
    const acc = b.byDay.get(day) || { pnl: 0, trades: 0 };
    acc.pnl += pnl; acc.trades++;
    b.byDay.set(day, acc);
  }
  for (const r of openRows) {
    const k = r.paper ? 'paper' : 'live';
    out.open[k] = Number(r.n) || 0;
    out.openRealized[k] = Number(r.realized) || 0;
  }
  return out;
}

// One track's block. Returns '' when the track saw no trades AND holds nothing,
// so a paper-only tester never reads a wall of zeroed live stats. Quarantined
// rows count as "saw something" — a period that was entirely suspect must not
// render as silence.
function formatReportTrack(label, emoji, b, openN, openRealized, showDays, fromMs) {
  if (!b.trades && !openN && !b.suspect) return '';
  const lines = [`${emoji} <b>${label}</b>`];
  if (b.trades) {
    const decided = b.wins + b.losses;
    const winRate = decided ? Math.round((b.wins / decided) * 100) : 0;
    // Return on capital actually deployed. Without this denominator "+2 SOL"
    // is unreadable: it's excellent on 4 SOL and terrible on 400.
    const roi = b.volume > 0 ? (b.pnl / b.volume) * 100 : 0;
    lines.push(`   Trades: <b>${b.trades}</b> · ${b.wins}W / ${b.losses}L${b.flat ? ` / ${b.flat}=` : ''} (${winRate}%)`);
    lines.push(`   PnL: <b>${tgCmdFmtPnl(b.pnl)}</b> on ${b.volume.toFixed(3)} SOL (${roi >= 0 ? '+' : ''}${roi.toFixed(1)}%)`);
    if (b.tp || b.sl) lines.push(`   Exits: ${b.tp} TP · ${b.sl} SL`);
    if (b.best && b.best.pnl > 0)  lines.push(`   Best: ${tgEscapeHtml(b.best.sym)} ${tgCmdFmtPnl(b.best.pnl)}`);
    if (b.worst && b.worst.pnl < 0) lines.push(`   Worst: ${tgEscapeHtml(b.worst.sym)} ${tgCmdFmtPnl(b.worst.pnl)}`);
  } else if (!b.suspect) {
    lines.push('   No closed trades this period.');
  }
  // Withdrawn, not deleted. These closed, but their P&L was priced across two
  // different pools before the fix, so the number it produced means nothing.
  if (b.suspect) {
    lines.push(`   ⚠️ <i>${b.suspect} trade${b.suspect === 1 ? '' : 's'} excluded — bad price data (pre-fix)</i>`);
  }
  // The consistency view: one line per day beats a single weekly total, which
  // hides "one 5x carried six losing days".
  if (showDays && b.trades) {
    const days = [];
    for (let i = 0; i < 7; i++) {
      const key = isoDateUTC(new Date(fromMs + i * 86400000));
      const d = b.byDay.get(key);
      const name = new Date(fromMs + i * 86400000)
        .toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short' });
      days.push(!d
        ? `   ${name}  —`
        : `   ${name}  ${d.pnl >= 0 ? '🟢' : '🔴'} ${tgCmdFmtPnl(d.pnl)} (${d.trades})`);
    }
    const green = [...b.byDay.values()].filter(d => d.pnl > 0).length;
    lines.push(`   <i>Day by day</i> — ${green}/${b.byDay.size} green`);
    lines.push(...days);
  }
  if (openN) lines.push(`   Still open: ${openN}${openRealized ? ` (realized so far ${tgCmdFmtPnl(openRealized)})` : ''}`);
  return lines.join('\n');
}

function formatTradeReport(kind, periodLabel, stats) {
  const weekly = kind === REPORT_KINDS.weekly;
  const head = weekly ? '🗓 <b>WEEKLY TRADE REPORT</b>' : '📅 <b>DAILY TRADE REPORT</b>';
  const blocks = [
    formatReportTrack('Paper', '📝', stats.paper, stats.open.paper, stats.openRealized.paper,
      weekly, stats.fromMs),
    formatReportTrack('Live',  '💸', stats.live,  stats.open.live,  stats.openRealized.live,
      weekly, stats.fromMs),
  ].filter(Boolean);
  if (!blocks.length) blocks.push('😴 No trades and no open positions this period.');
  return `${head}\n<i>${periodLabel}</i>\n\n${blocks.join('\n\n')}`;
}

// All-testers roll-up, appended for ADMIN_EMAILS chats only. Paper and live stay
// on separate lines for the same reason they do per-user. Suspect rows are
// excluded from every aggregate here as well — otherwise the one view meant to
// show whether the bot works across accounts is the one still quoting fiction.
async function buildAdminReportBlock(fromMs, toMs) {
  const { rows } = await pool.query(
    `SELECT p.user_id, u.email, p.paper,
            COUNT(*)::int                                        AS trades,
            SUM(CASE WHEN COALESCE(p.pnl_suspect, FALSE) THEN 1 ELSE 0 END)::int AS suspect,
            COALESCE(SUM(CASE WHEN COALESCE(p.pnl_suspect, FALSE) THEN 0 ELSE p.pnl_sol END), 0) AS pnl,
            SUM(CASE WHEN p.pnl_sol > 0 AND NOT COALESCE(p.pnl_suspect, FALSE) THEN 1 ELSE 0 END)::int  AS wins
       FROM positions p
       JOIN users u ON u.id = p.user_id
      WHERE p.status = 'closed' AND p.closed_at >= $1 AND p.closed_at < $2
      GROUP BY p.user_id, u.email, p.paper
      ORDER BY pnl DESC`,
    [new Date(fromMs), new Date(toMs)]
  );
  if (!rows.length) return '\n\n👑 <b>All testers</b>\n   No closed trades across any account.';

  const byUser = new Map();
  let totTrades = 0, totPaper = 0, totLive = 0, totSuspect = 0;
  for (const r of rows) {
    const pnl = Number(r.pnl) || 0;
    const susp = Number(r.suspect) || 0;
    // trades counts EVERY closed row; suspect ones just contribute no PnL.
    const n = Number(r.trades) || 0;
    totTrades += n;
    totSuspect += susp;
    if (r.paper) totPaper += pnl; else totLive += pnl;
    const u = byUser.get(r.user_id) || { email: r.email, trades: 0, pnl: 0, wins: 0, suspect: 0 };
    u.trades += n; u.pnl += pnl; u.wins += Number(r.wins) || 0; u.suspect += susp;
    byUser.set(r.user_id, u);
  }
  const lines = [...byUser.values()]
    .sort((a, b) => b.pnl - a.pnl)
    .slice(0, 15)
    .map(u => `   ${u.pnl >= 0 ? '🟢' : '🔴'} ${tgEscapeHtml(u.email)} — ${u.trades} trades, ${tgCmdFmtPnl(u.pnl)}` +
              (u.suspect ? ` <i>(${u.suspect} excluded)</i>` : ''));

  return `\n\n👑 <b>All testers</b> — ${byUser.size} active, ${totTrades} trades\n` +
         `   Paper ${tgCmdFmtPnl(totPaper)} · Live ${tgCmdFmtPnl(totLive)}\n` +
         (totSuspect ? `   ⚠️ ${totSuspect} excluded — bad price data (pre-fix)\n` : '') +
         lines.join('\n');
}

// Send, pin, and unpin the PREVIOUS report of the same kind. Unpinning matters:
// without it the chat accumulates a pin per day and the pin bar stops being a
// "current state" surface, which is the only reason to pin at all.
//
// Every step is individually non-fatal. A user who blocked the bot, or a pin
// that Telegram refuses, must not abort the sweep for everyone after them.
async function sendAndPinReport(chatId, userId, kind, text) {
  let messageId = null;
  try {
    const res = await tgPostMessage({ channelId: chatId, text, disablePreview: true });
    messageId = res && res.messageId;
  } catch (err) {
    console.warn(`[report] ${kind} send failed for chat ${chatId}:`, err && err.message);
    return false;
  }
  if (!messageId) return true;   // sent, nothing to pin against

  try {
    const prev = await getAppState(reportPinKey(kind, userId));
    if (prev) {
      await tgBotApi('unpinChatMessage', { chat_id: chatId, message_id: Number(prev) })
        .catch(err => console.warn(`[report] unpin ${prev} failed:`, err && err.message));
    }
    // disable_notification: the report message itself already pinged them; a
    // second buzz for the pin of the message they just read is pure noise.
    await tgBotApi('pinChatMessage', {
      chat_id: chatId, message_id: messageId, disable_notification: true,
    });
    await setAppState(reportPinKey(kind, userId), String(messageId));
  } catch (err) {
    // Pin permissions can be revoked per-chat; the report still landed.
    console.warn(`[report] ${kind} pin failed for chat ${chatId}:`, err && err.message);
  }
  return true;
}

// Window for a period key. Daily key is a YYYY-MM-DD date; weekly key is the
// Monday of the week, matching lastCompletedWeekKey.
function reportWindow(kind, periodKey) {
  const from = Date.parse(`${periodKey}T00:00:00.000Z`);
  if (!Number.isFinite(from)) return null;
  const span = kind === REPORT_KINDS.weekly ? 7 * 86400000 : 86400000;
  return { fromMs: from, toMs: from + span };
}
function reportPeriodLabel(kind, periodKey, fromMs, toMs) {
  return kind === REPORT_KINDS.weekly
    ? `Week of ${fmtDayUTC(fromMs)} – ${fmtDayUTC(toMs - 1)} (UTC)`
    : `${fmtDayUTC(fromMs)} (UTC)`;
}

// Build the full text for one user, admin roll-up included when they're admin.
async function composeReportFor(user, kind, periodKey) {
  const win = reportWindow(kind, periodKey);
  if (!win) return null;
  const stats = await buildTradeReport(user.user_id, win.fromMs, win.toMs);
  stats.fromMs = win.fromMs;
  let text = formatTradeReport(kind, reportPeriodLabel(kind, periodKey, win.fromMs, win.toMs), stats);
  if (ADMIN_EMAILS.has(String(user.email || '').toLowerCase())) {
    text += await buildAdminReportBlock(win.fromMs, win.toMs);
  }
  return { text, stats };
}

// Every LINKED user — not getAutoTradeUsers(), which filters on
// auto_trade_enabled. A user who hit /pause still traded yesterday and still
// wants yesterday's numbers; suppressing their report the moment they pause
// would hide exactly the period most worth reading.
async function getReportRecipients() {
  const { rows } = await pool.query(
    `SELECT bs.user_id, bs.telegram_chat_id, u.email
       FROM bot_settings bs
       JOIN users u ON u.id = bs.user_id
      WHERE bs.telegram_chat_id IS NOT NULL`
  );
  return rows;
}

// Hourly boundary check, same shape as maybeSendWeeklyReport: compare the
// most-recently-completed period against a durable per-user marker.
//
// FIRST SIGHT IS SEEDED, NOT SENT. A user linked today has no marker, and
// without this they'd immediately receive a report for a period they weren't
// even using the bot in. /report exists for anyone who wants it now.
async function maybeSendTradeReports() {
  if (!callsDbReady) return;
  if (String(process.env.TG_REPORTS_ENABLED || 'true').toLowerCase() === 'false') return;

  const now = new Date();
  const periods = [
    [REPORT_KINDS.daily,  lastCompletedDayKey(now)],
    [REPORT_KINDS.weekly, lastCompletedWeekKey(now)],
  ];
  const recipients = await getReportRecipients();

  for (const user of recipients) {
    for (const [kind, periodKey] of periods) {
      try {
        const markKey = reportMarkKey(kind, user.user_id);
        const last = await getAppState(markKey);
        if (last === periodKey) continue;              // already sent
        if (!last) {                                    // first sight — seed only
          await setAppState(markKey, periodKey);
          continue;
        }
        const built = await composeReportFor(user, kind, periodKey);
        if (!built) continue;
        // Daily silence when there is genuinely nothing to say. A weekly report
        // still goes out on a zero week: "we traded nothing" IS the signal, and
        // it's the heartbeat that proves the scheduler is alive.
        const idle = !built.stats.any && !built.stats.open.paper && !built.stats.open.live;
        if (kind === REPORT_KINDS.daily && idle) {
          await setAppState(markKey, periodKey);        // advance, don't retry hourly
          continue;
        }
        await sendAndPinReport(user.telegram_chat_id, user.user_id, kind, built.text);
        // Marker advances even on a failed send: retrying hourly for a user who
        // blocked the bot would hammer Telegram all day for nothing.
        await setAppState(markKey, periodKey);
        console.log(`[report] ${kind} ${periodKey} → user ${user.user_id}`);
      } catch (err) {
        console.warn(`[report] ${kind} failed for user ${user.user_id}:`, err && err.message);
      }
    }
  }
}

// "/report [week]" — the same report, on demand. Exists so a new user (whose
// scheduled marker was just seeded) can see their numbers immediately instead of
// waiting for the next UTC midnight, and so the founder can verify the format
// without waiting a day. Manual runs do NOT pin: pinning is the scheduler's
// "current state" surface, and a mid-day manual run would replace the pinned
// end-of-day summary with a partial one.
async function tgCmdReport(chatId, user, args) {
  const wantWeek = /^(week|weekly|w)$/i.test(String(args[0] || ''));
  const kind = wantWeek ? REPORT_KINDS.weekly : REPORT_KINDS.daily;
  const now = new Date();
  // Default to the period IN PROGRESS for a manual run — "how am I doing today"
  // is the question being asked. The scheduled run reports the completed period.
  const periodKey = wantWeek
    ? isoDateUTC(mondayOfWeekUTC(now))
    : isoDateUTC(now);

  const built = await composeReportFor(user, kind, periodKey);
  if (!built) { await tgCmdReply(chatId, '⚠️ Could not build that report.', TG_MENU_BACK); return; }
  await tgCmdReply(chatId, `${built.text}\n\n<i>Live view — the ${kind} summary is pinned automatically after the period closes.</i>`, TG_MENU_BACK);
}

// "/link <email>" — FOUNDER BOOTSTRAP. The chicken-and-egg fix.
//
// /gencode is admin-gated through chat → bot_settings → users.email, so the
// founder must already be linked to mint anyone's code. On a fresh database
// nobody is linked, and the only way in was link-me.sh: curl an
// INTERNAL_INGEST_SECRET-gated endpoint with the right email. That broke twice in
// practice (a pasted \r corrupting the JSON body; the email existing on the OLD
// database but not the new one), and every failure reason lived in server logs
// the founder had to go read. This does the same link from the phone, and says
// out loud which precondition failed.
//
// WHY THIS IS NOT A BACKDOOR, and the two properties to preserve:
//
//  1. The email must be in ADMIN_EMAILS — an allowlist in source, in a PRIVATE
//     repo. Any other address gets the same "no code?" reply a stranger gets, so
//     this is not a self-serve door: testers still come in by invite code.
//  2. It only works while that admin account has NO chat linked (or is already
//     linked to THIS chat). Once the founder is in, /link is dead for that email
//     — so the allowlist leaking later buys an attacker nothing. It is a
//     one-shot bootstrap per fresh DB, not a standing privilege.
//
// Shares /redeem's rate limiter so it can't be used to probe which emails exist.
// Sets live_authorized_at like /redeem does, and like /redeem leaves paper_mode
// at its TRUE default: authorized is not armed, "/paper off confirm" still is.
async function tgCmdLink(chatId, args) {
  if (!callsDbReady) {
    await tgCmdReply(chatId, '⚠️ The bot is still starting up — try again in a minute.');
    return;
  }
  if (redeemRateLimited(chatId)) {
    await tgCmdReply(chatId, '⚠️ Too many failed attempts. Wait 10 minutes and try again.');
    return;
  }

  const email = String(args[0] || '').trim().toLowerCase();
  if (!email) {
    await tgCmdReply(chatId, 'Send: <code>/link your@email.com</code>');
    return;
  }
  // Non-admin: indistinguishable from an unlinked stranger sending anything else.
  // Counted as a failed attempt so the rate limiter covers email guessing.
  if (!ADMIN_EMAILS.has(email)) {
    noteRedeemFailure(chatId);
    console.log(`[tg-cmd] /link refused for non-admin email from chat ${chatId}`);
    await tgCmdReply(chatId,
      '🔒 This bot is in <b>private beta</b>.\n\n' +
      'Got an invite code? Send <code>/redeem YOUR-CODE your@email.com</code>');
    return;
  }

  try {
    // Precise failure #1: the account doesn't exist on the database this deploy
    // is actually pointed at. After a DB migration that is the likely cause, and
    // it is invisible from the outside — hence naming it explicitly.
    const { rows: userRows } = await pool.query(
      'SELECT id FROM users WHERE LOWER(email) = $1 LIMIT 1', [email]);
    if (!userRows.length) {
      await tgCmdReply(chatId,
        `❌ No AlphaDegen account for <b>${tgEscapeHtml(email)}</b> on the database this ` +
        'server is currently using.\n\nSign up on the site with that exact email, then ' +
        'send <code>/link</code> again.');
      return;
    }
    const userId = userRows[0].id;

    // Precise failure #2: bootstrap already spent. Same reasoning as /redeem —
    // two chat ids on one bot_settings row would let either move the other's SOL.
    const { rows: linkedRows } = await pool.query(
      'SELECT telegram_chat_id FROM bot_settings WHERE user_id = $1 LIMIT 1', [userId]);
    if (linkedRows.length && linkedRows[0].telegram_chat_id
        && String(linkedRows[0].telegram_chat_id) !== String(chatId)) {
      noteRedeemFailure(chatId);
      await tgCmdReply(chatId,
        '❌ That account is already linked to a different Telegram account.\n\n' +
        'Use <code>backend/backend/link-me.sh</code> to move it, or unlink there first.');
      return;
    }

    // Precise failure #3: no encryption key means no custodial wallet, and
    // storing one unencrypted is not an option.
    if (!process.env.WALLET_ENCRYPTION_KEY) {
      await tgCmdReply(chatId,
        '❌ <code>WALLET_ENCRYPTION_KEY</code> is not set on the server, so the custodial ' +
        'wallet can\'t be encrypted. Set it in the host env, redeploy, then retry.');
      return;
    }

    await pool.query(
      `INSERT INTO bot_settings (user_id, telegram_chat_id, live_authorized_at)
         VALUES ($1, $2, NOW())
       ON CONFLICT (user_id) DO UPDATE
         SET telegram_chat_id   = EXCLUDED.telegram_chat_id,
             live_authorized_at = COALESCE(bot_settings.live_authorized_at, NOW()),
             updated_at         = NOW()`,
      [userId, String(chatId)]
    );
    const wallet = await generateUserWallet(userId);   // idempotent, encrypted at rest
    redeemAttempts.delete(String(chatId));
    console.log(`[tg-cmd] admin bootstrap: chat ${chatId} linked to user ${userId}`);

    await tgCmdReply(chatId,
      `✅ <b>Linked.</b> This Telegram is now your AlphaDegen admin account.\n\n` +
      `You're in <b>📝 paper mode</b> with a ${PAPER_STARTING_SOL} SOL simulated bankroll — ` +
      `nothing can spend real SOL until you run <code>/paper off confirm</code>.\n\n` +
      `👉 <b>/gencode 5</b> — mint invite codes for testers\n` +
      `👉 <b>/wallet</b> — deposit address and balance\n` +
      `👉 <b>/help</b> — everything else`);

    // Key reveal LAST and only on first creation — it can never be re-sent.
    if (wallet.created) await tgSendKeyReveal(chatId, userId);
  } catch (err) {
    console.warn(`[tg-cmd] /link failed for chat ${chatId}:`, err && err.message);
    await tgCmdReply(chatId,
      `⚠️ Link failed: <code>${tgEscapeHtml(String(err && err.message || 'unknown'))}</code>\n\n` +
      'Nothing was changed — safe to retry.');
  }
}

async function handleTgCommand(chatId, text) {
  const parts = String(text).trim().split(/\s+/);
  const cmd = parts[0].toLowerCase().replace(/@[a-z0-9_]+$/i, '');   // strip @BotName suffix
  const args = parts.slice(1);

  const user = await tgCmdUserFor(chatId);
  if (!user) {
    // /redeem is the ONE command an unlinked chat may run — it is how a chat
    // becomes linked, so gating it behind the link check would be circular.
    // It does its own rate limiting and validation.
    if (cmd === '/redeem') { await tgCmdRedeem(chatId, args); return; }
    // /link is the founder's one-shot bootstrap, for the same circular reason:
    // /gencode needs an admin who is already linked, and on a fresh DB nobody is.
    // It is admin-email-gated and self-closing — see tgCmdLink.
    if (cmd === '/link') { await tgCmdLink(chatId, args); return; }
    // Logged so the manual escape hatch stays a copy-paste job: take this chat id
    // and set bot_settings.telegram_chat_id for the matching user row.
    console.log(`[tg-cmd] unlinked chat ${chatId} sent: ${String(text).slice(0, 60)}`);
    // /start is auto-sent when a stranger taps "Start" — greet them warmly
    // instead of leading with a lock icon; same information, friendlier door.
    await tgCmdReply(chatId, cmd === '/start'
      ? '👋 <b>Welcome to AlphaDegen auto-trade</b> — copy-trading of GMGN smart-money signals.\n\n' +
        'The bot is in <b>invite-only private beta</b>. If you have an invite code, send:\n' +
        '<code>/redeem YOUR-CODE your@email.com</code>\n\n' +
        'Use the email on your AlphaDegen account. No code yet? Hang tight — access opens up soon.'
      : '🔒 This bot is in <b>private beta</b> and your Telegram isn\'t linked yet.\n\n' +
        'Got an invite code? Send <code>/redeem YOUR-CODE your@email.com</code>');
    return;
  }

  // Key-ack gate: once the private key has been revealed, hold trading/settings
  // commands until the user confirms they've saved it. /start, /help and /wallet
  // stay open (read-only orientation; /wallet never re-sends the key — the
  // atomic guard in tgSendKeyReveal owns that). Soft gate: a nudge, not a lock.
  // The invite-code commands are exempt too: none of them touch money, and the
  // founder shouldn't have to clear a key prompt to mint a tester's code.
  const KEY_ACK_EXEMPT = new Set(['/start', '/help', '/wallet', '/redeem', '/link', '/gencode', '/codes']);
  if (user.key_revealed_at && !user.key_ack_at && !KEY_ACK_EXEMPT.has(cmd)) {
    await tgCmdReply(chatId,
      '🔑 One thing first — tap <b>"I\'ve saved my private key"</b> on the key message above.\n' +
      'It was shown exactly once and can\'t be recovered later, so make sure it\'s stored ' +
      'somewhere safe before trading. Then re-run your command.');
    return;
  }

  // Admin-only commands, authorized by the email joined in tgCmdUserFor against
  // the ADMIN_EMAILS allowlist. Unknown-command reply for everyone else rather
  // than "forbidden" — testers don't need to know these exist.
  const chatIsAdmin = ADMIN_EMAILS.has(String(user.email || '').toLowerCase());
  // A linked chat reaching /link already got what it wanted — say so rather than
  // falling through to "Unknown command", which reads like the bootstrap failed.
  if (cmd === '/link') {
    await tgCmdReply(chatId, '✅ This Telegram is already linked.' +
      (chatIsAdmin ? ' <code>/gencode 5</code> to mint invite codes.' : ' Try /wallet or /help.'));
    return;
  }
  if (cmd === '/gencode' || cmd === '/codes') {
    if (!chatIsAdmin) { await tgCmdReply(chatId, `Unknown command.\n\n${TG_CMD_HELP}`); return; }
    if (cmd === '/gencode') await tgCmdGencode(chatId, user, args);
    else await tgCmdCodes(chatId);
    return;
  }

  switch (cmd) {
    case '/start':     await tgCmdReply(chatId, TG_CMD_WELCOME, TG_MENU_MAIN); break;
    case '/help':      await tgCmdReply(chatId, TG_CMD_HELP, TG_MENU_MAIN); break;
    case '/menu':      await tgCmdReply(chatId, TG_CMD_MENU_PROMPT, TG_MENU_MAIN); break;
    case '/wallet':    await tgCmdWallet(chatId, user); break;
    case '/settings':  await tgCmdSettings(chatId, user, args); break;
    case '/positions': await tgCmdPositions(chatId, user); break;
    case '/report':    await tgCmdReport(chatId, user, args); break;
    case '/withdraw':  await tgCmdWithdraw(chatId, user, args); break;
    case '/pause':     await tgCmdSetEnabled(chatId, user, false); break;
    case '/resume':    await tgCmdSetEnabled(chatId, user, true); break;
    case '/paper':     await tgCmdPaper(chatId, user, args); break;
    case '/buy':       await tgCmdBuy(chatId, user, args); break;
    case '/sell':      await tgCmdSell(chatId, user, args); break;
    // Already linked — reassure rather than run the redeem path, so a tester who
    // re-sends their code can't spend a second one on an account that's already in.
    case '/redeem':
      await tgCmdReply(chatId, '✅ You already have access — no code needed. Try /wallet or /help.', TG_MENU_MAIN);
      break;
    default:
      await tgCmdReply(chatId, `Unknown command.\n\n${TG_CMD_HELP}`, TG_MENU_MAIN);
  }
}

// Inline-button taps (callback_query). Two families:
//   'ackkey'  — the one-time private-key acknowledgement
//   'nav:*'   — the tap menus. NAVIGATION ONLY: each one runs the same
//               read-only handler its typed command runs, or replies with the
//               command to type. No callback opens a position, sells, withdraws,
//               or leaves paper mode — a stray tap must never move money.
// Always answerCallbackQuery so Telegram clears the button's loading spinner.
async function handleTgCallback(cbId, chatId, data, messageId) {
  const ack = async (text) => {
    try { await tgBotApi('answerCallbackQuery', { callback_query_id: cbId, text: text || '' }); }
    catch (err) { console.warn('[tg-cmd] answerCallbackQuery failed:', err && err.message); }
  };
  const user = await tgCmdUserFor(chatId);
  if (!user) { await ack(); return; }

  if (data === 'ackkey') {
    await pool.query(
      'UPDATE bot_settings SET key_ack_at = NOW(), updated_at = NOW() WHERE user_id = $1 AND key_ack_at IS NULL',
      [user.user_id]);
    await ack('Saved — you\'re all set.');
    // Remove the button so it can't be tapped again, and confirm in-chat. Honest
    // copy: this only records that you tapped, not that you actually saved it.
    if (messageId) {
      try { await tgBotApi('editMessageReplyMarkup', { chat_id: chatId, message_id: messageId, reply_markup: { inline_keyboard: [] } }); }
      catch (_) { /* non-fatal — the toast already confirmed */ }
    }
    await tgCmdReply(chatId,
      '✅ Confirmed — you tapped "saved". (We can\'t verify you actually stored it, ' +
      'so please double-check it\'s in your password manager.)\n\nYou\'re ready: /help for commands.',
      TG_MENU_MAIN);
    return;
  }

  // ── nav:* — the tap menus ──────────────────────────────────────────────────
  if (data.startsWith('nav:')) {
    // Key-ack gate applies here too, or a button would be a way around the
    // nudge that the typed commands respect.
    if (user.key_revealed_at && !user.key_ack_at) {
      await ack('Confirm your private key first');
      return;
    }
    const rest = data.slice(4);
    // Token-scoped actions carry a mint: "buy:<mint>" / "tok:<mint>".
    const sep = rest.indexOf(':');
    const action = sep === -1 ? rest : rest.slice(0, sep);
    const arg = sep === -1 ? '' : rest.slice(sep + 1);

    switch (action) {
      case 'menu':
        await ack();
        await tgCmdReply(chatId, TG_CMD_MENU_PROMPT, TG_MENU_MAIN);
        break;
      case 'help':
        await ack();
        await tgCmdReply(chatId, TG_CMD_HELP, TG_MENU_MAIN);
        break;
      case 'wallet':
        await ack();
        await tgCmdWallet(chatId, user);
        break;
      case 'positions':
        await ack();
        await tgCmdPositions(chatId, user);
        break;
      // Read-only, like every other nav tap: it builds the same report /report
      // builds and moves nothing. Bare args = today's numbers.
      case 'report':
        await ack();
        await tgCmdReport(chatId, user, []);
        break;
      case 'reportweek':
        await ack();
        await tgCmdReport(chatId, user, ['week']);
        break;
      case 'settings':
        await ack();
        await tgCmdSettings(chatId, user, []);
        break;
      case 'paper':
        await ack();
        await tgCmdPaper(chatId, user, []);   // bare = show state, never flips
        break;
      case 'pause':
        // Moving toward safety — no confirm needed, same as the typed command.
        await ack('Paused');
        await tgCmdSetEnabled(chatId, user, false);
        break;
      case 'resume':
        // Re-arming entries. Harmless in paper mode, but for a live-authorized
        // user out of paper mode this re-opens REAL spending, so it gets the
        // typed command rather than a one-tap. Same reasoning as /paper off.
        if (!user.paper_mode && liveTradingAuthorized(user)) {
          await ack();
          await tgCmdReply(chatId,
            `⚠️ You're in <b>💸 LIVE</b> mode — resuming re-arms real-SOL entries.\n\n` +
            `Send <code>/resume</code> to confirm, or tap 📝 Paper mode to check your setup first.`,
            TG_MENU_BACK);
        } else {
          await ack('Resumed');
          await tgCmdSetEnabled(chatId, user, true);
        }
        break;
      // Settings submenu — each explains the typed form. Numeric input can't be
      // a button without a multi-step state machine, and the typed path already
      // validates bounds.
      case 'set_buy':
        await ack();
        await tgCmdReply(chatId,
          `💵 <b>Buy size</b> — currently <b>${Number(user.buy_amount_sol)} SOL</b> per trade.\n\n` +
          `Change it: <code>/settings buy 0.05</code>\nRange 0.001–10 SOL.`, TG_MENU_SETTINGS);
        break;
      case 'set_tp': {
        const tp = Array.isArray(user.tp_levels) ? user.tp_levels : [];
        await ack();
        await tgCmdReply(chatId,
          `🎯 <b>Take-profit</b> — currently <b>${tp.length ? tp.map(l => `+${Number(l)}%`).join(' / ') : '—'}</b>.\n\n` +
          `Change it: <code>/settings tp 40,50,100</code>\n` +
          `One tranche sells per level, up to 6 levels.`, TG_MENU_SETTINGS);
        break;
      }
      case 'set_sl':
        await ack();
        await tgCmdReply(chatId,
          `🛡 <b>Stop-loss</b> — currently <b>-${Number(user.sl_percent)}%</b> (full exit).\n\n` +
          `Change it: <code>/settings sl 20</code>\nRange 1–95%.`, TG_MENU_SETTINGS);
        break;
      // Re-score the same mint in place.
      case 'tok':
        await ack();
        if (looksLikeSolanaMint(arg)) await tgCmdToken(chatId, user, arg);
        break;
      // Buy PROMPT — replies with the command to send. Deliberately does NOT
      // execute: see the money rule at the top of this function.
      case 'buy':
        await ack();
        await tgCmdReply(chatId,
          `🟢 <b>Buy this token</b>\n\n` +
          `Send: <code>/buy ${tgEscapeHtml(arg)} ${Number(user.buy_amount_sol)}</code>\n\n` +
          (user.paper_mode
            ? `You're in 📝 paper mode — this is simulated, no real SOL.`
            : `⚠️ You're in 💸 LIVE mode — that command spends real SOL and will ask you to confirm.`),
          TG_MENU_BACK);
        break;
      default:
        await ack();
    }
    return;
  }

  await ack();   // unknown callback → clear spinner, no-op
}


// (409 = another consumer/webhook holds the queue — back off longer and let
// deleteWebhook on the next iteration clear a stale webhook). Runs forever;
// in prod the process lifetime is owned by app.listen anyway, and the test
// harnesses never arm it (they clear TELEGRAM_BOT_TOKEN).
async function tgCommandLoop() {
  // One-time guard: getUpdates 409s if a webhook was ever set on this token.
  try { await tgBotApi('deleteWebhook', {}); }
  catch (err) { console.warn('[tg-cmd] deleteWebhook failed (continuing):', err && err.message); }

  // Register the tap-to-run command menu (the blue "Menu" button + the "/"
  // autocomplete list), so users click instead of memorizing commands. One-time
  // setup call; Telegram persists it server-side. Descriptions ≤256 chars, all
  // lowercase command names (Telegram rejects uppercase / leading slash here).
  // Kept in sync with the handleTgCommand() switch below.
  try {
    await tgBotApi('setMyCommands', {
      commands: [
        { command: 'wallet',    description: '💰 Deposit address + balance' },
        { command: 'positions', description: '📊 Open + recent closed positions' },
        { command: 'report',    description: '📈 PnL report (add "week" for weekly)' },
        { command: 'settings',  description: '⚙️ View/change buy size, TP, SL' },
        { command: 'resume',    description: '▶️ Re-arm auto-entries' },
        { command: 'pause',     description: '⏸️ Stop new auto-entries' },
        { command: 'paper',     description: '🧪 Toggle paper mode (paper on|off)' },
        { command: 'withdraw',  description: '💸 Send SOL out (asks to confirm)' },
        { command: 'redeem',    description: '🎟 Redeem an invite code' },
        { command: 'menu',      description: '🤖 Open the button menu' },
        { command: 'help',      description: '📋 List all commands' },
        { command: 'start',     description: '👋 About the bot' },
      ],
      // scope defaults to all private chats — exactly where the DM bot lives.
      // /gencode and /codes are deliberately absent: they only work for
      // ADMIN_EMAILS, and the tap menu is visible to every tester.
    });
    // Make the blue "Menu" button open the command list (vs a web-app/nothing).
    await tgBotApi('setChatMenuButton', { menu_button: { type: 'commands' } });
    console.log('[tg-cmd] command menu registered (setMyCommands + menu button)');
  } catch (err) {
    console.warn('[tg-cmd] setMyCommands failed (non-fatal):', err && err.message);
  }

  let offset = 0;
  for (;;) {
    try {
      const updates = await tgBotApi('getUpdates', {
        offset,
        timeout: TG_CMD_POLL_TIMEOUT_S,
        allowed_updates: ['message', 'callback_query'],
      }, (TG_CMD_POLL_TIMEOUT_S + 10) * 1000);

      for (const u of updates) {
        offset = u.update_id + 1;

        // Inline-button taps (e.g. the private-key ACK). Same private-chat-only
        // rule as messages; cb.message is absent when the source message is too
        // old, in which case we still answer the query to clear the spinner.
        const cb = u.callback_query;
        if (cb) {
          const cbChat = cb.message && cb.message.chat;
          if (cbChat && cbChat.type !== 'private') continue;
          try {
            await handleTgCallback(cb.id, cbChat ? cbChat.id : (cb.from && cb.from.id), String(cb.data || ''), cb.message && cb.message.message_id);
          } catch (err) {
            console.warn('[tg-cmd] callback failed:', err && err.message);
          }
          continue;
        }

        const msg = u.message;
        // Private chats only — never react to channel/group traffic, which this
        // token also sees as admin of the public/premium channels.
        if (!msg || !msg.chat || msg.chat.type !== 'private') continue;
        const msgText = String(msg.text || '').trim();
        if (!msgText) continue;
        try {
          if (msgText.startsWith('/')) {
            await handleTgCommand(msg.chat.id, msgText);
          } else if (looksLikeSolanaMint(msgText)) {
            // ⚡ Paste-a-CA. Only a message that is EXACTLY a valid mint gets
            // here — ordinary chat falls through to the ignore below, same as
            // before. Link-gated like every other command: an unlinked chat
            // must not be able to spend our DexScreener/RPC budget.
            const tokUser = await tgCmdUserFor(msg.chat.id);
            if (tokUser) await tgCmdToken(msg.chat.id, tokUser, msgText);
          }
          // Anything else: ignored, exactly as it was when the filter lived here.
        } catch (err) {
          console.warn('[tg-cmd] command failed:', err && err.message);
          await tgCmdReply(msg.chat.id, '⚠️ Something went wrong handling that — try again in a moment.');
        }
      }
    } catch (err) {
      const m = (err && err.message) || '';
      console.warn('[tg-cmd] poll error:', m);
      await new Promise(r => setTimeout(r, /409/.test(m) ? 15000 : 5000));
    }
  }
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
  // GMGN trending → public feed. This is now the ONLY public-channel source
  // (the pump.fun new-pair firehose was retired) — without GMGN_API_KEY the
  // public channel stays silent, per the graceful-disable convention.
  if (process.env.GMGN_API_KEY) {
    console.log(`[tg-gmgn] GMGN trending public source ARMED, interval ${TG_GMGN_SCAN_INTERVAL_MS / 1000}s`);
    setTimeout(() => {
      scanGmgnTrendingAndPost().catch(err => console.warn('[tg-gmgn] init error:', err && err.message));
    }, 20000).unref();
    setInterval(() => {
      scanGmgnTrendingAndPost().catch(err => console.warn('[tg-gmgn] sweep error:', err && err.message));
    }, TG_GMGN_SCAN_INTERVAL_MS).unref();
  } else {
    console.log('[tg-gmgn] DISABLED (no GMGN_API_KEY) — public channel will not post');
  }
  // Liveness + win-rate heartbeat.
  setInterval(() => { tgHeartbeat().catch(() => {}); }, TG_HEARTBEAT_INTERVAL_MS).unref();
} else {
  console.log('[tg-scan] disabled (no TELEGRAM_BOT_TOKEN)');
}

// Phase 4: Auto-trade position monitor (TP/SL). Self-disables unless the global
// kill switch AUTO_TRADE_ENABLED=true. This is the EXIT side; the buy side is
// event-driven off the GMGN poller (maybeAutoTradeOnSignal).
//
// KILL-SWITCH SEMANTICS (deliberate): AUTO_TRADE_ENABLED=false halts BOTH entries
// AND exits. That's correct — once live Jupiter execution lands this loop signs
// real sell txs, and an emergency stop that can't stop sells isn't a kill switch.
// Halting is a PAUSE, not data loss: getAllOpenPositions() re-reads every tick,
// so re-arming resumes managing all still-open positions on the next sweep.
//
// "Stop new entries but keep managing open positions" is a real need, and it's
// handled ONE LAYER DOWN at the per-user level: a user's /pause flips
// bot_settings.auto_trade_enabled=false, which drops them from getAutoTradeUsers()
// (no new buys) — but monitorPositions() reads ALL open positions regardless of
// that flag, so their existing positions keep hitting TP/SL. Global switch =
// emergency stop for everything; per-user switch = stop my entries, finish my exits.
if (autoTradeGloballyOn()) {
  console.log(`[auto-trade] position monitor ARMED, interval ${AUTO_TRADE_MONITOR_INTERVAL_MS / 1000}s (live buys ${process.env.AUTO_TRADE_LIVE_ENABLED === 'true' ? '💸 ENABLED for ALL linked users (global override)' : 'per-user — authorized by redeemed invite code'})`);
  setTimeout(() => {
    monitorPositions().catch(err => console.warn('[auto-trade] monitor init error:', err && err.message));
  }, 20000).unref();
  setInterval(() => {
    monitorPositions().catch(err => console.warn('[auto-trade] monitor sweep error:', err && err.message));
  }, AUTO_TRADE_MONITOR_INTERVAL_MS).unref();
} else {
  console.log('[auto-trade] disabled (set AUTO_TRADE_ENABLED=true to arm)');
}

// Auto-trade DM command surface (/wallet, /settings, /positions, /pause,
// /resume, /paper). Long-polls getUpdates — safe alongside the channel posters,
// which are outbound-only; nothing else consumes this token's update queue.
// Gated on the same global kill switch as the rest of auto-trade: flipping
// AUTO_TRADE_ENABLED off takes the command surface down with it.
if (process.env.TELEGRAM_BOT_TOKEN && autoTradeGloballyOn()) {
  console.log('[tg-cmd] auto-trade DM command surface ARMED (getUpdates long-poll)');
  tgCommandLoop().catch(err => console.error('[tg-cmd] loop crashed:', err && err.message));
} else {
  console.log('[tg-cmd] auto-trade DM commands disabled (needs TELEGRAM_BOT_TOKEN + AUTO_TRADE_ENABLED=true)');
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
module.exports._test = {
  generateAiSummary, buildAiPrompt, buildAiSystemPrompt, detectAnalysisIssues,
  normalizeDexPair, fetchOhlcvCandles, buildCandleBlock,
  // Auto-trade paper-mode harness hooks (inert in production — same pattern as
  // the AI exports above). Let a local test drive the real buy/monitor/close
  // functions against an in-memory DB. isDbReady reads the live callsDbReady
  // binding so a harness can await schema init before seeding.
  executeBuy, monitorPositions, getSolPrice, isDbReady: () => callsDbReady,
  // TradingQuote is the pool-pinned replacement for fetchTokenLive in the trade
  // path — exported so a harness can assert it never crosses pools, never reads
  // priceNative as USD, and never returns a pair whose baseToken isn't the mint.
  fetchTradingQuote, MAX_TICK_GAIN_X,
  // DM command dispatcher — lets a harness feed synthetic "/settings buy 0.05"
  // messages straight past the getUpdates loop (which tests can't reach).
  // handleTgCallback does the same for inline-button taps, and
  // looksLikeSolanaMint is the paste-a-CA predicate the loop applies before
  // routing a non-slash message to the token preview.
  handleTgCommand, handleTgCallback, looksLikeSolanaMint,
  // Leaderboard payload builder + the live call index it reads. Lets a harness
  // seed synthetic call records and assert the exact JSON the landing page gets,
  // without waiting on a real scan sweep or a grader cycle.
  buildLeaderboardPayload, callsIndex, LEADERBOARD_SOURCE,
  // Daily/weekly trade reports. maybeSendTradeReports is the scheduler tick, so
  // a harness can drive a whole period boundary (seed → fire → idempotent
  // re-tick) without waiting for a real UTC midnight; buildTradeReport is the
  // pure fold, asserted directly against seeded positions rows.
  // getAppState/setAppState come along so a harness can rewind a report marker
  // to simulate "a period just closed" — otherwise the only way to observe the
  // second tick would be to wait for a real UTC midnight.
  // formatTradeReport is exported separately from composeReportFor because it is
  // the only seam that renders arbitrary stats: composeReportFor derives its own
  // window, so it can't be handed a synthetic fold (test-repair-pnl.js does).
  maybeSendTradeReports, buildTradeReport, composeReportFor, formatTradeReport,
  lastCompletedDayKey, reportMarkKey, reportPinKey, getAppState, setAppState,
};

