# Deployment Checklist — AI Analysis Fixes

## Pre-Deployment

- [x] Code reviewed
- [x] Syntax validated (`node --check backend/backend/server.js`)
- [ ] Environment variables confirmed:
  - `GROQ_API_KEY` (primary)
  - `GROQ_API_KEY_BACKUP` (optional but recommended)
  - `TELEGRAM_BOT_TOKEN`
  - `TELEGRAM_PRIVATE_CHANNEL_ID`
  - `TELEGRAM_PUBLIC_CHANNEL_ID`

## Deploy Steps

1. **Backup current version:**
   ```bash
   git add -A
   git commit -m "Pre-deployment backup before AI analysis fixes"
   ```

2. **Deploy changes:**
   ```bash
   # If using PM2:
   pm2 restart backend
   
   # If using systemd:
   sudo systemctl restart alphadegen-backend
   
   # If running manually:
   cd backend/backend
   npm start
   ```

3. **Verify deployment:**
   ```bash
   # Check server started
   curl http://localhost:3000/api/status
   # Should return: {"status":"ok","timestamp":...}
   
   # Check new endpoint exists
   curl http://localhost:3000/api/debug/win-rate
   # Should return JSON with "private", "public", "gates" keys
   ```

## Post-Deployment Monitoring (First 24 Hours)

### Hour 1: Smoke Test

```bash
# 1. Check logs for Groq model usage
tail -f logs/backend.log | grep "\[groq\]"
# Should see: "[groq] primary llama-3.3-70b-versatile ok"

# 2. Verify win-rate endpoint
curl -s http://localhost:3000/api/debug/win-rate | jq '.private.all'
# Should return calls/wins/losses/winRate

# 3. Check private channel posts (if scan runs)
# Open Telegram private channel, verify new posts appear
```

### Hour 6: First Win-Rate Snapshot

```bash
curl -s http://localhost:3000/api/debug/win-rate | jq '{
  privateWinRate: .private.all.winRate,
  privateCalls: .private.all.calls,
  veryBullishWR: .private["VERY BULLISH"].winRate,
  runnerWR: .private["RUNNER CANDIDATE"].winRate,
  gates: .gates
}' | tee win-rate-$(date +%Y%m%d-%H%M).json
```

### Day 1-7: Daily Monitoring

Run this daily:
```bash
#!/bin/bash
# save as: daily-check.sh
DATE=$(date +%Y-%m-%d)
echo "=== Win Rate Check: $DATE ==="
curl -s http://localhost:3000/api/debug/win-rate | jq '{
  date: "'$DATE'",
  private: .private.all,
  veryBullish: .private["VERY BULLISH"],
  runner: .private["RUNNER CANDIDATE"],
  scoreBands: .privateScoreBands,
  gates: .gates
}' | tee -a win-rate-history.jsonl
```

## Key Metrics to Watch

| Metric | Target | Alert If... |
|--------|--------|-------------|
| `private.all.winRate` | 0.65-0.75 | <0.60 or >0.80 |
| `private.all.calls` (daily) | 3-8 | <2 (gates too tight) or >12 (gates too loose) |
| `private["VERY BULLISH"].winRate` | 0.70+ | <0.65 |
| `privateScoreBands["50-69"].winRate` | — | >0.75 (floor too high) |
| Groq errors in logs | 0 | >5/hour |

## Rollback Plan

If win-rate drops significantly (<0.55) or Groq models fail:

```bash
# 1. Revert to previous commit
git log --oneline -5  # Find commit hash before changes
git revert <commit-hash>

# 2. Restart
pm2 restart backend

# 3. Verify rollback
curl http://localhost:3000/api/status
grep "GROQ_MODELS" backend/backend/server.js
# Should show old model array
```

## Week 1 Review (Day 7)

Calculate 7-day average win rate:
```bash
cat win-rate-history.jsonl | jq -s '
  map(select(.private.winRate != null)) |
  {
    avgPrivateWR: (map(.private.winRate) | add / length),
    totalCalls: (map(.private.calls) | add),
    totalWins: (map(.private.wins) | add),
    totalLosses: (map(.private.losses) | add),
    vbAvgWR: (map(.veryBullish.winRate) | map(select(. != null)) | add / length),
    runnerAvgWR: (map(.runner.winRate) | map(select(. != null)) | add / length)
  }
'
```

**Decision tree:**
- If `avgPrivateWR > 0.75` → Lower score floors (see WIN_RATE_GUIDE.md)
- If `avgPrivateWR < 0.65` → Raise score floors or add refute votes
- If `0.65 ≤ avgPrivateWR ≤ 0.75` → ✅ Gates calibrated correctly, no action needed

## Troubleshooting

### Problem: "All Groq keys and models failed"

**Check:**
```bash
# 1. Verify API keys are set
echo $GROQ_API_KEY | head -c 20
echo $GROQ_API_KEY_BACKUP | head -c 20

# 2. Test primary key manually
curl -s https://api.groq.com/openai/v1/models \
  -H "Authorization: Bearer $GROQ_API_KEY" \
  | jq '.data[].id' | head -10

# 3. Check if llama-3.3-70b-versatile is available
curl -s https://api.groq.com/openai/v1/models \
  -H "Authorization: Bearer $GROQ_API_KEY" \
  | jq '.data[] | select(.id == "llama-3.3-70b-versatile")'
```

**Fix:** If model is decommissioned, swap in a working one from Groq's production list.

### Problem: Private channel has no posts

**Check:**
```bash
# 1. Verify scanner is running
curl -s http://localhost:3000/api/debug/tg-scan | jq '.liveness'
# lastScanAgoSec should be < 600

# 2. Check candidates vs posts
curl -s http://localhost:3000/api/debug/tg-scan | jq '{
  candidatesFound: .candidates,
  publicPosts: .publicPosts,
  aiEvaluated: .aiEvaluated,
  privatePosts: .privatePosts,
  privateRemaining: .config.privateDayState.remaining
}'

# 3. Check if daily cap hit
curl -s http://localhost:3000/api/debug/tg-scan | jq '.config.privateDayState'
# If remaining = 0, cap is hit (resets at midnight UTC)
```

### Problem: Score band breakdown is all zeros

**Cause:** Not enough time elapsed (need 7 days of data)

**Fix:** Wait. Or lower `LEADERBOARD_WINDOW_MS` temporarily for testing:
```javascript
// backend/backend/server.js (line ~198)
const LEADERBOARD_WINDOW_MS = 1 * 86400000;  // 1 day (was 7)
```

## Success Criteria (End of Week 1)

- [ ] `private.all.winRate` is between 0.65-0.75
- [ ] At least 20 private calls made (3/day × 7 days)
- [ ] No Groq model errors in logs
- [ ] `/api/debug/win-rate` returns valid data
- [ ] Score band breakdown shows distribution across 50-100 range

## Next Steps After Week 1

1. **Tune gates** based on win-rate data (see WIN_RATE_GUIDE.md)
2. **A/B test** stricter gates (3 refute votes) vs current
3. **Add monitoring** to Grafana/Datadog if available
4. **Weekly review** every Monday using `/api/debug/weekly-report`

---

**Questions?** See `CHANGES.md` for detailed explanation of what changed and why.
