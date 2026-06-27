// Local end-to-end demo of the token-analysis AI path. Strips env so requiring
// server.js does NOT start the Telegram scanner, GMGN poller, or touch the DB —
// only the Groq call runs. Run: node backend/backend/analyze-demo.js
require('dotenv').config();
delete process.env.TELEGRAM_BOT_TOKEN;     // disable tg scanner + weekly report
delete process.env.TELEGRAM_PRIVATE_CHANNEL_ID;
delete process.env.GMGN_API_KEY;           // disable whale poller
delete process.env.DATABASE_URL;           // JSONL mode — never touch prod DB

const { _test } = require('./server');

// A realistic mid-life token mirroring the user's sample ($36.9k MC, $13.7k liq).
// Crucially: hasDexData FLAG is left unset, but liq/vol/priceChange ARE present
// — this is exactly the case that used to produce the contradictory output.
// narrativeIntel carries a real KOL mention WITH a post URL to exercise the link.
const token = {
  name: 'Demo Cat', symbol: 'DCAT', chainId: 'solana',
  ageMinutes: 47,
  liquidityUsd: 13700,
  volume24h: 41000,
  marketCap: 36900, fdv: 36900,
  priceUsd: 0.0000369,
  txns: { h24: { buys: 612, sells: 388 } },
  priceChange: { m5: 4.2, h1: 22.5, h6: 88.0, h24: 140.0 },
  insiderWallets: 3,
  topHolderShare: 14.2,
  jupiterTier: 'unlisted',
  twitter: 'https://x.com/democatsol',
  description: 'the only cat that survives the dog meta',
  riskFlags: [],
  score: 71, convictionLevel: 'MODERATELY BULLISH',
  rugRisk: 'MEDIUM', rugRiskScore: 38,
  convictionMetrics: { lpLocked: false, contractRenounced: false, isGraduated: true, devWalletPct: null },
  narrativeIntel: {
    projectHandle: 'democatsol', projectFollowers: 4200, projectVerified: false,
    projectBio: 'the only cat that survives the dog meta',
    projectTweets: [{ text: 'CEX listing tease soon 👀', postedAt: new Date(Date.now() - 8 * 60000).toISOString(), url: 'https://x.com/democatsol/status/1111' }],
    communityMentions: [
      { handle: 'ansem', followers: 1200000, text: '$DCAT is the only cat that matters rn', postedAt: new Date(Date.now() - 4 * 60000).toISOString(), url: 'https://x.com/ansem/status/2222' },
    ],
    caMentions: [],
  },
};

(async () => {
  console.log('=== INPUT PROMPT (token data block) ===\n');
  console.log(_test.buildAiPrompt([token], 'Analyze DCAT').slice(0, 1600));
  console.log('\n\n=== AI ANALYSIS OUTPUT ===\n');
  const { summary } = await _test.generateAiSummary([token], 'Analyze $DCAT');
  console.log(summary);
  console.log('\n\n=== POST-CHECKS ===');
  const issues = _test.detectAnalysisIssues(summary, token);
  console.log('Remaining quality issues:', issues.length ? issues : 'none ✓');
  console.log('Contains clickable KOL link:', /\]\(https?:\/\//.test(summary) ? 'YES ✓' : 'NO ✗');
  console.log('Says "not indexed/pre-grad" despite real liq:', /not indexed|pre-?grad/i.test(summary) ? 'YES ✗' : 'NO ✓');
  console.log('Parroted example phrase present:', /3 consecutive 5m green candles|single sell tx >\$5k/i.test(summary) ? 'YES ✗' : 'NO ✓');
  process.exit(0);
})().catch(e => { console.error('demo failed:', e); process.exit(1); });
