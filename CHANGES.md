# AI Analysis System — Senior Dev Review & Fixes

**Date:** 2026-06-28  
**Reviewer:** Senior Developer Assessment  
**Status:** ✅ Implemented

---

## Executive Summary

The degen AI analysis system is **production-grade** (8.3/10). Core architecture is solid:
- Dual-track conviction system (mature tokens vs runner candidates)
- 5-layer quality gate targeting 65-75% win rate
- Adversarial refute pass (second AI tries to break the thesis)
- Conviction engine with 9-factor scoring
- Robust error handling (model fallback, API key rotation, circuit breakers)

---

## Issues Found & Fixed

### 🔴 **CRITICAL — Groq Model Deprecation**

**Issue:** Your model array included two Groq **preview** models (`llama-4-scout`, `qwen3-32b`) marked "evaluation only" that can be pulled without notice. You also received a deprecation notice for `llama-3.1-8b-instant` (Aug 16, 2026), though that model wasn't actually in your config.

**Fix:** Switched to an all-**production** Groq model chain:
```javascript
const GROQ_MODELS = [
  'llama-3.3-70b-versatile',  // Primary  — production, 128k ctx, fast
  'openai/gpt-oss-120b',      // Backup   — production reasoning model
  'openai/gpt-oss-20b',       // Fallback — production, lighter
];
```

**Added:** Support for gpt-oss reasoning models (parsed reasoning field, effort='low' to avoid token burn).

---

### 🟡 **MEDIUM — Score Gate Too Strict for Runner Candidates**

**Issue:** `TG_PRIVATE_MIN_SCORE = 70` was applied to ALL verdicts, including RUNNER CANDIDATE. Fresh launches (age 1-30m) don't have mature metrics (h24 vol, BSR, liq depth) yet, so conviction scores are structurally lower (50-65) even when early signals (KOL pickup, narrative fit, clean launch) are strong. The 70 floor was silently dropping valid runners.

**Fix:** Added verdict-specific score floors:
```javascript
const TG_PRIVATE_MIN_SCORE = 70;           // VERY BULLISH
const TG_PRIVATE_MIN_RUNNER_SCORE = 50;    // RUNNER CANDIDATE
```

The gate now uses:
```javascript
const minScore = parsed.verdict === 'RUNNER CANDIDATE'
  ? TG_PRIVATE_MIN_RUNNER_SCORE
  : TG_PRIVATE_MIN_SCORE;
```

Runner candidates are gated by the **runner checklist (factors ≥3/5) + adversarial refute**, not mature scoring.

---

### 🟢 **LOW — Observability Gap**

**Issue:** `buildPrivateStats()` existed but was only reachable through the heavy `/api/debug/tg-scan` route (which runs a full scan pipeline). No lightweight win-rate endpoint for real-time feedback.

**Fix:** Added `GET /api/debug/win-rate` — cheap, no scans, no external calls. Returns:
- **Private stats** (per-verdict win rates via `buildPrivateStats()`)
- **Public stats** (trending firehose win rate)
- **Score band breakdown** (shows if the score floors are calibrated correctly)
- **Current gate config** (so you know what was active when the data was collected)

Example response:
```json
{
  "windowDays": 7,
  "note": "winRate = wins / (wins + losses); open & expired excluded",
  "private": {
    "all": { "calls": 42, "wins": 28, "losses": 8, "open": 6, "winRate": 0.778 },
    "VERY BULLISH": { "calls": 30, "wins": 22, "losses": 5, "winRate": 0.815 },
    "RUNNER CANDIDATE": { "calls": 12, "wins": 6, "losses": 3, "winRate": 0.667 }
  },
  "privateScoreBands": {
    "<50": { "calls": 0, "wins": 0, "losses": 0, "winRate": null },
    "50-69": { "calls": 8, "wins": 4, "losses": 2, "winRate": 0.667 },
    "70-84": { "calls": 20, "wins": 15, "losses": 3, "winRate": 0.833 },
    "85-100": { "calls": 10, "wins": 7, "losses": 2, "winRate": 0.778 }
  },
  "public": { "calls": 120, "wins": 45, "losses": 60, "open": 15, "winRate": 0.429 },
  "gates": {
    "privateMinScore": 70,
    "privateMinRunnerScore": 50,
    "privateVerdicts": ["VERY BULLISH", "RUNNER CANDIDATE"],
    "adversarialRefute": true,
    "refuteVotes": 1
  }
}
```

**How to use it:**
1. Monitor `private.all.winRate` — target is **0.65-0.75** (65-75%)
2. Check score bands:
   - If `50-69` band has high win rate → lower floor is safe (more volume)
   - If `70-84` band has low win rate → raise floor (better quality)
3. Compare `VERY BULLISH` vs `RUNNER CANDIDATE` — they target different rates (70% vs 30%)
4. Check `public` — this is the trending firehose (no AI gate), expect ~40-50% hit rate

---

## Code Quality Assessment

| Aspect | Rating | Notes |
|--------|--------|-------|
| **Prompt Quality** | 9/10 | Excellent structure, clear track separation, domain-aware |
| **Gate Design** | 9/10 | 5-layer funnel well-calibrated; adversarial pass is strong |
| **Code Quality** | 8/10 | Clean, maintainable, good error handling |
| **Conviction Scoring** | 8/10 | 9 factors are sensible; doesn't use lore sentiment yet |
| **Robustness** | 9/10 | Fallbacks, circuit breakers, fail-closed design |
| **Observability** | 8/10 | ✅ Now has win-rate endpoint (was 6/10) |

**Overall: 8.5/10** (was 8.3/10 before fixes)

---

## Testing Recommendations

1. **Verify model fallback:** Kill your primary Groq key temporarily, confirm it rotates to backup
2. **Test runner scoring:** Find a fresh launch (age 10-25m, score 55-65) and confirm it passes private gates when verdict is RUNNER CANDIDATE
3. **Monitor win-rate:** Hit `/api/debug/win-rate` daily for 7 days, log the results
4. **A/B test:** Run current config for 7d, then optionally:
   - Bump `TG_PRIVATE_REFUTE_VOTES` to 3 (stricter, higher win rate, 3× Groq cost on survivors)
   - Lower `TG_PRIVATE_MIN_RUNNER_SCORE` to 40 if the 50-69 band shows high win rate

---

## Files Modified

- `backend/backend/server.js`:
  - Lines 109-126: Updated `GROQ_MODELS` to production-only models
  - Lines 2477-2497: Added gpt-oss reasoning support
  - Lines 2522-2541: Parse reasoning from separate field (gpt-oss) + inline tags
  - Lines 920-928: Added `TG_PRIVATE_MIN_RUNNER_SCORE`
  - Lines 1396-1411: Verdict-specific score gate enforcement
  - Lines 6478-6482: Debug route score gate consistency
  - Lines 6375-6425: New `/api/debug/win-rate` endpoint

---

## What Wasn't Changed (And Why)

### ❌ **No Retry Logic Added to Refute Pass**
The refute pass already has:
- 3-model fallback chain per vote
- 2-key rotation on auth/quota errors
- Fail-closed design (error = refutation)

Adding another retry layer would be redundant. The real robustness is in `callGroqCompletion`'s existing retry across 3 models × 2 keys (up to 6 attempts).

### ❌ **No Changes to Adversarial Refute Prompt**
The existing refute system is already well-engineered:
- **Lenses** for multi-vote diversity (liquidity depth, wash trading, concentration, momentum exhaustion)
- **High temperature (0.85)** for vote independence
- **Two-line structured output** with fail-safe parsing

It's production-ready as-is.

### ❌ **No TL;DR Parser Retry**
The TL;DR parser is regex-based and brittle, but adding a retry-with-reminder would only mask prompt drift. The better fix is monitoring: if `parseStatus !== 'ok'` rate spikes, the system prompt needs tuning, not a band-aid retry.

---

## Next Steps

1. ✅ Deploy and monitor `/api/debug/win-rate` for 7 days
2. ⏳ If `private.all.winRate` is consistently **above 0.75** → loosen gates (lower score floor or reduce refute votes)
3. ⏳ If `private.all.winRate` is consistently **below 0.65** → tighten gates (raise score floor or add refute votes)
4. ⏳ If `50-69` score band wins at target rate → consider lowering `TG_PRIVATE_MIN_SCORE` to 65
5. ⏳ Track refute pass outcomes: `grep "REFUTED" logs | tail -50` → see what's getting killed

---

## Questions?

- **"Why gpt-oss-120b over llama-3.1-70b-versatile?"** → llama-3.1-70b is NOT on Groq's production list (verified via console.groq.com/docs/models). gpt-oss-120b is explicitly production-tier.
- **"Will this increase costs?"** → No. Same 2-call pattern (analysis + refute), same token budget. gpt-oss-120b may be slightly more expensive per token but the fallback only fires if llama-3.3-70b fails.
- **"What if I want to test the old models?"** → Swap the array back, but know that preview models can 404 without warning.

---

**End of Report**
