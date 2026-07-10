// sentiment-engine.js
//
// Grounded sentiment fallback for the NARRATIVE section. Pure, synchronous, no
// network calls — same category as conviction-engine.js / rug-risk-engine.js, so
// it's free in latency terms and unit-testable in isolation.
//
// WHY THIS EXISTS
// enrichTokenNarrative() pulls REAL X/Twitter lore (project handle, bio, tweets,
// $symbol + CA mentions). When that comes back empty, buildLoreIntelBlock() tells
// the AI "no verifiable lore — narrative is ticker/symbol mythos only" and the
// NARRATIVE section goes dark. That's the correct default (NEVER invent data),
// but it throws away two REAL, grounded sentiment sources the token still carries:
//
//   RUNG 1 — community/CA tweets that exist but with no project handle/bio.
//            We can score the TONE, REACH, and VELOCITY of those actual posts.
//   RUNG 2 — no X data at all, but on-chain/platform signals are still real:
//            BSR (buyers vs sellers), pump.fun reply_count (chatter), and
//            m5/h1 momentum. That IS market sentiment, straight from the data.
//
// This module classifies whichever rung is available into a compact, factual
// SENTIMENT block. It NEVER fabricates a story, a dev, a partnership, or a meta —
// it only summarizes signals that are present in the input. If neither rung has
// data, it returns null and the caller keeps the existing "no lore" behavior.

// ── Lexicon (small, memecoin-native; intentionally conservative) ─────────────
// Kept short on purpose: a big general-purpose sentiment lexicon mis-scores
// crypto slang ("sick", "insane", "rug" are all inverted vs normal English).
const BULLISH_TERMS = [
  'moon', 'mooning', 'send', 'sending', 'sent it', 'ape', 'aped', 'aping', 'lfg',
  'bullish', 'pump', 'pumping', 'runner', 'gem', '100x', '10x', '50x', 'next',
  'early', 'buying', 'bought', 'loaded', 'loading', 'accumulate', 'breakout',
  'green', 'ripping', 'printing', 'based', 'conviction', 'holding', 'diamond',
  'gonna run', 'about to', 'dont miss', "don't miss", 'locked in', 'chad',
];
const BEARISH_TERMS = [
  'rug', 'rugged', 'rugpull', 'scam', 'honeypot', 'dump', 'dumping', 'dumped',
  'jeet', 'jeeted', 'jeeting', 'exit', 'exited', 'dead', 'ded', 'rekt', 'ngmi',
  'avoid', 'stay away', 'careful', 'sketchy', 'bundled', 'insider', 'selling',
  'sold', 'top signal', 'bleeding', 'chart looks', 'down bad', 'trap', 'fumble',
];
// Hype-velocity markers — presence signals urgency/coordination, not direction.
const HYPE_MARKERS = ['🚀', '🔥', '💎', '🌙', '📈', '⚡', 'lfg', 'send it', 'now', 'live'];

function tokenizeCount(text, terms) {
  if (!text) return 0;
  const low = String(text).toLowerCase();
  let n = 0;
  for (const t of terms) {
    // Word-ish boundary so "send" doesn't match "sender"; emojis matched raw.
    if (/^[\p{Emoji}]/u.test(t)) { if (low.includes(t)) n++; continue; }
    const re = new RegExp(`(^|[^a-z])${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z]|$)`, 'i');
    if (re.test(low)) n++;
  }
  return n;
}

// Recency weight: a mention from 5 min ago says more about live sentiment than
// one from 6h ago. Linear decay over RECENCY_WINDOW_MS, floored at 0.3 so old
// mentions still count a little.
const RECENCY_WINDOW_MS = 6 * 60 * 60 * 1000;
function recencyWeight(postedAt, now) {
  const t = postedAt ? Date.parse(postedAt) : NaN;
  if (Number.isNaN(t)) return 0.6; // unknown timestamp → middle weight
  const ageMs = now - t;
  if (ageMs <= 0) return 1;
  if (ageMs >= RECENCY_WINDOW_MS) return 0.3;
  return 1 - (0.7 * (ageMs / RECENCY_WINDOW_MS));
}

// ── RUNG 1: sentiment over real X mentions ───────────────────────────────────
// Input: array of { handle, followers, text, postedAt, url } (communityMentions
// and caMentions from narrativeIntel). Returns a structured read or null.
function analyzeMentionSentiment(mentions, opts = {}) {
  const now = Number(opts.now) || nowFallback();
  const items = (Array.isArray(mentions) ? mentions : []).filter(m => m && (m.text || m.handle));
  if (items.length === 0) return null;

  let bull = 0, bear = 0, hype = 0, reach = 0, weightSum = 0;
  let topMention = null;
  let recentCount = 0;
  for (const m of items) {
    const w = recencyWeight(m.postedAt, now);
    const b = tokenizeCount(m.text, BULLISH_TERMS);
    const s = tokenizeCount(m.text, BEARISH_TERMS);
    const h = tokenizeCount(m.text, HYPE_MARKERS);
    bull += b * w;
    bear += s * w;
    hype += h * w;
    weightSum += w;
    const followers = Number(m.followers) || 0;
    reach += followers;
    if (now - (Date.parse(m.postedAt) || 0) < 60 * 60 * 1000) recentCount++;
    // "Top" mention = highest follower reach (the one most worth citing).
    if (!topMention || followers > (Number(topMention.followers) || 0)) topMention = m;
  }

  const net = bull - bear;
  // Tone bucket from net directional signal, normalized by volume so 1 loud
  // post doesn't outweigh 5 measured ones.
  const norm = weightSum > 0 ? net / weightSum : 0;
  let tone;
  if (norm >= 0.8) tone = 'strongly bullish';
  else if (norm >= 0.25) tone = 'bullish';
  else if (norm <= -0.8) tone = 'strongly bearish';
  else if (norm <= -0.25) tone = 'bearish';
  else tone = 'mixed';

  const bullPct = (bull + bear) > 0 ? Math.round((bull / (bull + bear)) * 100) : null;
  const kolReach = reach >= 10000; // at least one >10k-follower account in the set
  const velocity = recentCount >= 3 ? 'accelerating' : recentCount >= 1 ? 'live' : 'stale';

  return {
    source: 'x-mentions',
    count: items.length,
    tone,
    bullishPct: bullPct,            // % of directional terms that were bullish
    hype: hype > weightSum ? 'high' : hype > 0 ? 'present' : 'none',
    velocity,                       // accelerating / live / stale
    reachTotal: reach,
    kolReach,                       // true if ≥10k combined/any-single follower reach
    topMention: topMention ? {
      handle: topMention.handle || null,
      followers: Number(topMention.followers) || null,
      url: topMention.url || null,
    } : null,
    // Confidence scales with sample size — 1 tweet is a whisper, 5+ is a read.
    confidence: items.length >= 4 ? 'medium' : 'low',
  };
}

// ── RUNG 2: on-chain / platform sentiment proxy ──────────────────────────────
// No X data at all, but BSR + reply_count + momentum are real market sentiment.
// Input: normalized numbers already computed by the caller.
function analyzeOnchainSentiment({ bsr, replyCount, m5, h1, txs } = {}) {
  const b = Number(bsr);
  const rc = Number(replyCount) || 0;
  const m5n = m5 == null ? null : Number(m5);
  const h1n = h1 == null ? null : Number(h1);
  const txn = Number(txs) || 0;

  // Need SOMETHING real to read — no BSR, no chatter, no momentum → null.
  const hasBsr = Number.isFinite(b) && txn > 0;
  const hasMomentum = m5n != null || h1n != null;
  if (!hasBsr && rc === 0 && !hasMomentum) return null;

  const signals = [];
  let score = 0; // -100..+100 directional

  if (hasBsr) {
    if (b >= 1.5)      { score += 35; signals.push(`buyers dominate (BSR ${b.toFixed(2)})`); }
    else if (b >= 1.1) { score += 15; signals.push(`mild buy pressure (BSR ${b.toFixed(2)})`); }
    else if (b <= 0.6) { score -= 35; signals.push(`heavy sell pressure (BSR ${b.toFixed(2)})`); }
    else if (b < 0.9)  { score -= 15; signals.push(`sellers in control (BSR ${b.toFixed(2)})`); }
    else               { signals.push(`balanced order flow (BSR ${b.toFixed(2)})`); }
  }
  if (m5n != null) {
    if (m5n >= 15)  { score += 20; signals.push(`+${m5n.toFixed(0)}% last 5m`); }
    else if (m5n <= -15) { score -= 20; signals.push(`${m5n.toFixed(0)}% last 5m`); }
  }
  if (h1n != null) {
    if (h1n >= 20)  { score += 15; signals.push(`+${h1n.toFixed(0)}% 1h`); }
    else if (h1n <= -20) { score -= 15; signals.push(`${h1n.toFixed(0)}% 1h`); }
  }
  // Reply count = community chatter volume (pump.fun). Direction-neutral but a
  // real engagement signal; high chatter with positive flow reinforces bullish.
  let chatter = 'quiet';
  if (rc >= 100) chatter = 'very active';
  else if (rc >= 30) chatter = 'active';
  else if (rc >= 10) chatter = 'some';
  if (rc >= 30) signals.push(`${rc} community replies (${chatter})`);

  let tone;
  if (score >= 40) tone = 'bullish';
  else if (score >= 15) tone = 'leaning bullish';
  else if (score <= -40) tone = 'bearish';
  else if (score <= -15) tone = 'leaning bearish';
  else tone = 'neutral';

  return {
    source: 'on-chain',
    tone,
    chatter,        // quiet / some / active / very active
    replyCount: rc,
    signals,        // human-readable factual bullet list
    confidence: (hasBsr && (rc >= 10 || hasMomentum)) ? 'medium' : 'low',
  };
}

// nowFallback avoids a hard Date.now() dependency in environments that stub it
// (and keeps the module import-safe). Callers can always pass opts.now.
function nowFallback() {
  try { return Date.now(); } catch (_) { return 0; }
}

// ── Orchestrator: pick the best available rung, format for the prompt ────────
// token: the enriched token object. Returns { block, meta } or null.
// `block` is a ready-to-embed SENTIMENT string for buildLoreIntelBlock; meta is
// the structured read (useful for tests / logging).
function buildGroundedSentiment(token, opts = {}) {
  if (!token) return null;
  const intel = token.narrativeIntel || {};
  const now = Number(opts.now) || nowFallback();

  // Only a FALLBACK — if real project lore exists, this module stays out of the
  // way (the caller renders the normal LORE INTEL block).
  const hasProjectLore = !!(intel.projectHandle || intel.projectBio ||
    (Array.isArray(intel.projectTweets) && intel.projectTweets.length));
  if (hasProjectLore) return null;

  // RUNG 1 — real mentions (community + CA), even without a project handle.
  const mentions = [].concat(intel.communityMentions || [], intel.caMentions || []);
  const mSent = analyzeMentionSentiment(mentions, { now });
  if (mSent) {
    const parts = [
      `SENTIMENT (grounded — no project lore, but ${mSent.count} real X mention${mSent.count > 1 ? 's' : ''} of this token exist; summarize their tone, do NOT invent a backstory):`,
      `  Tone: ${mSent.tone}${mSent.bullishPct != null ? ` (${mSent.bullishPct}% of directional terms bullish)` : ''}`,
      `  Velocity: ${mSent.velocity}${mSent.hype !== 'none' ? ` · hype markers ${mSent.hype}` : ''}`,
      `  Reach: ${mSent.reachTotal.toLocaleString()} combined followers${mSent.kolReach ? ' · includes a >10k-follower account' : ''}`,
      mSent.topMention && mSent.topMention.handle
        ? `  Loudest voice: @${mSent.topMention.handle}${mSent.topMention.followers ? ` (${mSent.topMention.followers.toLocaleString()}f)` : ''}${mSent.topMention.url ? ` — cite as [link](${mSent.topMention.url})` : ''}`
        : null,
      `  Read confidence: ${mSent.confidence} (${mSent.count} sample${mSent.count > 1 ? 's' : ''}). Treat as social-sentiment signal, NOT confirmed lore. Do not overweight a small sample.`,
    ].filter(Boolean);
    return { block: parts.join('\n'), meta: mSent };
  }

  // RUNG 2 — no X data; read on-chain/platform sentiment proxy.
  const oSent = analyzeOnchainSentiment({
    bsr: opts.bsr, replyCount: token.replyCount, m5: opts.m5, h1: opts.h1, txs: opts.txs,
  });
  if (oSent) {
    const parts = [
      `SENTIMENT (grounded — no X lore found; reading market/on-chain sentiment only. This is order-flow + chatter, NOT a narrative — do NOT invent a story):`,
      `  Market tone: ${oSent.tone}`,
      oSent.signals.length ? `  Signals: ${oSent.signals.join(' · ')}` : null,
      `  Community chatter: ${oSent.chatter}${oSent.replyCount ? ` (${oSent.replyCount} replies)` : ''}`,
      `  Read confidence: ${oSent.confidence}. NARRATIVE must say the story is ticker/symbol mythos only and lean on this sentiment read — never fabricate lore.`,
    ].filter(Boolean);
    return { block: parts.join('\n'), meta: oSent };
  }

  return null;
}

module.exports = {
  analyzeMentionSentiment,
  analyzeOnchainSentiment,
  buildGroundedSentiment,
  // exported for tests
  _internal: { tokenizeCount, recencyWeight, BULLISH_TERMS, BEARISH_TERMS },
};
