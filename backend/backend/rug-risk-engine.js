/**
 * RUG RISK ENGINE v2 — Advanced Degen Scam Detection
 *
 * Detects all major memecoin rug/scam patterns used by bad actors:
 *   - Liquidity drain risk (Liq/MCap ratio)
 *   - Honeypot pattern (all buys, zero sells)
 *   - Wash trading / fake volume
 *   - Heavy sell pressure / coordinated dump
 *   - Dev wallet concentration
 *   - No social presence (throwaway scam)
 *   - Abnormal age vs. activity mismatch
 *   - Extremely low market cap for age (dead/ghost token)
 *   - Unlocked / unrenounced contract flags
 *   - pump.fun: not graduated after hours (fading)
 */

function analyzeRugRisk(token) {
  const flags    = [];
  const warnings = [];
  let riskScore  = 0; // 0-100, higher = more dangerous

  // ── Data availability gate ────────────────────────────────────────────────
  // Pre-graduation pump.fun bonding-curve tokens trade off-DEX. DexScreener
  // doesn't index them for 10-30 minutes after launch, which means liq=$0,
  // BSR=0, vol=$0. Without this gate the engine slapped EXTREME (rug=100/100)
  // on every fresh pump.fun token because of MICRO_LIQUIDITY + HONEYPOT_PATTERN
  // false positives — and the Telegram scanner rejected them all.
  // When DEX data is absent we run a REDUCED set of checks: only the
  // pump.fun-native signals (age, replies, socials, dev wallet, isGraduated).
  // The on-chain (DEX-derived) signals are returned as UNKNOWN instead of MAX.
  const hasDexData    = !!(token.hasDexData || token._hasDexData || token.raw?._hasDexData
                          || (token.txns && (token.txns.h24 || token.txns.h6 || token.txns.h1))
                          || Number(token.liquidityUsd || token.liquidity?.usd || 0) > 0);
  const liquidityUsd  = Number(token.liquidityUsd   || token.liquidity?.usd || 0);
  const volume24h     = Number(token.volume24h       || token.volume?.h24   || 0);
  const buys          = Number(token.txns?.h24?.buys  || token.buys  || 0);
  const sells         = Number(token.txns?.h24?.sells || token.sells || 0);
  const totalTxs      = buys + sells;
  const sellRatio     = totalTxs > 0 ? sells / totalTxs : 0;
  const buySellRatio  = sells > 0 ? buys / sells : (buys > 0 ? 99 : 0);
  const createdAt     = token.pairCreatedAt || token.createdAt || token.created_timestamp || 0;
  const ageMinutes    = createdAt ? Math.max(0, Math.round((Date.now() - createdAt) / 60000)) : 0;
  const marketCap     = Number(token.fdv || token.marketCap || token.market_cap || token.usd_market_cap || 0);
  const volToLiq      = liquidityUsd > 0 ? volume24h / liquidityUsd : 0;
  const liqToMcap     = marketCap    > 0 ? (liquidityUsd / marketCap) * 100 : 0;
  const avgTxSize     = totalTxs     > 0 ? volume24h / Math.max(1, totalTxs) : 0;
  const txPerMinute   = ageMinutes   > 0 ? totalTxs / ageMinutes : 0;
  const devWalletPct  = Number(token.devWalletPercent || token.devPercent || 0);
  const topHolderPct  = Number(token.whaleAccumulation || token.whalePercent || token.topHolderShare || 0);
  const replyCount    = Number(token.replyCount || token.reply_count || token._pumpfun?.reply_count || 0);
  const isGraduated   = !!(token.isGraduated || token._pumpfun?.complete);
  const lpLocked      = token.lpLocked === true || token.lpLockStatus === 'locked' || token.lpLockStatus === 'burned';
  const contractRenounced = !!(token.contractRenounced || token.mintRenounced);

  // ═══════════════════════════════════════════════════════════════════════════
  // 1. LIQUIDITY DRAIN RISK — Liq/MCap ratio
  //    The most actionable rug signal: if the LP is tiny relative to market cap,
  //    devs can pull the rug for almost no cost to them but total loss for buyers.
  // ═══════════════════════════════════════════════════════════════════════════
  if (!hasDexData) {
    // No DEX index yet — we genuinely don't know the LP depth. Flag it as
    // "data missing" but DON'T penalize (a $0 liquidity reading is the API
    // saying "I don't know" for pre-grad pump.fun tokens, not "the pool is empty").
    flags.push('DEX_DATA_UNAVAILABLE');
    warnings.push('DEX has not indexed this pair yet — liquidity/BSR/volume are UNKNOWN, not zero');
  } else if (liquidityUsd < 500) {
    flags.push('MICRO_LIQUIDITY');
    warnings.push('Liquidity under $500 — instant rug territory, do not trade');
    riskScore += 50;
  } else if (liquidityUsd < 2000) {
    flags.push('EXTREMELY_LOW_LIQUIDITY');
    warnings.push('Liquidity under $2k — extreme rug risk, very easy to drain');
    riskScore += 35;
  } else if (liquidityUsd < 8000) {
    flags.push('LOW_LIQUIDITY');
    warnings.push('Low liquidity — rug is cheap to execute');
    riskScore += 20;
  } else if (liquidityUsd < 25000) {
    flags.push('MODERATE_LIQUIDITY');
    warnings.push('Moderate liquidity — monitor LP closely');
    riskScore += 8;
  }

  // Liquidity-to-MCap ratio check (the key degen health metric)
  // Gated on hasDexData: pre-grad tokens have liq=$0 by API quirk, not by truth.
  if (hasDexData && marketCap > 0 && liqToMcap < 1 && liquidityUsd < 20000) {
    flags.push('DANGER_LOW_LIQ_MCAP_RATIO');
    warnings.push(`Liq/MCap only ${liqToMcap.toFixed(1)}% — pool is tiny vs. market cap, easy rug`);
    riskScore += 25;
  } else if (hasDexData && marketCap > 0 && liqToMcap < 3 && liquidityUsd < 50000) {
    flags.push('LOW_LIQ_MCAP_RATIO');
    warnings.push(`Liq/MCap is ${liqToMcap.toFixed(1)}% — liquidity thin relative to market cap`);
    riskScore += 10;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 2. HONEYPOT PATTERN DETECTION
  //    Honeypots let you buy but block sells (via tax, blacklist, or code trap).
  //    Signal: many buys + zero/near-zero sells over meaningful time period.
  //    Requires DEX-indexed txn counts — synthetic txns from pump.fun reply_count
  //    would trip every false positive.
  // ═══════════════════════════════════════════════════════════════════════════
  if (hasDexData) {
    if (buys >= 10 && sells === 0 && ageMinutes > 15) {
      flags.push('HONEYPOT_PATTERN');
      warnings.push('All buys, zero sells detected — strong honeypot indicator, cannot exit');
      riskScore += 40;
    } else if (buys >= 5 && sells <= 1 && ageMinutes > 30) {
      flags.push('POSSIBLE_HONEYPOT');
      warnings.push('Near-zero sell activity — possible sell restriction, verify on DexScreener');
      riskScore += 25;
    } else if (buySellRatio > 20 && totalTxs > 20 && ageMinutes > 60) {
      flags.push('EXTREME_BUY_SKEW');
      warnings.push('Extreme buy skew — very unusual, verify sells are actually possible');
      riskScore += 15;
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 3. WASH TRADING / FAKE VOLUME DETECTION
  //    Wash trading = inflated volume with few real traders to fake momentum.
  //    Signal: huge volume BUT tiny transaction count relative to that volume.
  //    Also: vol/liq > 15x is almost always manipulated.
  // ═══════════════════════════════════════════════════════════════════════════
  if (hasDexData) {
    if (volToLiq > 20 && totalTxs < 50) {
      flags.push('WASH_TRADING_HIGH_CONFIDENCE');
      warnings.push('Extremely high volume-to-liquidity with low tx count — wash trading likely');
      riskScore += 30;
    } else if (volToLiq > 12 && totalTxs < 100) {
      flags.push('SUSPICIOUS_VOLUME_SPIKE');
      warnings.push('Abnormal volume spike relative to liquidity — possible manipulation');
      riskScore += 18;
    } else if (volToLiq > 8) {
      flags.push('HIGH_VOLUME_VOLATILITY');
      warnings.push('Very high trading intensity — monitor for wash trading');
      riskScore += 8;
    }

    // Average tx size outlier: $10k+ avg = one whale doing all the volume
    if (avgTxSize > 10000 && totalTxs < 20) {
      flags.push('SINGLE_WHALE_VOLUME');
      warnings.push('Volume dominated by very large single transactions — not organic');
      riskScore += 15;
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 4. SELL PRESSURE / COORDINATED DUMP
  //    High sell ratio = bag holders trying to exit. >75% sells = dump in progress.
  // ═══════════════════════════════════════════════════════════════════════════
  if (hasDexData) {
    if (sellRatio > 0.80 && totalTxs > 10) {
      flags.push('MASS_SELL_DUMP');
      warnings.push('80%+ of transactions are sells — coordinated dump in progress');
      riskScore += 30;
    } else if (sellRatio > 0.70 && totalTxs > 10) {
      flags.push('HEAVY_SELL_PRESSURE');
      warnings.push('Heavy sell pressure — potential distribution/dump phase');
      riskScore += 20;
    } else if (sellRatio > 0.60 && totalTxs > 10) {
      flags.push('ELEVATED_SELL_PRESSURE');
      warnings.push('More sellers than buyers — exercise caution');
      riskScore += 10;
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 5. TOKEN AGE RISK
  //    Brand new tokens have no track record — extreme caution warranted.
  // ═══════════════════════════════════════════════════════════════════════════
  if (ageMinutes > 0 && ageMinutes < 5) {
    flags.push('BRAND_NEW_TOKEN');
    warnings.push('Token created < 5 minutes ago — verify legitimacy before entry');
    riskScore += 20;
  } else if (ageMinutes < 20) {
    flags.push('VERY_FRESH_TOKEN');
    warnings.push('Very new token — high risk, sniper territory only');
    riskScore += 10;
  } else if (ageMinutes < 60) {
    flags.push('FRESH_TOKEN');
    warnings.push('Fresh token — monitor for rug/dump signs');
    riskScore += 5;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 6. SOCIAL PRESENCE / THROWAWAY SCAM DETECTION
  //    Zero socials at launch = almost certainly a throwaway pump-and-dump.
  //    Legitimate projects have at least a Telegram or Twitter from day 1.
  // ═══════════════════════════════════════════════════════════════════════════
  const hasTwitter  = !!(token.twitter  || token.info?.socials?.find(s => s.type?.toLowerCase().includes('twitter')));
  const hasTelegram = !!(token.telegram || token.info?.socials?.find(s => s.type?.toLowerCase().includes('telegram')));
  const hasWebsite  = !!(token.website  || token.info?.websites?.[0]);
  const socialCount = [hasTwitter, hasTelegram, hasWebsite].filter(Boolean).length;

  if (socialCount === 0 && ageMinutes > 10) {
    flags.push('NO_SOCIAL_PRESENCE');
    warnings.push('Zero socials or website — throwaway scam token, high probability of rug');
    riskScore += 30;
  } else if (socialCount === 1) {
    flags.push('MINIMAL_SOCIAL_PRESENCE');
    warnings.push('Only 1 social channel — very limited community, higher exit risk');
    riskScore += 12;
  } else if (socialCount === 2) {
    flags.push('LIMITED_SOCIAL_PRESENCE');
    warnings.push('2 social channels — basic presence, verify authenticity');
    riskScore += 4;
  }

  // Engagement-to-age mismatch: very old token with near-zero engagement
  if (ageMinutes > 120 && replyCount < 3 && socialCount < 2) {
    flags.push('DEAD_COMMUNITY');
    warnings.push('Token is old but has virtually no community — likely dead or abandoned');
    riskScore += 15;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 7. VOLUME / ACTIVITY ANOMALIES
  //    Low volume for an old token = dead. High age + low tx count = ghost token.
  //    Gated on hasDexData — pre-grad tokens trade on the bonding curve, not the
  //    DEX, so their DexScreener vol = $0 is "not indexed" not "dead".
  // ═══════════════════════════════════════════════════════════════════════════
  if (hasDexData) {
    if (volume24h < 300 && ageMinutes > 30) {
      flags.push('VIRTUALLY_ZERO_VOLUME');
      warnings.push('Almost zero trading volume — token is dead or illiquid');
      riskScore += 20;
    } else if (volume24h < 1500 && ageMinutes > 60) {
      flags.push('VERY_LOW_VOLUME');
      warnings.push('Very low trading volume for token age');
      riskScore += 10;
    }

    if (totalTxs < 5 && ageMinutes > 60) {
      flags.push('GHOST_TOKEN');
      warnings.push('Fewer than 5 transactions after 1 hour — possible ghost/abandoned token');
      riskScore += 20;
    } else if (totalTxs < 15 && ageMinutes > 30) {
      flags.push('VERY_LOW_ACTIVITY');
      warnings.push('Very low transaction count — limited real interest');
      riskScore += 10;
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 8. DEV WALLET / HOLDER CONCENTRATION RISK
  //    Large dev/insider wallet = supply overhang that can crash price at any time.
  // ═══════════════════════════════════════════════════════════════════════════
  if (devWalletPct > 20) {
    flags.push('MASSIVE_DEV_WALLET');
    warnings.push(`Dev/insider wallet holds ${devWalletPct.toFixed(1)}% of supply — extreme dump risk`);
    riskScore += 30;
  } else if (devWalletPct > 10) {
    flags.push('LARGE_DEV_WALLET');
    warnings.push(`Dev wallet holds ${devWalletPct.toFixed(1)}% — significant sell pressure risk`);
    riskScore += 18;
  } else if (devWalletPct > 5) {
    flags.push('ELEVATED_DEV_WALLET');
    warnings.push(`Dev wallet holds ${devWalletPct.toFixed(1)}% — monitor for dev exits`);
    riskScore += 8;
  }

  if (topHolderPct > 40) {
    flags.push('EXTREME_WHALE_CONCENTRATION');
    warnings.push(`Top holders control ${topHolderPct.toFixed(1)}% — one whale can crash this`);
    riskScore += 25;
  } else if (topHolderPct > 25) {
    flags.push('HIGH_WHALE_CONCENTRATION');
    warnings.push(`Top holders control ${topHolderPct.toFixed(1)}% — concentrated supply risk`);
    riskScore += 12;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 9. ON-CHAIN SECURITY FLAGS
  //    No LP lock = devs can pull liquidity at any moment (most common rug).
  //    No contract renounce = devs can mint/blacklist/modify at any time.
  // ═══════════════════════════════════════════════════════════════════════════
  // LP-lock penalty only applies when we actually know the LP state. Pre-grad
  // pump.fun bonding-curve LP is automatically locked by the curve contract;
  // penalizing this is incorrect.
  if (hasDexData && !lpLocked && !isGraduated && liquidityUsd < 50000) {
    flags.push('LP_NOT_LOCKED');
    warnings.push('Liquidity is not locked — devs can pull the pool at any time');
    riskScore += 15;
  }
  if (!contractRenounced && token.lpLockStatus !== undefined) {
    flags.push('CONTRACT_NOT_RENOUNCED');
    warnings.push('Contract ownership not renounced — admin can modify token parameters');
    riskScore += 8;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 10. PUMP.FUN SPECIFIC — FADING / NOT GRADUATED
  //     A pump.fun token older than 3h that hasn't graduated the bonding curve
  //     is almost certainly fading — the community lost interest.
  // ═══════════════════════════════════════════════════════════════════════════
  if (!isGraduated && ageMinutes > 180 && marketCap < 50000) {
    flags.push('PUMPFUN_FADING');
    warnings.push('Pump.fun token failed to graduate bonding curve — likely abandoned');
    riskScore += 18;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 11. MARKET CAP DANGER ZONES
  // ═══════════════════════════════════════════════════════════════════════════
  if (marketCap < 3000 && ageMinutes > 60) {
    flags.push('MICRO_DEAD_MCAP');
    warnings.push('Micro market cap for token age — likely a failed or abandoned launch');
    riskScore += 15;
  }

  // ── Risk level classification ─────────────────────────────────────────────
  const finalScore = Math.min(100, Math.round(riskScore));

  let riskLevel;
  if      (finalScore >= 75) riskLevel = 'EXTREME';
  else if (finalScore >= 55) riskLevel = 'HIGH';
  else if (finalScore >= 35) riskLevel = 'MEDIUM';
  else if (finalScore >= 15) riskLevel = 'LOW';
  else                       riskLevel = 'MINIMAL';

  return {
    riskLevel,
    riskScore: finalScore,
    flags,
    warnings,
    recommendation: getRecommendation(riskLevel, finalScore, flags)
  };
}

function getRecommendation(riskLevel, score, flags) {
  const hasHoneypot  = flags.includes('HONEYPOT_PATTERN') || flags.includes('POSSIBLE_HONEYPOT');
  const hasWash      = flags.includes('WASH_TRADING_HIGH_CONFIDENCE');
  const hasDump      = flags.includes('MASS_SELL_DUMP');
  const hasNoSocials = flags.includes('NO_SOCIAL_PRESENCE');
  const hasMicroLiq  = flags.includes('MICRO_LIQUIDITY') || flags.includes('EXTREMELY_LOW_LIQUIDITY');

  if (hasHoneypot)  return 'DO NOT TRADE — Honeypot detected. You will be unable to sell.';
  if (hasWash)      return 'AVOID — Wash trading / fake volume detected. Price is manipulated.';
  if (hasDump)      return 'AVOID — Active dump in progress. Exit or do not enter.';
  if (hasMicroLiq && hasNoSocials) return 'AVOID — Throwaway scam token. Zero legitimate signals.';

  if (score >= 75) return 'AVOID — Extreme risk. Do not trade. Multiple critical red flags detected.';
  if (score >= 55) return 'HIGH RISK — Only micro position (<0.5% portfolio) with instant stop-loss if LP drops.';
  if (score >= 35) return 'MEDIUM RISK — Small position only. Set alerts on liquidity and monitor sell pressure.';
  if (score >= 15) return 'LOW RISK — Reasonable entry for a degen play. Still set stop-loss and monitor.';
  return 'MINIMAL RISK — Cleanest signal available. Standard degen position sizing applies.';
}

module.exports = { analyzeRugRisk };
