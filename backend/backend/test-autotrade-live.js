// LIVE-buy execution harness — ISOLATED (pg-mem, stubbed Telegram, FAKE chain).
// Drives the REAL executeBuy router → executeLiveBuy from server.js. Only
// createJupiter is stubbed (no RPC, no Jupiter HTTP); the reservation SQL,
// AUTO_TRADE_MAX_BUY_SOL cap, hard balance gate, loadUserKeypair decrypt →
// sign chain, and every status transition are the real code paths.
//
// Covers: AUTO_TRADE_LIVE_ENABLED fail-closed, max-buy skip (+ once-per-boot
// DM), stale-cache pre-filter, reservation released on quote failure, hard
// balance gate (no signing attempt), happy path (pending→open, raw amounts,
// correct lamports, cache refresh), duplicate-signal reservation, failed and
// unknown tx outcomes.
//
// Run: node test-autotrade-live.js
'use strict';
require('dotenv').config({ override: true });

// --- isolate --------------------------------------------------------------
process.env.DATABASE_URL = 'postgres://pgmem:pgmem@pgmem.local:5432/pgmem';
process.env.DATABASE_SSL = 'false';
delete process.env.GMGN_API_KEY;
process.env.AUTO_TRADE_ENABLED = 'false';        // loops dark; executeBuy is driven directly
delete process.env.AUTO_TRADE_LIVE_ENABLED;      // scenario 1 tests the fail-closed default
process.env.AUTO_TRADE_MAX_BUY_SOL = '0.1';
process.env.WALLET_ENCRYPTION_KEY = 'cd'.repeat(32);
// TELEGRAM_BOT_TOKEN must be SET so notifyAutoTrade doesn't early-return —
// the module is stubbed below, nothing is dialed.
process.env.TELEGRAM_BOT_TOKEN = 'stubbed';

// --- stub ./telegramBot so DMs are captured, not sent -----------------------
const tgSent = [];
const tgPath = require.resolve('./telegramBot');
require.cache[tgPath] = {
  id: tgPath, filename: tgPath, loaded: true,
  exports: {
    postMessage: async ({ channelId, text }) => {
      tgSent.push({ chatId: String(channelId), text: String(text) });
      return { ok: true, messageId: tgSent.length, raw: {} };
    },
    buildMessageUrl: () => null,
    TelegramRateLimitError: class TelegramRateLimitError extends Error {},
  },
};

// --- stub ONLY createJupiter; keep real lamports helpers --------------------
const realJup = require('./jupiter');
const jupPath = require.resolve('./jupiter');
const SOL = 1e9;
const chain = {
  balanceLamports: 0,
  outcome: 'confirmed',      // 'confirmed' | 'failed' | 'unknown'
  quoteFails: false,
  decimals: 6,
  outAmount: '123456789',    // raw units the quote "returns" (tokens on buys, lamports on sells)
  sent: [],                  // what WOULD have been signed+sent
  quotes: 0,
  tokenRaw: '0',             // wallet's raw balance of the position token (reconcile/clamp ground truth)
  tokenDecimals: 6,
  sigStatus: 'not_found',    // getSignatureStatusOnce answer
};
require.cache[jupPath].exports = {
  ...realJup,
  createJupiter: () => ({
    getMintDecimals: async () => chain.decimals,
    getQuote: async ({ amountRaw }) => {
      chain.quotes++;
      if (chain.quoteFails) throw new Error('jupiter quote failed: no route (liquidity gone)');
      return { outAmount: chain.outAmount, inAmount: String(amountRaw), priceImpactPct: '0.01' };
    },
    buildSwapTx: async () => ({ txBase64: 'ZmFrZQ==', lastValidBlockHeight: 12345 }),
    getBalanceLamports: async () => chain.balanceLamports,
    getTokenBalanceRaw: async () => ({
      raw: chain.tokenRaw,
      decimals: chain.tokenRaw === '0' ? null : chain.tokenDecimals,
    }),
    getSignatureStatusOnce: async () => chain.sigStatus,
    sendAndConfirm: async ({ keypair }) => {
      chain.sent.push({ signer: keypair.publicKey.toBase58() });
      const signature = `FAKEBUY_${chain.sent.length}`;
      if (chain.outcome === 'confirmed') {
        chain.balanceLamports -= 0.05 * SOL;   // roughly: spend leaves the wallet
        return { signature, status: 'confirmed' };
      }
      if (chain.outcome === 'failed') return { signature, status: 'failed', error: 'SlippageToleranceExceeded' };
      return { signature, status: 'unknown' };
    },
  }),
};

// --- inject pg-mem as `pg` ---------------------------------------------------
const { newDb } = require('pg-mem');
const mem = newDb();
mem.public.interceptQueries(sql => {
  if (/\bON CONFLICT\s*\([^)]*\)\s*WHERE\b/i.test(sql)) {
    // pg-mem can't parse partial-index conflict targets, AND its DO NOTHING
    // RETURNING wrongly returns the existing row (real PG returns zero rows —
    // that zero-row result is exactly what releases executeLiveBuy's early
    // return). Emulate real PG by hand: this harness has ONE user and ONE
    // token, so "any active position exists" == "this insert conflicts".
    if (/INSERT INTO positions/i.test(sql)) {
      const { count } = mem.public.one(`SELECT COUNT(*) AS count FROM positions WHERE status IN ('open','pending')`);
      if (Number(count) > 0) return [];
    }
    const rewritten = sql.replace(/(\bON CONFLICT\s*\([^)]*\))\s*WHERE\s+[\s\S]*?\s+DO\b/i, '$1 DO');
    return mem.public.many(rewritten);
  }
  return null;
});
const pgAdapter = mem.adapters.createPg();
require.cache[require.resolve('pg')] = { id: require.resolve('pg'), filename: require.resolve('pg'), loaded: true, exports: pgAdapter };

const CHAT = '888';

let failures = 0;
function check(label, cond, detail) {
  if (cond) { console.log(`  PASS  ${label}`); }
  else { failures++; console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`); }
}

(async () => {
  const pool = require('./db');
  await pool.query(`CREATE TABLE users (id SERIAL PRIMARY KEY, email TEXT UNIQUE NOT NULL)`);

  const app = require('./server');
  const T = app._test;
  for (let i = 0; i < 100 && !T.isDbReady(); i++) await new Promise(r => setTimeout(r, 20));
  if (!T.isDbReady()) throw new Error('schema init failed');

  // Real keypair encrypted at rest — the confirm path exercises the genuine
  // decrypt → sign chain (crypto-utils → bs58 → Keypair).
  const { Keypair } = require('@solana/web3.js');
  const bs58mod = require('bs58');
  const bs58 = bs58mod.default || bs58mod;
  const { encrypt } = require('./crypto-utils');
  const kp = Keypair.generate();
  const MINT = Keypair.generate().publicKey.toBase58();

  const { rows: [u] } = await pool.query(`INSERT INTO users (email) VALUES ('live@local') RETURNING id`);
  await pool.query(
    `INSERT INTO user_wallets (user_id, encrypted_privkey, public_key, sol_balance_cached)
     VALUES ($1, $2, $3, 10)`,
    [u.id, encrypt(bs58.encode(kp.secretKey), process.env.WALLET_ENCRYPTION_KEY), kp.publicKey.toBase58()]);
  await pool.query(
    `INSERT INTO bot_settings (user_id, buy_amount_sol, tp_levels, sl_percent,
                               auto_trade_enabled, paper_mode, min_conviction, max_rug_risk, telegram_chat_id)
     VALUES ($1, 0.05, '[40]'::jsonb, 20, TRUE, FALSE, 65, 35, $2)`, [u.id, CHAT]);

  const scored = { priceUsd: 0.001, marketCap: 500000, symbol: 'TESTCOIN', conviction: 80, rugRiskScore: 10 };
  const signal = { ca: MINT, txHash: 'live-test', wallet: 'WHALE', symbol: 'TESTCOIN', amountUsd: 5000 };
  const mkUser = (over = {}) => ({
    user_id: u.id, buy_amount_sol: 0.05, paper_mode: false, telegram_chat_id: CHAT,
    public_key: kp.publicKey.toBase58(), sol_balance_cached: 10, ...over,
  });

  async function positions() {
    const { rows } = await pool.query(`SELECT * FROM positions WHERE user_id = $1 ORDER BY id`, [u.id]);
    return rows;
  }
  async function reset() {
    await pool.query(`DELETE FROM positions WHERE user_id = $1`, [u.id]);
    tgSent.length = 0;
    chain.quotes = 0;
  }

  console.log('═══ 1. fail-closed: AUTO_TRADE_LIVE_ENABLED unset ═══');
  await T.executeBuy(mkUser(), scored, signal);
  check('no position row', (await positions()).length === 0);
  check('no chain interaction', chain.quotes === 0 && chain.sent.length === 0);

  process.env.AUTO_TRADE_LIVE_ENABLED = 'true';

  console.log('\n═══ 2. AUTO_TRADE_MAX_BUY_SOL cap: skip, DM once ═══');
  await T.executeBuy(mkUser({ buy_amount_sol: 0.2 }), scored, signal);
  check('no position row', (await positions()).length === 0);
  check('no chain interaction', chain.quotes === 0 && chain.sent.length === 0);
  check('over-cap DM sent', tgSent.length === 1 && tgSent[0].text.includes('above the platform cap'),
    JSON.stringify(tgSent.map(m => m.text.slice(0, 40))));
  await T.executeBuy(mkUser({ buy_amount_sol: 0.2 }), scored, signal);
  check('second over-cap does NOT re-DM', tgSent.length === 1);
  await reset();

  console.log('\n═══ 3. stale-cache pre-filter ═══');
  await T.executeBuy(mkUser({ sol_balance_cached: 0.01 }), scored, signal);
  check('broke wallet skipped, no row, no RPC', (await positions()).length === 0 && chain.quotes === 0);
  await reset();

  console.log('\n═══ 4. quote failure releases the reservation ═══');
  chain.quoteFails = true;
  chain.balanceLamports = 1 * SOL;
  await T.executeBuy(mkUser(), scored, signal);
  let rows = await positions();
  check('row created then failed', rows.length === 1 && rows[0].status === 'failed',
    JSON.stringify(rows.map(r => r.status)));
  check('fail_reason says no route', rows.length === 1 && /no route/.test(rows[0].fail_reason || ''), rows[0] && rows[0].fail_reason);
  check('nothing signed', chain.sent.length === 0);
  chain.quoteFails = false;
  await reset();

  console.log('\n═══ 5. hard balance gate: on-chain too low, no signing ═══');
  chain.balanceLamports = 0.05 * SOL;   // buy 0.05 + headroom 0.01 > 0.05
  await T.executeBuy(mkUser(), scored, signal);
  rows = await positions();
  check('row failed with insufficient balance', rows.length === 1 && rows[0].status === 'failed'
    && /insufficient balance/.test(rows[0].fail_reason || ''), rows[0] && `${rows[0].status}: ${rows[0].fail_reason}`);
  check('quote happened but NOTHING signed', chain.quotes === 1 && chain.sent.length === 0,
    `quotes=${chain.quotes} sent=${chain.sent.length}`);
  await reset();

  console.log('\n═══ 6. happy path: confirmed live buy ═══');
  chain.balanceLamports = 1 * SOL;
  chain.outcome = 'confirmed';
  await T.executeBuy(mkUser(), scored, signal);
  rows = await positions();
  check('one row, status open', rows.length === 1 && rows[0].status === 'open',
    JSON.stringify(rows.map(r => r.status)));
  const pos = rows[0];
  check('signed exactly once by user wallet', chain.sent.length === 1 && chain.sent[0].signer === kp.publicKey.toBase58());
  check('tx_hash_buy persisted', pos.tx_hash_buy === 'FAKEBUY_1', pos.tx_hash_buy);
  check('amount_tokens_raw = quote outAmount', String(pos.amount_tokens_raw) === chain.outAmount, String(pos.amount_tokens_raw));
  check('token_decimals stored', Number(pos.token_decimals) === chain.decimals, String(pos.token_decimals));
  check('amount_tokens = raw / 10^decimals', Math.abs(Number(pos.amount_tokens) - Number(chain.outAmount) / 1e6) < 1e-9,
    String(pos.amount_tokens));
  check('entry price recorded > 0', Number(pos.entry_price_usd) > 0, String(pos.entry_price_usd));
  check('paper flag FALSE', pos.paper === false || pos.paper === 'false');
  const { rows: [w] } = await pool.query(`SELECT sol_balance_cached FROM user_wallets WHERE user_id = $1`, [u.id]);
  check('balance cache refreshed from chain', Math.abs(Number(w.sol_balance_cached) - chain.balanceLamports / SOL) < 1e-9,
    `cached=${w.sol_balance_cached} chain=${chain.balanceLamports / SOL}`);
  check('live-buy DM with solscan link', tgSent.length === 1 && tgSent[0].text.includes('Live buy')
    && tgSent[0].text.includes('solscan.io/tx/FAKEBUY_1'), JSON.stringify(tgSent.map(m => m.text.split('\n')[0])));

  console.log('\n═══ 7. duplicate signal while position active ═══');
  const sentBefore = chain.sent.length;
  await T.executeBuy(mkUser(), scored, signal);
  rows = await positions();
  check('still exactly one row', rows.length === 1, JSON.stringify(rows.map(r => r.status)));
  check('no second signing', chain.sent.length === sentBefore);
  await reset();
  chain.sent.length = 0;

  console.log('\n═══ 8. failed tx outcome ═══');
  chain.outcome = 'failed';
  chain.balanceLamports = 1 * SOL;
  await T.executeBuy(mkUser(), scored, signal);
  rows = await positions();
  check('row failed with slippage reason', rows.length === 1 && rows[0].status === 'failed'
    && /Slippage/.test(rows[0].fail_reason || ''), rows[0] && `${rows[0].status}: ${rows[0].fail_reason}`);
  check('tx_hash_buy still recorded (audit)', !!rows[0].tx_hash_buy, rows[0] && rows[0].tx_hash_buy);
  check('no DM on failure (log-only)', tgSent.length === 0, JSON.stringify(tgSent));
  await reset();
  chain.sent.length = 0;

  console.log('\n═══ 9. unknown tx outcome: row stays pending for reconciliation ═══');
  chain.outcome = 'unknown';
  chain.balanceLamports = 1 * SOL;
  await T.executeBuy(mkUser(), scored, signal);
  rows = await positions();
  check('row stays PENDING (never falsely failed)', rows.length === 1 && rows[0].status === 'pending',
    JSON.stringify(rows.map(r => r.status)));
  check('tx_hash_buy set on the pending row', !!rows[0].tx_hash_buy, rows[0] && rows[0].tx_hash_buy);

  // ══════════ STEP 5: reconciliation + live exits (monitorPositions) ══════════
  // monitorPositions gates on AUTO_TRADE_ENABLED at each call; the schedulers
  // armed (or not) at boot, so flipping the env now drives the function
  // directly without starting any loop.
  process.env.AUTO_TRADE_ENABLED = 'true';
  const WSOL = 'So11111111111111111111111111111111111111112';
  const P = await T.getSolPrice();
  if (!(P > 0)) throw new Error('no live SOL price for the WSOL stand-in token');
  console.log(`\n[harness] live SOL price P = $${P} (WSOL stand-in trick, same as paper harness)`);

  const ago = (ms) => new Date(Date.now() - ms);
  async function agePending(ms) {
    await pool.query(`UPDATE positions SET opened_at=$1 WHERE user_id=$2 AND status='pending'`, [ago(ms), u.id]);
  }
  // Seed a LIVE OPEN position directly. Token = WSOL so the monitor's real
  // DexScreener price fetch works; entry is set relative to P to force moves.
  async function seedLiveOpen({ entryMult, raw = '50000000', pnl = 0, hit = '[]' }) {
    const { rows: [r] } = await pool.query(
      `INSERT INTO positions
         (user_id, token_address, token_symbol, entry_price_usd, entry_mc, amount_sol,
          amount_tokens, amount_tokens_raw, token_decimals, status, paper, pnl_sol,
          tp_levels_hit, signal_source, signal_data)
       VALUES ($1,$2,'WSOL',$3,1000000,0.05,$4,$5,6,'open',FALSE,$6,$7::jsonb,'gmgn','{}'::jsonb)
       RETURNING id`,
      [u.id, WSOL, P * entryMult, Number(raw) / 1e6, raw, pnl, hit]);
    return r.id;
  }

  console.log('\n═══ 10. reconcile: tokens arrived late → promote to open ═══');
  // Scenario 9 left a pending row with tx_hash_buy. Age it past the polling
  // window and give the wallet a real token balance.
  await agePending(2 * 60 * 1000);   // 2 min: past MIN_AGE, inside EXPIRE
  chain.tokenRaw = '987654321';
  await T.monitorPositions();
  rows = await positions();
  check('promoted to open', rows.length === 1 && rows[0].status === 'open', JSON.stringify(rows.map(r => r.status)));
  check('size = REAL on-chain balance, not quote estimate', String(rows[0].amount_tokens_raw) === '987654321',
    String(rows[0].amount_tokens_raw));
  check('late-confirm DM sent', tgSent.some(m => m.text.includes('confirmed</b> (late)')),
    JSON.stringify(tgSent.map(m => m.text.split('\n')[0])));
  await reset(); chain.sent.length = 0; chain.tokenRaw = '0';

  console.log('\n═══ 11. reconcile: still ambiguous → left pending ═══');
  await T.executeBuy(mkUser(), scored, signal);        // outcome still 'unknown'
  await agePending(2 * 60 * 1000);                     // > MIN_AGE, < EXPIRE
  chain.sigStatus = 'not_found';                       // no tokens, no proof
  await T.monitorPositions();
  rows = await positions();
  check('row still pending inside ambiguity window', rows.length === 1 && rows[0].status === 'pending',
    JSON.stringify(rows.map(r => r.status)));

  console.log('\n═══ 12. reconcile: provably dead → reservation released ═══');
  await agePending(6 * 60 * 1000);                     // > EXPIRE
  await T.monitorPositions();
  rows = await positions();
  check('released as failed', rows.length === 1 && rows[0].status === 'failed', JSON.stringify(rows.map(r => r.status)));
  check('reason says expired (reconciled)', /expired unlanded \(reconciled\)/.test(rows[0].fail_reason || ''),
    rows[0] && rows[0].fail_reason);
  await reset(); chain.sent.length = 0;

  console.log('\n═══ 13. live SL: full exit, real-SOL P&L ═══');
  chain.outcome = 'confirmed';
  chain.tokenRaw = '50000000';                         // wallet holds all 50 tokens
  chain.outAmount = '30000000';                        // sell quote returns 0.03 SOL
  await seedLiveOpen({ entryMult: 2.0 });              // -50% vs P → SL (sl_percent 20)
  await T.monitorPositions();
  rows = await positions();
  check('closed with exit_reason sl', rows.length === 1 && rows[0].status === 'closed' && rows[0].exit_reason === 'sl',
    JSON.stringify(rows.map(r => `${r.status}/${r.exit_reason}`)));
  check('signed exactly once', chain.sent.length === 1);
  check('pnl_sol = received − basis = 0.03 − 0.05', Math.abs(Number(rows[0].pnl_sol) - (-0.02)) < 1e-9,
    String(rows[0].pnl_sol));
  check('tx_hash_sell persisted', !!rows[0].tx_hash_sell, rows[0] && rows[0].tx_hash_sell);
  check('amount_tokens_raw zeroed', String(rows[0].amount_tokens_raw) === '0', String(rows[0].amount_tokens_raw));
  check('SL DM with solscan link', tgSent.some(m => m.text.includes('Stop-loss') && m.text.includes('solscan.io/tx/')),
    JSON.stringify(tgSent.map(m => m.text.split('\n')[0])));
  await reset(); chain.sent.length = 0;

  console.log('\n═══ 14. live tiered TP: partial exit, raw decrement ═══');
  await pool.query(`UPDATE bot_settings SET tp_levels='[40,100]'::jsonb WHERE user_id=$1`, [u.id]);
  chain.tokenRaw = '50000000';
  chain.outAmount = '40000000';                        // tranche sells for 0.04 SOL
  await seedLiveOpen({ entryMult: 1 / 1.5 });          // +50% vs P → crosses 40, not 100
  await T.monitorPositions();
  rows = await positions();
  check('still open after partial', rows.length === 1 && rows[0].status === 'open', JSON.stringify(rows.map(r => r.status)));
  check('tp_levels_hit records 40', JSON.stringify(rows[0].tp_levels_hit) === '[40]', JSON.stringify(rows[0].tp_levels_hit));
  check('raw halved: 50000000 → 25000000', String(rows[0].amount_tokens_raw) === '25000000', String(rows[0].amount_tokens_raw));
  check('pnl = 0.04 − 0.025 basis-per-level', Math.abs(Number(rows[0].pnl_sol) - 0.015) < 1e-9, String(rows[0].pnl_sol));
  check('partial-TP DM sent', tgSent.some(m => m.text.includes('Partial take-profit')),
    JSON.stringify(tgSent.map(m => m.text.split('\n')[0])));
  await reset(); chain.sent.length = 0;

  console.log('\n═══ 15. sell failure: stays open, one DM, retries next tick ═══');
  chain.outcome = 'failed';
  chain.tokenRaw = '50000000';
  await seedLiveOpen({ entryMult: 2.0 });              // SL condition
  await T.monitorPositions();
  rows = await positions();
  check('position stays open on failed sell', rows.length === 1 && rows[0].status === 'open',
    JSON.stringify(rows.map(r => r.status)));
  check('one attempt, one warning DM', chain.sent.length === 1
    && tgSent.filter(m => m.text.includes('Exit not confirmed')).length === 1,
    `sent=${chain.sent.length} dms=${tgSent.length}`);
  await T.monitorPositions();                          // next tick
  check('retried (second attempt)', chain.sent.length === 2, String(chain.sent.length));
  check('no second warning DM', tgSent.filter(m => m.text.includes('Exit not confirmed')).length === 1,
    JSON.stringify(tgSent.map(m => m.text.split('\n')[0])));
  await reset(); chain.sent.length = 0;

  console.log('\n═══ 16. unknown sell, then clamped retry finalizes on zero balance ═══');
  chain.outcome = 'unknown';
  chain.tokenRaw = '50000000';
  await seedLiveOpen({ entryMult: 2.0 });
  await T.monitorPositions();
  rows = await positions();
  check('stays open after unknown sell', rows.length === 1 && rows[0].status === 'open',
    JSON.stringify(rows.map(r => r.status)));
  check('tx_hash_sell recorded for audit', !!rows[0].tx_hash_sell, rows[0] && rows[0].tx_hash_sell);
  // The ambiguous sell actually LANDED: wallet now holds zero. Next tick must
  // finalize without signing again (the idempotency clamp).
  chain.tokenRaw = '0';
  const attemptsBefore = chain.sent.length;
  await T.monitorPositions();
  rows = await positions();
  check('finalized closed on zero balance', rows.length === 1 && rows[0].status === 'closed',
    JSON.stringify(rows.map(r => r.status)));
  check('NO re-sell (clamp prevented double-sell)', chain.sent.length === attemptsBefore, String(chain.sent.length));
  check('closure DM mentions earlier exit landing', tgSent.some(m => m.text.includes('landed after its confirmation window')),
    JSON.stringify(tgSent.map(m => m.text.split('\n')[0])));

  console.log(`\n${failures === 0 ? '✔ ALL CHECKS PASSED' : `✗ ${failures} CHECK(S) FAILED`}`);
  process.exit(failures === 0 ? 0 : 1);
})().catch(e => { console.error('[harness] FAILED:', e); process.exit(1); });
