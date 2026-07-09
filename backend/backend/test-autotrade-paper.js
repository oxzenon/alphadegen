// Paper-mode auto-trade end-to-end harness — ISOLATED, no real DB, no network
// writes, no Telegram sends. Drives the REAL executeBuy / monitorPositions /
// closePosition from server.js against an in-memory Postgres (pg-mem), so the
// entry math, TP/SL exit logic, and pnl_sol are exercised as they run in prod.
//
// Determinism trick (no price stubbing): the seeded position's token IS WSOL, so
// monitorPositions' live-price fetch returns the SOL price P. We read P up-front
// and pin entry_price_usd to force the move we want:
//   TP scenario: entry = P * 0.5  → current ≈ +100% → crosses tp_levels
//   SL scenario: entry = P * 2.0  → current ≈ -50%  → below sl_percent
//
// Run: node test-autotrade-paper.js
'use strict';
require('dotenv').config({ override: true });

// --- isolate: no real DB, no Telegram, arm the bot ---------------------------
// DATABASE_URL must be SET (ensureCallsSchema early-returns without it and
// callsDbReady never flips), but the value is a decoy: the pg module is replaced
// by pg-mem below, so the connection string is never dialed. The fake host also
// doesn't match db.js's SSL auto-detect regex.
process.env.DATABASE_URL = 'postgres://pgmem:pgmem@pgmem.local:5432/pgmem';
process.env.DATABASE_SSL = 'false';
delete process.env.TELEGRAM_BOT_TOKEN;      // notifyAutoTrade → no-op (no token)
delete process.env.GMGN_API_KEY;            // gmgn poller stays dark
process.env.AUTO_TRADE_ENABLED = 'true';
process.env.WALLET_ENCRYPTION_KEY = process.env.WALLET_ENCRYPTION_KEY
  || require('crypto').randomBytes(32).toString('hex');   // 64 hex chars

const WSOL = 'So11111111111111111111111111111111111111112';

// --- inject pg-mem as the `pg` module BEFORE anything requires ./db ----------
const { newDb } = require('pg-mem');
const mem = newDb();
// pg-mem can't parse Postgres's partial-index conflict target
// (`ON CONFLICT (cols) WHERE status = 'open' DO ...`). The server SQL is correct
// for real PG, so rewrite it here instead: drop the WHERE (harness deletes all
// positions between scenarios, so full-vs-partial uniqueness is equivalent).
mem.public.interceptQueries(sql => {
  if (/\bON CONFLICT\s*\([^)]*\)\s*WHERE\b/i.test(sql)) {
    const rewritten = sql.replace(/(\bON CONFLICT\s*\([^)]*\))\s*WHERE\s+[\s\S]*?\s+DO\b/i, '$1 DO');
    return mem.public.many(rewritten);
  }
  return null; // not ours — let pg-mem run it normally
});
const pgAdapter = mem.adapters.createPg();
require.cache[require.resolve('pg')] = { id: require.resolve('pg'), filename: require.resolve('pg'), loaded: true, exports: pgAdapter };

(async () => {
  // Pool the app will use (same singleton ./db returns).
  const pool = require('./db');

  // Pre-create `users` — ensureCallsSchema (runs on server require) creates
  // positions with a FK to users(id), so the table must exist first.
  await pool.query(`CREATE TABLE users (id SERIAL PRIMARY KEY, email TEXT UNIQUE NOT NULL)`);

  // Booting server.js kicks off the schema-init IIFE (ensureCallsSchema) which
  // creates user_wallets / bot_settings / positions and flips callsDbReady.
  const app = require('./server');
  const T = app._test;

  // Wait for schema init to finish (pg-mem is in-memory → sub-second).
  for (let i = 0; i < 100 && !T.isDbReady(); i++) await new Promise(r => setTimeout(r, 20));
  if (!T.isDbReady()) throw new Error('callsDbReady never became true — schema init failed');
  console.log('[harness] schema ready, callsDbReady =', T.isDbReady());

  const P = await T.getSolPrice();
  if (!(P > 0)) throw new Error('could not get a live SOL price for the WSOL stand-in token');
  console.log(`[harness] live SOL price P = $${P}`);

  // Seed one user + wallet + bot_settings. paper_mode=true, armed, sane levels.
  const { rows: [u] } = await pool.query(`INSERT INTO users (email) VALUES ($1) RETURNING id`, ['papertest@local']);
  await pool.query(
    `INSERT INTO user_wallets (user_id, encrypted_privkey, public_key, sol_balance_cached)
     VALUES ($1,$2,$3,$4)`,
    [u.id, 'test-encrypted', 'TestPubKey1111', 10]);
  await pool.query(
    `INSERT INTO bot_settings
       (user_id, buy_amount_sol, tp_levels, sl_percent, auto_trade_enabled, paper_mode, min_conviction, max_rug_risk, telegram_chat_id)
     VALUES ($1,$2,$3::jsonb,$4,TRUE,TRUE,$5,$6,NULL)`,
    [u.id, 0.1, JSON.stringify([40, 50, 100]), 20, 65, 35]);
  console.log(`[harness] seeded user #${u.id}: buy 0.1 SOL, TP [40,50,100], SL 20%, paper_mode=true\n`);

  const buildUser = () => ({
    user_id: u.id, buy_amount_sol: 0.1, paper_mode: true, telegram_chat_id: null,
  });

  // Helper: run one scenario. entryMult sets entry relative to P to force the move.
  async function scenario(label, entryMult) {
    console.log(`\n═══════════ ${label} (entry = P × ${entryMult}) ═══════════`);
    const scored = { priceUsd: P, marketCap: 25_000_000, symbol: 'WSOL', conviction: 80, rugRiskScore: 10 };
    const signal = { ca: WSOL, txHash: 'paper-'+label, wallet: 'WHALE_TEST', symbol: 'WSOL', amountUsd: 1234 };

    // 1) Real PAPER BUY (executeBuy inserts entry = scored.priceUsd = P).
    await T.executeBuy(buildUser(), scored, signal);

    // 2) Simulate that price has since moved: rewrite entry to force TP or SL.
    //    (In prod the price moves; here we move the entry — same gainPct math.)
    const forcedEntry = P * entryMult;
    await pool.query(`UPDATE positions SET entry_price_usd=$1 WHERE user_id=$2 AND status='open'`, [forcedEntry, u.id]);
    const { rows: [before] } = await pool.query(`SELECT * FROM positions WHERE user_id=$1 AND status='open'`, [u.id]);
    console.log(`[harness] open position: entry=$${Number(before.entry_price_usd)}  amount_tokens=${Number(before.amount_tokens)}  (current price ≈ $${P} → ${(((P/forcedEntry)-1)*100).toFixed(1)}%)`);

    // 3) Real monitor tick → should fire TP or SL and close via closePosition.
    await T.monitorPositions();

    // 4) Inspect the closed row + hand-check pnl_sol.
    const { rows: [after] } = await pool.query(`SELECT * FROM positions WHERE user_id=$1 ORDER BY id DESC LIMIT 1`, [u.id]);
    const entry = Number(after.entry_price_usd), exit = Number(after.exit_price_usd);
    const boughtTokens = Number(before.amount_tokens);
    console.log(`[result] status=${after.status} exit_reason=${after.exit_reason} exit_price=$${exit}`);
    console.log(`[result] pnl_sol (stored) = ${Number(after.pnl_sol)}`);

    // Independent recompute of the FINAL tranche's pnl for a sanity anchor.
    // (TP sells in tranches; SL is a single full exit. We verify the SL case
    // exactly and sanity-bound the TP case.)
    if (after.exit_reason === 'sl') {
      const expected = (boughtTokens * exit - boughtTokens * entry) / P;
      console.log(`[check] SL full-exit expected pnl_sol = (${boughtTokens}*${exit} - ${boughtTokens}*${entry})/${P} = ${expected}`);
      console.log(`[check] ${Math.abs(expected - Number(after.pnl_sol)) < 1e-6 ? 'MATCH ✓' : 'MISMATCH ✗'}`);
      console.log(`[check] pnl_sol < 0 (a loss)? ${Number(after.pnl_sol) < 0 ? 'YES ✓' : 'NO ✗'}`);
    } else if (after.exit_reason === 'tp') {
      console.log(`[check] TP closed; pnl_sol > 0 (a gain)? ${Number(after.pnl_sol) > 0 ? 'YES ✓' : 'NO ✗'}`);
      console.log(`[check] tp_levels_hit = ${JSON.stringify(after.tp_levels_hit)}`);
    }
    // Reset for next scenario (close any leftover, clear rows).
    await pool.query(`DELETE FROM positions WHERE user_id=$1`, [u.id]);
  }

  await scenario('TP scenario', 0.4);   // entry low → +150% → take-profit (clears all tiers)
  await scenario('SL scenario', 2.0);   // entry high → -50% → stop-loss

  console.log('\n[harness] done.');
  process.exit(0);
})().catch(e => { console.error('[harness] FAILED:', e); process.exit(1); });
