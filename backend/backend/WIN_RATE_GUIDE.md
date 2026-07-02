# Win Rate Monitoring Guide

## Quick Start

Hit the endpoint:
```bash
curl http://localhost:3000/api/debug/win-rate
```

No auth required. No query params. Returns JSON.

---

## What It Shows

### 1. **Private Stream Stats (AI-Gated Calls)**

Target: **65-75% win rate**

```json
"private": {
  "all": {
    "calls": 42,
    "wins": 28,
    "losses": 8,
    "open": 6,
    "expired": 0,
    "winRate": 0.778
  },
  "VERY BULLISH": { ... },
  "RUNNER CANDIDATE": { ... }
}
```

- `winRate = wins / (wins + losses)` — open & expired excluded
- `VERY BULLISH` targets **~70%** (mature tokens, 2x target)
- `RUNNER CANDIDATE` targets **~30%** (fresh launches, 3-5x target, lottery sizing)

### 2. **Score Band Breakdown**

Shows if your score floors are calibrated correctly:

```json
"privateScoreBands": {
  "<50": { "calls": 0, "wins": 0, "losses": 0, "winRate": null },
  "50-69": { "calls": 8, "wins": 5, "losses": 2, "winRate": 0.714 },
  "70-84": { "calls": 20, "wins": 15, "losses": 3, "winRate": 0.833 },
  "85-100": { "calls": 10, "wins": 7, "losses": 2, "winRate": 0.778 }
}
```

**How to read it:**
- If `50-69` band has **high win rate** (>0.70) → your `TG_PRIVATE_MIN_RUNNER_SCORE = 50` is too conservative; you're leaving good runners on the table
- If `70-84` band has **low win rate** (<0.65) → your `TG_PRIVATE_MIN_SCORE = 70` is too aggressive; raise it to 75 or 80
- If `85-100` band dominates → you're being too picky; lower the floors for more volume

### 3. **Public Stream Stats (Trending Firehose)**

No AI gate — these are pump.fun trending tokens posted raw:

```json
"public": {
  "calls": 120,
  "wins": 45,
  "losses": 60,
  "open": 15,
  "expired": 0,
  "winRate": 0.429
}
```

Target: **40-50%** (trending = momentum confirmed, but no thesis)

### 4. **Current Gate Config**

Shows what gates were active when this data was collected:

```json
"gates": {
  "privateMinScore": 70,
  "privateMinRunnerScore": 50,
  "privateVerdicts": ["VERY BULLISH", "RUNNER CANDIDATE"],
  "adversarialRefute": true,
  "refuteVotes": 1
}
```

---

## Tuning the Gates

### Problem: Win Rate Too High (>75%)

**You're leaving alpha on the table.** Loosen the gates:

1. **Lower score floors:**
   ```javascript
   const TG_PRIVATE_MIN_SCORE = 65;         // was 70
   const TG_PRIVATE_MIN_RUNNER_SCORE = 45;  // was 50
   ```

2. **Disable adversarial refute** (test for 3 days):
   ```javascript
   const TG_PRIVATE_ADVERSARIAL = false;
   ```

3. **Allow BULLISH verdict** (adds volume, drops win rate ~5-8%):
   ```javascript
   const TG_PRIVATE_VERDICTS = new Set(['VERY BULLISH', 'BULLISH', 'RUNNER CANDIDATE']);
   const TG_PRIVATE_MIN_SCORE = 60;  // BULLISH needs lower floor
   ```

### Problem: Win Rate Too Low (<65%)

**You're posting losers.** Tighten the gates:

1. **Raise score floors:**
   ```javascript
   const TG_PRIVATE_MIN_SCORE = 75;         // was 70
   const TG_PRIVATE_MIN_RUNNER_SCORE = 55;  // was 50
   ```

2. **Add refute votes** (3-vote majority, 3× Groq cost):
   ```javascript
   const TG_PRIVATE_REFUTE_VOTES = 3;  // was 1
   ```

3. **Drop RUNNER CANDIDATE** (test for 3 days):
   ```javascript
   const TG_PRIVATE_VERDICTS = new Set(['VERY BULLISH']);
   ```

### Problem: Not Enough Calls (<5/day)

Gates are too tight. Try:
1. Lower `TG_PRIVATE_MIN_SCORE` to 65
2. Lower `TG_PRIVATE_MIN_RUNNER_SCORE` to 40
3. Raise `TG_PRIVATE_DAILY_CAP` to 12 (was 8)
4. Set `TG_PRIVATE_REQUIRE_POST_GRAD = false` (allows pre-grad bonding curve tokens)

---

## Daily Monitoring Script

```bash
#!/bin/bash
# Save as: monitor-win-rate.sh
# Run: ./monitor-win-rate.sh

DATE=$(date +%Y-%m-%d)
curl -s http://localhost:3000/api/debug/win-rate \
  | jq '{
      date: "'$DATE'",
      privateWinRate: .private.all.winRate,
      privateCalls: .private.all.calls,
      privateWins: .private.all.wins,
      privateLosses: .private.all.losses,
      veryBullishWinRate: .private["VERY BULLISH"].winRate,
      runnerWinRate: .private["RUNNER CANDIDATE"].winRate,
      publicWinRate: .public.winRate,
      band50_69: .privateScoreBands["50-69"].winRate,
      band70_84: .privateScoreBands["70-84"].winRate
    }' \
  >> win-rate-log.jsonl

echo "✅ Logged to win-rate-log.jsonl"
```

Run daily, then:
```bash
cat win-rate-log.jsonl | jq -s 'map(.privateWinRate) | add / length'
# → Shows 7-day average private win rate
```

---

## When to Act

| Metric | Target | Action If... |
|--------|--------|-------------|
| `private.all.winRate` | 0.65-0.75 | <0.65 → tighten gates<br>>0.75 → loosen gates |
| `private["VERY BULLISH"].winRate` | 0.70+ | <0.65 → raise `MIN_SCORE` |
| `private["RUNNER CANDIDATE"].winRate` | 0.30+ | <0.25 → raise `MIN_RUNNER_SCORE`<br>>0.40 → lower floor |
| `public.winRate` | 0.40-0.50 | <0.35 → trending algo broken<br>>0.55 → tighten trending gate (raise liq floor) |
| `privateScoreBands["50-69"].winRate` | — | >0.70 → lower `MIN_RUNNER_SCORE` to 45 |
| `privateScoreBands["70-84"].winRate` | — | <0.60 → raise `MIN_SCORE` to 75 |

---

## Example: 7-Day Tuning Cycle

**Day 1-3:** Monitor baseline
```bash
./monitor-win-rate.sh  # Run daily
```

**Day 4:** Check avg win rate
```bash
cat win-rate-log.jsonl | jq -s 'map(.privateWinRate) | add / length'
# → 0.82 (too high, leaving alpha on table)
```

**Day 4:** Lower score floors
```javascript
// backend/backend/server.js
const TG_PRIVATE_MIN_SCORE = 65;         // was 70
const TG_PRIVATE_MIN_RUNNER_SCORE = 45;  // was 50
```

**Day 5-7:** Monitor new baseline
```bash
./monitor-win-rate.sh
```

**Day 8:** Check new avg
```bash
tail -4 win-rate-log.jsonl | jq -s 'map(.privateWinRate) | add / length'
# → 0.71 (target hit ✅)
```

---

## Advanced: Score Distribution Analysis

See what score range your winners cluster in:

```bash
# Requires sqlite3 + the Postgres schema migrated to SQLite
sqlite3 storage/calls.db <<EOF
SELECT 
  CASE 
    WHEN score < 50 THEN '<50'
    WHEN score < 70 THEN '50-69'
    WHEN score < 85 THEN '70-84'
    ELSE '85-100'
  END AS band,
  COUNT(*) AS calls,
  SUM(CASE WHEN outcome = 'WIN' THEN 1 ELSE 0 END) AS wins,
  ROUND(
    100.0 * SUM(CASE WHEN outcome = 'WIN' THEN 1 ELSE 0 END) 
    / NULLIF(COUNT(*), 0)
  , 1) AS win_pct
FROM calls
WHERE source = 'tg-private'
  AND ts > strftime('%s', 'now', '-7 days') * 1000
  AND outcome IN ('WIN', 'LOSS')
GROUP BY band
ORDER BY band;
EOF
```

Output:
```
band      calls  wins  win_pct
--------  -----  ----  -------
50-69     8      5     62.5
70-84     20     15    75.0
85-100    10     7     70.0
```

This tells you the **sweet spot** — if 70-84 has the best win rate, keep `MIN_SCORE = 70`.

---

## FAQs

**Q: Why is `public.winRate` so low (0.43)?**  
A: Public is the **trending firehose** — no AI gate, just pump.fun momentum rank. 40-50% is expected. The private channel (AI-gated) should be 65-75%.

**Q: Why does RUNNER CANDIDATE have lower win rate?**  
A: It's **lottery sizing** (0.25-0.5% positions) with a **3-5x target** instead of 2x. Win rate of 30-40% with asymmetric upside is +EV at small size. They're NOT graded on the 70% bar.

**Q: What if I have zero calls in a band?**  
A: Not enough data yet. Run for 14 days to get statistical significance.

**Q: Can I track this in Grafana/Datadog?**  
A: Yes. Poll `/api/debug/win-rate` every 60s and push to your metrics backend. Key metrics:
- `private.all.winRate` (gauge, target 0.65-0.75)
- `private.all.calls` (counter)
- `privateScoreBands["70-84"].winRate` (gauge)

---

**End of Guide**
