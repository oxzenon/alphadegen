// Pool-pinned pricing harness — the regression test for the inflated-PnL bug.
//
// THE BUG (measured, not theorised): a Solana mint trades in many pools, and
// their prices are NOT the same number. Real readings taken while diagnosing
// this: FRIES had 15 pools spanning 101.6x; the CTO ticker resolved to 18 pools
// across 11 distinct mints spanning 985x. The old trade path called
// fetchTokenLive() — "sort every pair by liquidity, take the richest" — once at
// entry and AGAIN at exit, recording nothing about which pool it picked. When
// the pick changed between those two calls, entry and exit were readings of two
// different markets, and the gap was booked into the paper bankroll as profit.
// A 1 SOL position reported +926.98 SOL (CTO) and +174,590.99 SOL (FRIES),
// while a ZECBALL trade whose pools sat within 1.9x of each other reported the
// correct +4.9998 SOL. The pool spread, not the position size, predicted the
// error — which is what made the cause unambiguous.
//
// So this asserts the fix at both levels:
//
//   UNIT — fetchTradingQuote() is the pool-pinned resolver that replaced
//   fetchTokenLive in the trade path. It must honour a pinned pair over a richer
//   one, refuse a pair whose baseToken isn't the mint we asked for, ignore
//   $0-liquidity ghost pools, and NEVER read priceNative (SOL-denominated) as
//   priceUsd (USD-denominated) — a ~200x unit error that was landing in
//   entry_price_usd.
//
//   INTEGRATION — the real monitorPositions() tick against a seeded position:
//   a 500% take-profit on a 1 SOL paper buy must pay +5 SOL, and must STILL pay
//   +5 SOL when a 900x decoy pool with 50x the liquidity is sitting right next
//   to the one the position actually entered. That decoy is the bug, reproduced:
//   the old code would have read it and booked ~+899 SOL.
//
// Fully offline: undici, ./telegramBot, ./pnlCard and pg are all replaced in
// require.cache before server.js loads, so DexScreener is canned data and no
// socket is opened. Unlike test-autotrade-paper.js this does NOT make a real
// DexScreener call, so it cannot flake on the documented "premature close"
// issue — prices here are exact by construction, which is the only way to
// assert an exact PnL.
//
// Run: node test-autotrade-quote.js
'use strict';
require('dotenv').config({ override: true });

// --- isolate ---------------------------------------------------------------
// DATABASE_URL must be SET (ensureCallsSchema early-returns without it) but is a
// decoy — pg is pg-mem below, so nothing is dialed.
process.env.DATABASE_URL = 'postgres://pgmem:pgmem@pgmem.local:5432/pgmem';
process.env.DATABASE_SSL = 'false';
// '' not delete. server.js runs dotenv.config() at require time and dotenv
// re-injects any key ABSENT from process.env straight out of .env, which re-arms
// the real scanner and GMGN poller mid-test. dotenv never overwrites a key that
// already EXISTS, so falsy-but-present is the only reliable way to keep a
// scheduler dark.
//
// TELEGRAM_BOT_TOKEN is read at TWO different times, and that difference is
// load-bearing here: the tg scanner and the getUpdates command loop check it
// ONCE at module load, while notifyAutoTrade checks it per call. So it stays ''
// through the require (both loops print "disabled" and never arm) and is set
// truthy immediately after, which is what lets this harness observe the exit
// DMs without ever arming a poller.
process.env.TELEGRAM_BOT_TOKEN = '';
process.env.GMGN_API_KEY = '';
process.env.TG_REPORTS_ENABLED = 'false';
process.env.AUTO_TRADE_ENABLED = 'true';    // monitorPositions() returns early without this
process.env.AUTO_TRADE_LIVE_ENABLED = '';   // every position here is paper
process.env.WALLET_ENCRYPTION_KEY = 'cd'.repeat(32);

const WSOL = 'So11111111111111111111111111111111111111112';
const SOL_USD = 200;   // canned SOL/USD — every expected PnL below divides by it

// --- stub undici: DexScreener becomes a lookup table ------------------------
// server.js builds its own `fetch` from require('undici') at the top of the file
// (no-keepalive Agent + identity encoding), so replacing the undici module is
// the seam that catches every external call. `dexBook` maps mint → pairs array;
// anything else is recorded in `strayCalls` and 404s, so an unexpected network
// call becomes a visible assertion failure instead of a silent timeout.
const dexBook = new Map();
const strayCalls = [];
let dexHits = 0;
const undiciPath = require.resolve('undici');
require.cache[undiciPath] = {
  id: undiciPath, filename: undiciPath, loaded: true,
  exports: {
    Agent: class Agent { constructor(opts) { this.opts = opts; } },
    fetch: async (url) => {
      const u = String(url);
      const m = /api\.dexscreener\.com\/latest\/dex\/tokens\/([^?/]+)/.exec(u);
      if (m) {
        dexHits++;
        const pairs = dexBook.get(decodeURIComponent(m[1])) || [];
        return { ok: true, status: 200, json: async () => ({ pairs }) };
      }
      strayCalls.push(u);
      return { ok: false, status: 404, json: async () => ({}) };
    },
  },
};

// --- stub ./telegramBot so exit DMs are captured, not sent ------------------
const tgSent = [];
const tgPath = require.resolve('./telegramBot');
require.cache[tgPath] = {
  id: tgPath, filename: tgPath, loaded: true,
  exports: {
    postMessage: async ({ channelId, text }) => {
      tgSent.push({ chatId: String(channelId), text: String(text) });
      return { ok: true, messageId: 1, raw: {} };
    },
    sendPhoto: async ({ channelId, caption }) => {
      tgSent.push({ chatId: String(channelId), text: String(caption || '') });
      return { ok: true, messageId: 1 };
    },
    buildMessageUrl: () => null,
    TelegramRateLimitError: class TelegramRateLimitError extends Error {},
  },
};

// --- stub ./pnlCard so exits stay on the plain-text path --------------------
// notifyAutoTradeCard renders a PNG and calls sendPhoto when the card is
// available, which would move the exit text into a photo caption. Forcing the
// card off keeps every assertion below reading one message shape. (The card
// itself is deliberately never load-bearing — see notifyAutoTradeCard.)
const cardPath = require.resolve('./pnlCard');
require.cache[cardPath] = {
  id: cardPath, filename: cardPath, loaded: true,
  exports: { pnlCardReady: () => false, renderPnlCard: () => { throw new Error('stubbed'); } },
};

// --- inject pg-mem as `pg` --------------------------------------------------
const { newDb } = require('pg-mem');
const mem = newDb();
mem.public.interceptQueries(sql => {
  // pg-mem can't parse Postgres's partial-index conflict target
  // (`ON CONFLICT (cols) WHERE status IN (...) DO ...`). The server SQL is right
  // for real PG; rewrite it here only (harness-only concession).
  if (/\bON CONFLICT\s*\([^)]*\)\s*WHERE\b/i.test(sql)) {
    const rewritten = sql.replace(/(\bON CONFLICT\s*\([^)]*\))\s*WHERE\s+[\s\S]*?\s+DO\b/i, '$1 DO');
    return mem.public.many(rewritten);
  }
  return null;
});
const pgResolved = require.resolve('pg');
require.cache[pgResolved] = {
  id: pgResolved, filename: pgResolved, loaded: true,
  exports: mem.adapters.createPg(),
};

// --- test scaffolding -------------------------------------------------------
let failures = 0;
function check(label, cond, detail) {
  if (cond) console.log(`  PASS  ${label}`);
  else { failures++; console.log(`  FAIL  ${label}${detail != null ? ` — ${detail}` : ''}`); }
}
const near = (a, b, eps = 1e-6) => Number.isFinite(Number(a)) && Math.abs(Number(a) - b) < eps;

// DexScreener returns priceUsd/priceNative as STRINGS and omits fields it has
// no value for — replicated here so the Number() conversions are really tested.
function pair({ mint, pairAddress, priceUsd, liqUsd, priceNative, baseAddr, symbol = 'TEST', fdv = 1_000_000 }) {
  const p = {
    pairAddress,
    dexId: 'raydium',
    baseToken: { address: baseAddr || mint, symbol, name: symbol },
    quoteToken: { address: WSOL, symbol: 'SOL' },
    liquidity: { usd: liqUsd },
    fdv,
  };
  if (priceUsd != null) p.priceUsd = String(priceUsd);
  if (priceNative != null) p.priceNative = String(priceNative);
  return p;
}

// Distinct mint per scenario on purpose: dexPairsForMint caches per mint for
// DEX_PRICE_TTL_MS (20s), so reusing one mint would serve a stale price to the
// next scenario and the failure would look like a logic bug.
const M = {
  pinned:   'PinnEDq2rW5nYxJ4mH7cB9dF3gS6tL8pN2qR5uV7wX',
  collide:  'CoLLidEq2rW5nYxJ4mH7cB9dF3gS6tL8pN2qR5uV7w',
  ghost:    'GhoSTq2rW5nYxJ4mH7cB9dF3gS6tL8pN2qR5uV7wXy',
  native:   'NaTiVEq2rW5nYxJ4mH7cB9dF3gS6tL8pN2qR5uV7wX',
  gone:     'GoNEq2rW5nYxJ4mH7cB9dF3gS6tL8pN2qR5uV7wXyz',
  tp:       'TakePq2rW5nYxJ4mH7cB9dF3gS6tL8pN2qR5uV7wXy',
  decoy:    'DecoYq2rW5nYxJ4mH7cB9dF3gS6tL8pN2qR5uV7wXy',
  subtle:   'SubtLEq2rW5nYxJ4mH7cB9dF3gS6tL8pN2qR5uV7wX',
  insane:   'InsaNEq2rW5nYxJ4mH7cB9dF3gS6tL8pN2qR5uV7wX',
  slide:    'SlidEq2rW5nYxJ4mH7cB9dF3gS6tL8pN2qR5uV7wXy',
  legacy:   'LegaCYq2rW5nYxJ4mH7cB9dF3gS6tL8pN2qR5uV7wX',
  write:    'WritEq2rW5nYxJ4mH7cB9dF3gS6tL8pN2qR5uV7wXy',
};

(async () => {
  const pool = require('./db');
  await pool.query(`CREATE TABLE users (id SERIAL PRIMARY KEY, email TEXT UNIQUE NOT NULL)`);

  // SOL/USD is sourced from the WSOL DexScreener price, so it has to be in the
  // book before anything calls getSolPrice().
  dexBook.set(WSOL, [pair({
    mint: WSOL, pairAddress: 'WSOLPOOL', priceUsd: SOL_USD, priceNative: 1,
    liqUsd: 50_000_000, symbol: 'SOL',
  })]);

  const app = require('./server');
  const T = app._test;
  // Now that both TG loops have seen an empty token and printed "disabled",
  // make notifyAutoTrade's per-call guard pass so exit DMs are observable.
  process.env.TELEGRAM_BOT_TOKEN = 'stubbed-not-a-real-token';

  for (let i = 0; i < 100 && !T.isDbReady(); i++) await new Promise(r => setTimeout(r, 20));
  if (!T.isDbReady()) throw new Error('schema init failed');

  const solPrice = await T.getSolPrice();
  check('SOL price comes from the validated quote, not priceNative',
    near(solPrice, SOL_USD), String(solPrice));

  // ════════════════════════════════════════════════════════════════════════
  console.log('\n═══ fetchTradingQuote: which pool is "the" price? ═══');
  // ════════════════════════════════════════════════════════════════════════

  // The bug in one fixture: the pool we hold is the SHALLOW one. A
  // liquidity-sorted resolver reads the deep pool and calls the difference
  // profit.
  dexBook.set(M.pinned, [
    pair({ mint: M.pinned, pairAddress: 'SHALLOW_OURS', priceUsd: 0.001,  liqUsd: 20_000 }),
    pair({ mint: M.pinned, pairAddress: 'DEEP_OTHER',   priceUsd: 0.9,    liqUsd: 5_000_000 }),
  ]);
  const qPinned = await T.fetchTradingQuote(M.pinned, 'SHALLOW_OURS');
  check('a pinned pool wins over one with 250x the liquidity',
    qPinned && qPinned.pairAddress === 'SHALLOW_OURS' && near(qPinned.priceUsd, 0.001),
    JSON.stringify(qPinned));
  check('...and reports itself as pinned', qPinned && qPinned.pinned === true);
  check('pinning is case-insensitive (DexScreener casing is not stable)',
    (await T.fetchTradingQuote(M.pinned, 'shallow_ours') || {}).pairAddress === 'SHALLOW_OURS');
  const qUnpinned = await T.fetchTradingQuote(M.pinned);
  check('with NO pin it still picks the deepest pool (right for a fresh entry)',
    qUnpinned && qUnpinned.pairAddress === 'DEEP_OTHER' && qUnpinned.pinned === false,
    JSON.stringify(qUnpinned));

  // Symbol collision: 11 distinct mints answered to "CTO". A pair that merely
  // mentions our mint as the QUOTE side is not a price for it.
  dexBook.set(M.collide, [
    pair({ mint: M.collide, pairAddress: 'IMPOSTOR', priceUsd: 500, liqUsd: 9_000_000,
           baseAddr: 'SomeOtherMintEntirely1111111111111111111', symbol: 'CTO' }),
  ]);
  check('a pair whose baseToken is a DIFFERENT mint is refused (symbol collision)',
    (await T.fetchTradingQuote(M.collide)) === null);

  // $0 liquidity can't be sold into, so its printed price isn't a price.
  dexBook.set(M.ghost, [
    pair({ mint: M.ghost, pairAddress: 'GHOST', priceUsd: 42,    liqUsd: 0 }),
    pair({ mint: M.ghost, pairAddress: 'REAL',  priceUsd: 0.002, liqUsd: 30_000 }),
  ]);
  const qGhost = await T.fetchTradingQuote(M.ghost);
  check('a $0-liquidity ghost pool is ignored in favour of a real one',
    qGhost && qGhost.pairAddress === 'REAL' && near(qGhost.priceUsd, 0.002),
    JSON.stringify(qGhost));

  // priceNative is denominated in SOL, priceUsd in USD. Reading one as the other
  // is a ~200x unit error, and the old normalizeDexPair fallback
  // (priceUsd || priceNative) was writing it into entry_price_usd.
  dexBook.set(M.native, [
    pair({ mint: M.native, pairAddress: 'NO_USD',  priceNative: 0.004, liqUsd: 8_000_000 }),
    pair({ mint: M.native, pairAddress: 'HAS_USD', priceUsd: 0.8, priceNative: 0.004, liqUsd: 10_000 }),
  ]);
  const qNative = await T.fetchTradingQuote(M.native);
  check('a pool with no priceUsd is skipped — priceNative is never read as USD',
    qNative && qNative.pairAddress === 'HAS_USD' && near(qNative.priceUsd, 0.8),
    JSON.stringify(qNative));
  dexBook.set(M.gone, [pair({ mint: M.gone, pairAddress: 'ONLY', priceNative: 0.004, liqUsd: 8_000_000 })]);
  check('...and when priceNative is the ONLY price, there is no quote at all',
    (await T.fetchTradingQuote(M.gone)) === null);

  // A pinned pool can genuinely disappear (delisted, drained). Exiting via the
  // deepest pool is what a real trader would do — but the caller must be told,
  // because the two prices are not comparable.
  dexBook.set(M.slide, [pair({ mint: M.slide, pairAddress: 'SURVIVOR', priceUsd: 0.003, liqUsd: 100_000 })]);
  const qSlide = await T.fetchTradingQuote(M.slide, 'POOL_THAT_DIED');
  check('a vanished pinned pool falls back to the deepest survivor',
    qSlide && qSlide.pairAddress === 'SURVIVOR', JSON.stringify(qSlide));
  check('...and flags pinned=false so the caller knows the basis changed',
    qSlide && qSlide.pinned === false);

  const hitsBefore = dexHits;
  await T.fetchTradingQuote(M.slide, 'POOL_THAT_DIED');
  check('quotes are cached per mint (a monitor sweep is not N HTTP calls)',
    dexHits === hitsBefore, `${dexHits - hitsBefore} extra call(s)`);

  // ════════════════════════════════════════════════════════════════════════
  console.log('\n═══ monitorPositions: what actually lands in the bankroll ═══');
  // ════════════════════════════════════════════════════════════════════════

  const { rows: [u] } = await pool.query(
    `INSERT INTO users (email) VALUES ($1) RETURNING id`, ['quotetest@local']);
  await pool.query(
    `INSERT INTO user_wallets (user_id, encrypted_privkey, public_key, sol_balance_cached)
     VALUES ($1,$2,$3,$4)`, [u.id, 'test-encrypted', 'TestPubKey1111', 10]);
  await pool.query(
    `INSERT INTO bot_settings
       (user_id, buy_amount_sol, tp_levels, sl_percent, auto_trade_enabled, paper_mode,
        min_conviction, max_rug_risk, telegram_chat_id, paper_balance_sol)
     VALUES ($1,$2,$3::jsonb,$4,TRUE,TRUE,$5,$6,$7,$8)`,
    [u.id, 1, JSON.stringify([500]), 20, 65, 35, '777', 99]);

  // A single TP level means one tranche and one exit — the whole position — so
  // the expected PnL is exact arithmetic rather than a tranche approximation.
  // Seeded state is exactly what a 1 SOL buy at $0.001 with SOL at $200 writes:
  //   tokens = (1 × 200) / 0.001 = 200,000
  // and the bankroll starts at 99, i.e. 100 minus the 1 SOL already deployed.
  const ENTRY = 0.001;
  const TOKENS = (1 * SOL_USD) / ENTRY;   // 200,000

  async function seedPosition({ mint, pairAddress, symbol = 'TEST' }) {
    await pool.query(`DELETE FROM positions WHERE user_id = $1`, [u.id]);
    await pool.query(
      `UPDATE bot_settings SET paper_balance_sol = 99 WHERE user_id = $1`, [u.id]);
    const { rows } = await pool.query(
      `INSERT INTO positions
         (user_id, token_address, token_symbol, entry_price_usd, entry_mc, amount_sol,
          amount_tokens, status, paper, tp_levels_hit, signal_source, pair_address)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'open',TRUE,'[]'::jsonb,'gmgn',$8)
       RETURNING id`,
      [u.id, mint, symbol, ENTRY, 1_000_000, 1, TOKENS, pairAddress]);
    return rows[0].id;
  }
  const posById = async (id) =>
    (await pool.query(`SELECT * FROM positions WHERE id = $1`, [id])).rows[0];
  const balance = async () => Number((await pool.query(
    `SELECT paper_balance_sol FROM bot_settings WHERE user_id = $1`, [u.id])).rows[0].paper_balance_sol);

  // ── 1. the number the founder asked about: 1 SOL in, 5 SOL out ───────────
  // 500% TP on a 1 SOL position pays +5 SOL. Nothing else.
  dexBook.set(M.tp, [pair({ mint: M.tp, pairAddress: 'OURS', priceUsd: ENTRY * 6, liqUsd: 40_000, symbol: 'TP6X' })]);
  let id = await seedPosition({ mint: M.tp, pairAddress: 'OURS', symbol: 'TP6X' });
  tgSent.length = 0;
  await T.monitorPositions();
  let p = await posById(id);
  check('a 500% TP on a 1 SOL paper buy closes the position',
    p.status === 'closed' && p.exit_reason === 'tp', `${p.status}/${p.exit_reason}`);
  check('...and pays EXACTLY +5 SOL (not +926, not +174,590)',
    near(p.pnl_sol, 5), String(p.pnl_sol));
  check('...crediting gross proceeds to the bankroll: 99 + 6 = 105',
    near(await balance(), 105), String(await balance()));
  check('...and the DM quotes the same +5.0000 SOL the row stores',
    tgSent.some(m => m.chatId === '777' && m.text.includes('+5.0000 SOL')),
    tgSent.map(m => m.text.replace(/\n/g, ' ⏎ ')).join(' | '));

  // ── 2. THE REGRESSION: a 900x decoy pool, right next to ours ─────────────
  // This is the production fixture. The old liquidity-sorted resolver would
  // read DECOY_DEEP at 0.9 against an entry of 0.001 and book ~+899 SOL into
  // the bankroll — the exact shape of the +926 SOL screenshot.
  dexBook.set(M.decoy, [
    pair({ mint: M.decoy, pairAddress: 'OURS',       priceUsd: ENTRY * 6, liqUsd: 40_000,    symbol: 'DECOY' }),
    pair({ mint: M.decoy, pairAddress: 'DECOY_DEEP', priceUsd: 0.9,       liqUsd: 2_000_000, symbol: 'DECOY' }),
  ]);
  id = await seedPosition({ mint: M.decoy, pairAddress: 'OURS', symbol: 'DECOY' });
  tgSent.length = 0;
  await T.monitorPositions();
  p = await posById(id);
  check('a 900x pool with 50x the liquidity does NOT become the exit price',
    near(p.exit_price_usd, ENTRY * 6), String(p.exit_price_usd));
  check('...so the PnL is still +5 SOL, not the ~+899 the old path booked',
    near(p.pnl_sol, 5), String(p.pnl_sol));
  check('...and the bankroll cannot mint SOL out of a pool mismatch',
    near(await balance(), 105), String(await balance()));

  // ── 2b. the decoy that slips UNDER the plausibility guard ────────────────
  // The 900x fixture above is caught twice over: by the pinning AND by
  // MAX_TICK_GAIN_X. This one is the case only pinning can save — a 50x pool
  // spread is enormous in PnL terms but sits inside the guard's tolerance, so
  // the guard waves it through. Old path: reads $0.05 against a $0.001 entry
  // and books (200,000 × 0.05 − 200,000 × 0.001) / 200 = +49 SOL. A 1 SOL
  // position, ten times over, from a pool it never touched.
  dexBook.set(M.subtle, [
    pair({ mint: M.subtle, pairAddress: 'OURS',      priceUsd: ENTRY * 6,  liqUsd: 40_000,    symbol: 'SUBTLE' }),
    pair({ mint: M.subtle, pairAddress: 'DEEP_50X',  priceUsd: ENTRY * 50, liqUsd: 2_000_000, symbol: 'SUBTLE' }),
  ]);
  id = await seedPosition({ mint: M.subtle, pairAddress: 'OURS', symbol: 'SUBTLE' });
  await T.monitorPositions();
  p = await posById(id);
  check('a 50x pool passes the plausibility guard — only the PIN stops it',
    near(p.exit_price_usd, ENTRY * 6), String(p.exit_price_usd));
  check('...so the payout is +5 SOL, not the +49 the deepest pool would pay',
    near(p.pnl_sol, 5), String(p.pnl_sol));

  // ── 3. the belt-and-braces guard: an impossible tick is refused ──────────
  // If the pinned pool ITSELF prints nonsense (or a legacy row has no pin and
  // gets re-pointed at a 900x pool), MAX_TICK_GAIN_X stops it being booked.
  // The position must stay open and untouched — skipping is recoverable,
  // booking fiction is not.
  dexBook.set(M.insane, [pair({ mint: M.insane, pairAddress: 'OURS', priceUsd: 0.9, liqUsd: 40_000, symbol: 'INSANE' })]);
  id = await seedPosition({ mint: M.insane, pairAddress: 'OURS', symbol: 'INSANE' });
  tgSent.length = 0;
  await T.monitorPositions();
  p = await posById(id);
  check(`a ${T.MAX_TICK_GAIN_X}x+ move is treated as a bad read, not a 900x win`,
    p.status === 'open' && p.exit_reason === null, `${p.status}/${p.exit_reason}`);
  check('...no PnL is written', p.pnl_sol === null || near(p.pnl_sol, 0), String(p.pnl_sol));
  check('...the bankroll is untouched at 99', near(await balance(), 99), String(await balance()));
  check('...and the user is told once, with a manual exit route',
    tgSent.some(m => m.text.includes('Pricing looks wrong') && m.text.includes('/sell')),
    tgSent.map(m => m.text.replace(/\n/g, ' ⏎ ')).join(' | '));
  tgSent.length = 0;
  await T.monitorPositions();
  check('...and NOT told again on every 30s tick (once per position per boot)',
    !tgSent.some(m => m.text.includes('Pricing looks wrong')), `${tgSent.length} msg(s)`);
  check('...while the position stays open for a later, sane tick',
    (await posById(id)).status === 'open');

  // ── 4. the guard must not eat a real loss ────────────────────────────────
  // -50% is a plausible memecoin move and sits well inside the 1/100 floor, so
  // the stop-loss has to fire. A guard that suppressed this would be worse than
  // the bug: it would strand losing positions open forever.
  dexBook.set(M.legacy, [pair({ mint: M.legacy, pairAddress: 'OURS', priceUsd: ENTRY * 0.5, liqUsd: 40_000, symbol: 'DOWN' })]);
  id = await seedPosition({ mint: M.legacy, pairAddress: 'OURS', symbol: 'DOWN' });
  tgSent.length = 0;
  await T.monitorPositions();
  p = await posById(id);
  check('a -50% move still triggers the stop-loss (the guard is not a mute button)',
    p.status === 'closed' && p.exit_reason === 'sl', `${p.status}/${p.exit_reason}`);
  check('...and books the real loss: -0.5 SOL', near(p.pnl_sol, -0.5), String(p.pnl_sol));
  check('...crediting back only what the tokens were worth: 99 + 0.5 = 99.5',
    near(await balance(), 99.5), String(await balance()));

  // ── 5. rows written before this fix have no pinned pool ──────────────────
  // Every position already open in production has pair_address = NULL. Those
  // must keep being priced (deepest pool, same as the old behaviour) rather
  // than silently freezing — a fix that stranded live positions would be a
  // worse bug than the one it repairs.
  dexBook.set(M.write, [
    pair({ mint: M.write, pairAddress: 'A', priceUsd: ENTRY * 6, liqUsd: 900_000, symbol: 'LEGACY' }),
    pair({ mint: M.write, pairAddress: 'B', priceUsd: ENTRY * 2, liqUsd: 10_000,  symbol: 'LEGACY' }),
  ]);
  id = await seedPosition({ mint: M.write, pairAddress: null, symbol: 'LEGACY' });
  await T.monitorPositions();
  p = await posById(id);
  check('a legacy row with pair_address=NULL is still priced and still exits',
    p.status === 'closed' && p.exit_reason === 'tp', `${p.status}/${p.exit_reason}`);
  check('...off the deepest pool, for a clean +5 SOL', near(p.pnl_sol, 5), String(p.pnl_sol));

  // ── 6. the write path records the pool, so exits can pin to it ───────────
  // executePaperBuy persists whatever pool the scorer resolved. This asserts the
  // row it writes; the unit checks above assert that fetchTradingQuote is what
  // produces that pairAddress. (scoreTokenForAutoTrade itself needs Rugcheck +
  // Jupiter, so it is not driven here — the two halves meet at this contract.)
  await pool.query(`DELETE FROM positions WHERE user_id = $1`, [u.id]);
  await pool.query(`UPDATE bot_settings SET paper_balance_sol = 100 WHERE user_id = $1`, [u.id]);
  const scored = {
    priceUsd: ENTRY, pairAddress: 'ENTRY_POOL', priceNative: 0.000005,
    marketCap: 1_000_000, symbol: 'WRITE', conviction: 80, rugRiskScore: 10,
  };
  const buyRes = await T.executeBuy(
    { user_id: u.id, buy_amount_sol: 1, paper_mode: true, telegram_chat_id: '777' },
    scored,
    { ca: M.write + 'b', source: 'gmgn', wallet: 'WHALE', symbol: 'WRITE' });
  check('a paper buy opens a position', buyRes && buyRes.ok === true, JSON.stringify(buyRes));
  const bought = await posById(buyRes.positionId);
  check('the entry pool is recorded on the row (this is the whole fix)',
    bought.pair_address === 'ENTRY_POOL', String(bought.pair_address));
  check('the SOL-denominated entry is kept separately, never as the USD price',
    near(bought.entry_price_native, 0.000005) && near(bought.entry_price_usd, ENTRY),
    `${bought.entry_price_native} / ${bought.entry_price_usd}`);
  check('token quantity is (1 SOL × $200) / $0.001 = 200,000',
    near(bought.amount_tokens, TOKENS), String(bought.amount_tokens));
  check('and the 1 SOL was debited from the paper bankroll',
    near(await balance(), 99), String(await balance()));

  // ── 7. nothing left the machine ──────────────────────────────────────────
  console.log('\n═══ isolation ═══');
  check('no call escaped to a non-DexScreener host',
    strayCalls.length === 0, strayCalls.slice(0, 3).join(', '));

  console.log(`\n${failures ? `✗ ${failures} failure(s)` : '✔ all checks passed'}`);
  process.exit(failures ? 1 : 0);
})().catch(err => {
  console.error('\nHARNESS ERROR:', err && err.stack || err);
  process.exit(1);
});
