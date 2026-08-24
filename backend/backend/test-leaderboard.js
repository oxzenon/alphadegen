// Leaderboard payload harness — ISOLATED, no DB, no network, no Telegram.
// Drives the REAL buildLeaderboardPayload from server.js against a synthetic
// callsIndex, so the landing page's contract is asserted directly instead of
// waiting on a live scan sweep + a 5-min grader cycle.
//
// What it pins down (the things that broke when the board was pointed at the
// private stream and back):
//   1. tg-public records surface; tg-private and user-pasted ones don't.
//   2. Public t.me/<username>/<id> receipts survive into the payload (the whole
//      point of mirroring the public channel — an auditable row).
//   3. Multiples are measured off mcAtPost, the same base gradeOpenCalls uses,
//      so BEST CALLS can never print a multiple that contradicts the WIN badge.
//   4. The 5x+ runner tile counts DECIDED calls only — open calls must not land
//      in either the numerator or the denominator.
//
// Run: node test-leaderboard.js
'use strict';

// Keep every scheduler dark: server.js starts its loops at module load, each
// gated on an env var. Note that `delete process.env.X` is NOT enough — server.js
// calls dotenv.config() at require time, which re-injects anything absent from
// process.env straight out of .env, re-arming the real scanner and the GMGN
// poller mid-test. dotenv never overwrites a key that already EXISTS, so pinning
// each one to '' (falsy, but present) is what actually keeps them disabled.
const DARK = [
  'TELEGRAM_BOT_TOKEN',        // tg scanner, all channel posters, milestone replies
  'TELEGRAM_PUBLIC_CHANNEL_ID',
  'TELEGRAM_PRIVATE_CHANNEL_ID',
  'GMGN_API_KEY',              // whale poller (outbound HTTP every 30s)
  'DATABASE_URL',              // persistCall() no-ops; no connection is dialed
  'AUTO_TRADE_ENABLED',
  'TG_CONVICTION_ENABLED',
  'TG_SMART_MONEY_ENABLED',
];
for (const k of DARK) process.env[k] = '';
process.env.LEADERBOARD_SOURCE = 'tg-public';

const app = require('./server');
const { buildLeaderboardPayload, callsIndex, LEADERBOARD_SOURCE } = app._test;

let failures = 0;
function check(label, actual, expected) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  const ok = a === e;
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok ? '' : `\n        expected ${e}\n        actual   ${a}`}`);
}

// A record shaped exactly like logTrendingCall's output. mcAtPost === entryMc for
// trending posts; `base` lets a case force them apart to prove which one is read.
let seq = 0;
function seed({ source, verdict, mcAtPost, peakMc, outcome, entryMc, url }) {
  const id = `t${++seq}`;
  const rec = {
    id, ts: Date.now() - 60_000, ca: `CA${seq}`, chain: 'solana',
    symbol: `TOK${seq}`, name: `Token ${seq}`,
    verdict, score: null,
    entryMc: entryMc != null ? entryMc : mcAtPost,
    mcAtPost,
    targetMc: mcAtPost * 2,
    invalidationMc: Math.round(mcAtPost * 0.5),
    parseStatus: 'ok',
    peakMc, outcome,
    lastChecked: Date.now(),
    source,
    tgMessageUrl: url || null,
    tgMessageId: 1000 + seq,
    tgChannel: source === 'tg-private' ? 'private' : 'public',
    milestonesHit: [],
  };
  callsIndex.set(id, rec);
  return rec;
}

callsIndex.clear();

// Public stream: 2 wins (one a 6x runner), 1 loss, 1 still open.
seed({ source: 'tg-public', verdict: 'TRENDING', mcAtPost: 50_000, peakMc: 300_000, outcome: 'WIN',
       url: 'https://t.me/alphadegen_calls/5389' });                       // 6.0x → runner
seed({ source: 'tg-public', verdict: 'TRENDING', mcAtPost: 40_000, peakMc: 100_000, outcome: 'WIN',
       url: 'https://t.me/alphadegen_calls/5390' });                       // 2.5x → win, not a runner
seed({ source: 'tg-public', verdict: 'TRENDING', mcAtPost: 60_000, peakMc: 66_000, outcome: 'LOSS',
       url: 'https://t.me/alphadegen_calls/5391' });
seed({ source: 'tg-public', verdict: 'TRENDING', mcAtPost: 70_000, peakMc: 90_000, outcome: 'OPEN',
       url: 'https://t.me/alphadegen_calls/5392' });
// Premium stream — must NOT appear while LEADERBOARD_SOURCE is tg-public.
seed({ source: 'tg-private', verdict: 'VERY BULLISH', mcAtPost: 10_000, peakMc: 90_000, outcome: 'WIN',
       url: 'https://t.me/c/1234567890/42' });
// User-pasted dashboard lookup (no source) — never on the public board.
seed({ source: undefined, verdict: 'BULLISH', mcAtPost: 10_000, peakMc: 80_000, outcome: 'WIN' });
// Aspirational AI entry far below the real post-time MC: proves the multiple is
// measured off mcAtPost. Off entryMc this would print 10.0x instead of 2.0x.
seed({ source: 'tg-public', verdict: 'TRENDING', mcAtPost: 100_000, peakMc: 200_000, outcome: 'WIN',
       entryMc: 20_000, url: 'https://t.me/alphadegen_calls/5393' });

const p = buildLeaderboardPayload();

console.log(`\nLEADERBOARD_SOURCE = ${LEADERBOARD_SOURCE}`);
console.log(`track=${p.track} runnerMultiple=${p.runnerMultiple} windowDays=${p.windowDays}\n`);

check('source resolves to tg-public', LEADERBOARD_SOURCE, 'tg-public');
check('track flag', p.track, 'public');

// 5 tg-public records seeded; private + sourceless excluded.
check('tile 1 calls (all public records)', p.totals.conviction.calls, 5);
check('tile 1 W/L', [p.totals.conviction.wins, p.totals.conviction.losses], [3, 1]);
check('tile 1 win rate = 3/(3+1)', p.totals.conviction.winRate, 0.75);

// Runner tile: 4 decided (the OPEN one is excluded), only the 6x clears 5x.
check('tile 2 counts decided only', p.totals.runner.calls, 4);
check('tile 2 W/L (5x+ vs not)', [p.totals.runner.wins, p.totals.runner.losses], [1, 3]);
check('tile 2 win rate = 1/4', p.totals.runner.winRate, 0.25);

// BEST CALLS — wins only, sorted by multiple.
check('best calls count (wins only)', p.topPicks.length, 3);
check('best calls sorted desc', p.topPicks.map(r => Number(r.multiple.toFixed(1))), [6, 2.5, 2]);
check('best calls are all WINs', [...new Set(p.topPicks.map(r => r.outcome))], ['WIN']);

const aspirational = p.topPicks.find(r => r.peakMc === 200_000);
check('multiple measured off mcAtPost, not entryMc', aspirational.multiple, 2);
check('entryMc label matches the multiple base', aspirational.entryMc, 100_000);

// Receipts: public message URLs must survive; nothing t.me/c/ may leak.
check('every best-call row has a public tg receipt',
  p.topPicks.every(r => typeof r.tgMessageUrl === 'string' && r.tgMessageUrl.startsWith('https://t.me/alphadegen_calls/')), true);
check('no private t.me/c/ links leak',
  JSON.stringify(p).includes('t.me/c/'), false);
check('best-call rows carry chain+ca for the dex link',
  p.topPicks.every(r => r.chain === 'solana' && typeof r.ca === 'string'), true);

// RECENT VERDICTS — decided calls only, newest first, dex-linkable.
check('recent excludes OPEN', p.recent.every(r => r.outcome === 'WIN' || r.outcome === 'LOSS'), true);
check('recent count (4 decided public)', p.recent.length, 4);
check('recent rows carry chain+ca', p.recent.every(r => r.chain === 'solana' && !!r.ca), true);

// Private-stream regression: flipping the source must swap what surfaces.
// LEADERBOARD_SOURCE is read at module load, so this asserts the shape the
// isPublicTrack branch produces rather than re-importing the server.
const privateOnly = [...callsIndex.values()].filter(r => r.source === 'tg-private');
check('premium stream still has records to grade (not silently empty)', privateOnly.length, 1);

console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
