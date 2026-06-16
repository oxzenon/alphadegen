/**
 * CONVICTION ENGINE v3 — Degen Trading Framework
 *
 * Scoring built on real strategies used by degen memecoin traders:
 *   1.  Liquidity/MCap health ratio   (0-20)  — can devs rug easily?
 *   2.  Volume velocity & momentum    (0-20)  — is real money flowing in?
 *   3.  Buy pressure quality          (0-15)  — organic community vs. whale/bot?
 *   4.  Golden window age scoring     (0-10)  — are you early enough to matter?
 *   5.  Transaction velocity          (0-10)  — tx/min context-aware activity
 *   6.  Social velocity & presence    (0-15)  — does anyone care?
 *   7.  On-chain security signals     (0-10)  — LP lock, renounce, dev %
 *   8.  Market cap structure          (0-5)   — room to grow vs. already pumped
 *   9.  Whale / holder distribution   (0-5)   — is supply concentrated?
 *
 *  v3 features:
 *    • Momentum delta multiplier on volume score — fed by an optional 30-min snapshot.
 *    • Penalty / red-flag system applied AFTER raw scoring, BEFORE the final cap.
 *
 *  Signature reserves params for future use:
 *    calculateConviction(token, semanticData, snapshot)
 *      - `semanticData` is currently ignored (will feed Category 10 when wired up).
 *      - `snapshot`     drives the volume momentum multiplier.
 */

function normalizeNumber(value) {
  const num = Number(value || 0);
  return Number.isFinite(num) ? num : 0;
}

// eslint-disable-next-line no-unused-vars
function calculateConviction(token, semanticData = null, snapshot = null) {
  const breakdown = {};
  let totalScore = 0;

  // ── Core metric extraction ────────────────────────────────────────────────
  const liquidityUsd   = normalizeNumber(token.liquidityUsd   || token.liquidity?.usd);
  const volume24h      = normalizeNumber(token.volume24h      || token.volume?.h24);
  const buys           = normalizeNumber(token.txns?.h24?.buys   || token.buys);
  const sells          = normalizeNumber(token.txns?.h24?.sells  || token.sells);
  const txCount        = normalizeNumber(token.txCount        || (buys + sells));
  const marketCap      = normalizeNumber(token.marketCap || token.fdv || token.market_cap || token.usd_market_cap);
  const replyCount     = normalizeNumber(token.replyCount || token.reply_count || token._pumpfun?.reply_count || 0);
  const devWalletPct   = normalizeNumber(token.devWalletPercent || token.devPercent || 0);
  const topHolderShare = normalizeNumber(token.whaleAccumulation || token.whalePercent || token.topHolderShare || 0);

  // ── Derived metrics ───────────────────────────────────────────────────────
  const createdAt = token.pairCreatedAt || token.createdAt || token.created_timestamp || 0;
  const ageMinutes = createdAt
    ? Math.max(0, Math.round((Date.now() - createdAt) / 60000))
    : normalizeNumber(token.ageMinutes);

  const buySellRatio     = sells > 0 ? buys / sells : (buys > 0 ? 10 : 0);
  const volumeToLiquidity = liquidityUsd > 0 ? volume24h / liquidityUsd : 0;
  const liquidityToMcap   = marketCap   > 0 ? (liquidityUsd / marketCap) * 100 : 0;
  const avgTxSize        = txCount > 0 ? volume24h / Math.max(1, txCount) : 0;
  const txPerMinute      = ageMinutes > 0 ? txCount / ageMinutes : 0;
  const isGraduated      = !!(token.isGraduated || token._pumpfun?.complete);

  // ── Early gate: tokens with no real trading data don't get a number ──────
  // A "conviction score" computed from 0 txs / $0 vol is noise — it implies
  // certainty we don't have. Surface TOO_NEW instead so the UI shows a
  // neutral pill. Risk badges still compute downstream (a dead token CAN
  // still be high-risk — that's a separate, valid signal).
  const MIN_TXS_FOR_SCORE = 3;
  if (txCount < MIN_TXS_FOR_SCORE) {
    return {
      score: null,
      level: 'TOO_NEW',
      stage: ageMinutes < 10 ? 'SNIPER' : 'NEW_LAUNCH',
      breakdown: {},
      flags: [],
      momentum: { volumeGrowthRate: null, trending: 'unknown' },
      metrics: {
        liquidityUsd,
        volume24h,
        buySellRatio:      Number(buySellRatio.toFixed(2)),
        txCount,
        ageMinutes,
        marketCap,
        volumeToLiquidity: Number(volumeToLiquidity.toFixed(2)),
        liquidityToMcap:   Number(liquidityToMcap.toFixed(1)),
        avgTxSize:         Number(avgTxSize.toFixed(0)),
        txPerMinute:       Number(txPerMinute.toFixed(2)),
        replyCount,
        isGraduated,
        topHolderShare,
        devWalletPct,
        lpLocked,
        contractRenounced,
      },
    };
  }
  const lpLocked         = token.lpLocked === true
                           || token.lpLockStatus === 'locked'
                           || token.lpLockStatus === 'burned';
  const lpPartial        = token.lpLockStatus === 'partial';
  const contractRenounced = !!(token.contractRenounced || token.mintRenounced);

  // ═══════════════════════════════════════════════════════════════════════════
  // 1. LIQUIDITY / MCAP HEALTH RATIO  (0-20)
  //    Critical degen check: healthy projects keep >5% of market cap as LP.
  //    <2% = dev can drain the pool for ~$200 profit on a $10k mcap token.
  //    Graduated pump.fun tokens get max score — they survived the bonding curve.
  // ═══════════════════════════════════════════════════════════════════════════
  if (isGraduated) {
    breakdown.liquidity = 20;
  } else if (liquidityToMcap >= 15 || liquidityUsd >= 150000) {
    breakdown.liquidity = 20;
  } else if (liquidityToMcap >= 8  || liquidityUsd >= 50000) {
    breakdown.liquidity = 15;
  } else if (liquidityToMcap >= 5  || liquidityUsd >= 20000) {
    breakdown.liquidity = 11;
  } else if (liquidityToMcap >= 2  || liquidityUsd >= 8000) {
    breakdown.liquidity = 6;
  } else if (liquidityUsd >= 2000) {
    breakdown.liquidity = 2;
  } else {
    breakdown.liquidity = 0;
  }
  totalScore += breakdown.liquidity;

  // ═══════════════════════════════════════════════════════════════════════════
  // 2. VOLUME VELOCITY & MOMENTUM  (0-20)
  //    Vol/Liq ratio (volumeToLiquidity) = trading intensity relative to pool size.
  //    >1x means the entire pool is being traded every day → very active.
  //    >10x = possible wash trading → rug engine penalizes this separately.
  //    v3: if a 30-min snapshot is provided, apply a momentum delta multiplier.
  // ═══════════════════════════════════════════════════════════════════════════
  let volScore = 0;
  if      (volume24h >= 300000) volScore += 10;
  else if (volume24h >= 100000) volScore += 8;
  else if (volume24h >= 30000)  volScore += 6;
  else if (volume24h >= 8000)   volScore += 4;
  else if (volume24h >= 2000)   volScore += 2;

  if      (volumeToLiquidity >= 4.0) volScore += 10;
  else if (volumeToLiquidity >= 2.0) volScore += 8;
  else if (volumeToLiquidity >= 1.0) volScore += 6;
  else if (volumeToLiquidity >= 0.4) volScore += 3;
  else if (volumeToLiquidity >= 0.1) volScore += 1;

  let volumeGrowthRate = null;
  if (snapshot && Number(snapshot.volume24h) > 0) {
    const prev = Number(snapshot.volume24h);
    volumeGrowthRate = (volume24h - prev) / prev;
    let multiplier = 1;
    if      (volumeGrowthRate >= 2.0)  multiplier = 1.30;
    else if (volumeGrowthRate >= 1.0)  multiplier = 1.15;
    else if (volumeGrowthRate >= 0.3)  multiplier = 1.05;
    else if (volumeGrowthRate < -0.6)  multiplier = 0.50;
    else if (volumeGrowthRate < -0.3)  multiplier = 0.75;
    volScore = volScore * multiplier;
  }

  breakdown.volume = Math.min(20, Math.round(volScore));
  totalScore += breakdown.volume;

  // ═══════════════════════════════════════════════════════════════════════════
  // 3. BUY PRESSURE QUALITY  (0-15)
  //    BSR (buy/sell ratio) tells direction. Average tx size tells QUALITY:
  //    Many small buys (<$200 avg) = organic community accumulation → bullish.
  //    Few massive buys = whale entry or bot → neutral/risky, could dump.
  // ═══════════════════════════════════════════════════════════════════════════
  let bpScore = 0;
  if      (buySellRatio >= 4.0) bpScore += 10;
  else if (buySellRatio >= 2.5) bpScore += 8;
  else if (buySellRatio >= 1.8) bpScore += 6;
  else if (buySellRatio >= 1.3) bpScore += 4;
  else if (buySellRatio >= 1.0) bpScore += 2;

  // Organic quality bonus: small average tx = many individual buyers
  if      (avgTxSize > 0 && avgTxSize < 150  && buySellRatio >= 1.2) bpScore += 5;
  else if (avgTxSize >= 150 && avgTxSize < 600 && buySellRatio >= 1.0) bpScore += 2;
  // Very large average tx (>$2k): single whale — no organic bonus

  breakdown.buyPressure = Math.min(15, bpScore);
  totalScore += breakdown.buyPressure;

  // ═══════════════════════════════════════════════════════════════════════════
  // 4. GOLDEN WINDOW AGE SCORING  (0-10)
  //    Degen opportunity windows — being early is an edge, not a penalty.
  //    The "golden window" is 10-120 min: confirmed real launch, still very early.
  //    Ultra-sniper (<10 min) gets partial credit: high reward but extreme risk.
  //    Old tokens (>24h) need a fresh narrative catalyst to justify entry.
  // ═══════════════════════════════════════════════════════════════════════════
  if (ageMinutes === 0) {
    breakdown.age = 0;
  } else if (ageMinutes < 10) {
    breakdown.age = 5;   // Ultra-sniper: possible rug, possible 100x
  } else if (ageMinutes < 30) {
    breakdown.age = 8;   // Early degen zone: real launch confirmed
  } else if (ageMinutes < 120) {
    breakdown.age = 10;  // Golden window: confirmed + still early
  } else if (ageMinutes < 360) {
    breakdown.age = 7;   // Trend confirmation: lower upside, more certainty
  } else if (ageMinutes < 1440) {
    breakdown.age = 4;   // Hours old: need volume acceleration as catalyst
  } else {
    breakdown.age = 2;   // Day+ old: must have active narrative
  }
  totalScore += breakdown.age;

  // ═══════════════════════════════════════════════════════════════════════════
  // 5. TRANSACTION VELOCITY  (0-10)
  //    Raw tx/minute adjusted for token age — a 10 min old token with 50 txs
  //    is far hotter than a 1 day old token with 50 txs.
  // ═══════════════════════════════════════════════════════════════════════════
  if      (txPerMinute >= 8)   breakdown.activity = 10;
  else if (txPerMinute >= 4)   breakdown.activity = 8;
  else if (txPerMinute >= 1.5) breakdown.activity = 6;
  else if (txPerMinute >= 0.5) breakdown.activity = 4;
  else if (txPerMinute >= 0.1) breakdown.activity = 2;
  else if (txCount >= 20)      breakdown.activity = 1;
  else                         breakdown.activity = 0;
  totalScore += breakdown.activity;

  // ═══════════════════════════════════════════════════════════════════════════
  // 6. SOCIAL VELOCITY & PRESENCE  (0-15)
  //    Social presence at launch time matters. Twitter + Telegram = serious team.
  //    pump.fun reply count signals community engagement before volume.
  //    A token with 200 replies and no Twitter still has traction.
  // ═══════════════════════════════════════════════════════════════════════════
  const hasTwitter     = !!(token.twitter  || token.info?.socials?.find(s => s.type?.toLowerCase().includes('twitter')));
  const hasTelegram    = !!(token.telegram || token.info?.socials?.find(s => s.type?.toLowerCase().includes('telegram')));
  const hasWebsite     = !!(token.website  || token.info?.websites?.[0]);
  const hasDescription = !!(token.description || token.info?.description);
  let socialScore = 0;
  if (hasTwitter)     socialScore += 5;
  if (hasTelegram)    socialScore += 4;
  if (hasWebsite)     socialScore += 3;
  if (hasDescription) socialScore += 1;
  // Community engagement bonus (pump.fun replies = pre-viral signal)
  if      (replyCount >= 200) socialScore += 2;
  else if (replyCount >= 50)  socialScore += 1;

  breakdown.social = Math.min(15, socialScore);
  totalScore += breakdown.social;

  // ═══════════════════════════════════════════════════════════════════════════
  // 7. ON-CHAIN SECURITY SIGNALS  (0-10)
  //    LP locked/burned = dev cannot drain. Contract renounced = no rug function.
  //    Low dev wallet % = no insider supply overhang.
  //    Pump.fun graduation = survived bonding curve = legitimacy signal.
  // ═══════════════════════════════════════════════════════════════════════════
  let secScore = 0;
  if (lpLocked)             secScore += 5;
  else if (lpPartial)       secScore += 2;
  if (contractRenounced)    secScore += 3;
  if      (devWalletPct === 0) secScore += 2; // Unknown: neutral assumption
  else if (devWalletPct < 2)   secScore += 2; // Very low dev share
  else if (devWalletPct < 5)   secScore += 1; // Low dev share
  // >5% dev wallet = no security bonus

  breakdown.security = Math.min(10, secScore);
  totalScore += breakdown.security;

  // ═══════════════════════════════════════════════════════════════════════════
  // 8. MARKET CAP STRUCTURE  (0-5)
  //    Degen sweet spot: $10k–$2M mcap for new launches (most 10x+ potential).
  //    >$10M = mostly priced in unless strong meta continuation.
  //    <$10k = likely dead, unreachable, or honeypot.
  // ═══════════════════════════════════════════════════════════════════════════
  if      (marketCap >= 30000   && marketCap <= 1000000)  breakdown.marketCap = 5;
  else if (marketCap >= 10000   && marketCap <  30000)    breakdown.marketCap = 4;
  else if (marketCap >= 1000000 && marketCap <= 5000000)  breakdown.marketCap = 3;
  else if (marketCap >= 5000000 && marketCap <= 20000000) breakdown.marketCap = 1;
  else                                                     breakdown.marketCap = 0;
  totalScore += breakdown.marketCap;

  // ═══════════════════════════════════════════════════════════════════════════
  // 9. WHALE / HOLDER DISTRIBUTION  (0-5)
  //    Top holder concentration: >30% = whale trap, easy to dump.
  //    Healthy: distributed supply means no single actor can crash the price.
  // ═══════════════════════════════════════════════════════════════════════════
  if      (topHolderShare === 0)   breakdown.whales = 3; // Unknown — neutral
  else if (topHolderShare < 5)     breakdown.whales = 5; // Very distributed
  else if (topHolderShare < 15)    breakdown.whales = 3; // Some concentration
  else if (topHolderShare < 30)    breakdown.whales = 1; // Concerning
  else                             breakdown.whales = 0; // Whale trap
  totalScore += breakdown.whales;

  // ═══════════════════════════════════════════════════════════════════════════
  // PENALTY / RED FLAG SYSTEM  — v3
  //    Applied AFTER raw category scoring, BEFORE the final cap. Penalties can
  //    cap, multiply, or subtract from the running score. Flags are returned to
  //    the UI for badge rendering.
  // ═══════════════════════════════════════════════════════════════════════════
  const redFlags = [];

  // Whale trap: single holder with >30% supply
  if (topHolderShare > 30) {
    totalScore = Math.min(totalScore, 45);
    redFlags.push({ text: 'WHALE TRAP', type: 'red' });
  }

  // Wash trading signal: vol/liq ratio extreme
  if (volumeToLiquidity > 15) {
    totalScore *= 0.85;
    redFlags.push({ text: 'WASH TRADING SIGNAL', type: 'amber' });
  }

  // Unlocked LP with <$5k liquidity = extreme rug risk
  if (!lpLocked && !lpPartial && liquidityUsd > 0 && liquidityUsd < 5000) {
    totalScore = Math.min(totalScore, 30);
    redFlags.push({ text: 'UNPROTECTED POOL', type: 'red' });
  }

  // Dev wallet >5%
  if (devWalletPct > 5) {
    totalScore -= 8;
    redFlags.push({ text: `DEV ${devWalletPct.toFixed(1)}% SUPPLY`, type: 'amber' });
  }

  // ── Final score & level ───────────────────────────────────────────────────
  const score = Math.max(0, Math.min(100, Math.round(totalScore)));

  let level;
  if      (score >= 80) level = 'ULTRA HIGH';
  else if (score >= 65) level = 'HIGH';
  else if (score >= 50) level = 'MODERATE';
  else if (score >= 35) level = 'LOW';
  else                  level = 'VERY LOW';

  // Determine the lifecycle stage for AI context
  let stage;
  if      (ageMinutes === 0)      stage = 'UNKNOWN';
  else if (ageMinutes < 10)       stage = 'SNIPER';
  else if (ageMinutes < 30)       stage = 'EARLY_DEGEN';
  else if (ageMinutes < 120)      stage = 'GOLDEN_WINDOW';
  else if (ageMinutes < 360)      stage = 'TREND_CONFIRMATION';
  else if (ageMinutes < 1440)     stage = 'HOURS_OLD';
  else                            stage = 'DAY_PLUS';

  const trending = volumeGrowthRate == null
    ? 'unknown'
    : volumeGrowthRate >  0.3 ? 'up'
    : volumeGrowthRate < -0.3 ? 'down'
    : 'flat';

  return {
    score,
    level,
    stage,
    breakdown,
    flags: redFlags,
    momentum: {
      volumeGrowthRate: volumeGrowthRate == null ? null : Number(volumeGrowthRate.toFixed(2)),
      trending,
    },
    metrics: {
      liquidityUsd,
      volume24h,
      buySellRatio:      Number(buySellRatio.toFixed(2)),
      txCount,
      ageMinutes,
      marketCap,
      volumeToLiquidity: Number(volumeToLiquidity.toFixed(2)),
      liquidityToMcap:   Number(liquidityToMcap.toFixed(1)),
      avgTxSize:         Number(avgTxSize.toFixed(0)),
      txPerMinute:       Number(txPerMinute.toFixed(2)),
      replyCount,
      isGraduated,
      topHolderShare,
      devWalletPct,
      lpLocked,
      contractRenounced,
    }
  };
}

module.exports = { calculateConviction };
