// Repair-script harness — ISOLATED (pg-mem, no network, no Telegram).
//
// repair-pnl.js rewrites a real trade ledger, so the thing that must be proven
// is not "it flags rows" but "it flags the RIGHT rows and cannot reach a live
// one". The fixtures are the actual production numbers from the bug report:
//
//   CTO     1 SOL in, +926.9772 SOL out on a +500% trigger   → must flag
//   FRIES   1 SOL in, +174590.9875 SOL out on a +500% trigger → must flag
//   ZECBALL 1 SOL in, +4.9998 SOL out on a +500% trigger      → must NOT flag
//
// ZECBALL is the important one. It ran through the identical broken code path on
// the same day; it came out correct only because its pools sat within 1.9x of
// each other. A detector that flags it too would be reading "this trade was
// made while the bug existed", not "this number is wrong" — and would erase the
// founder's real track record along with the fiction.
//
// Run: node test-repair-pnl.js
'use strict';
require('dotenv').config({ override: true });

// --- isolate ---------------------------------------------------------------
// DATABASE_URL must be SET (ensureCallsSchema early-returns without it) but is a
// decoy — pg is replaced by pg-mem below, so nothing is dialed.
process.env.DATABASE_URL = 'postgres://pgmem:pgmem@pgmem.local:5432/pgmem';
process.env.DATABASE_SSL = 'false';
// '' not delete: server.js runs dotenv.config() at require time and dotenv
// re-injects any key ABSENT from process.env straight out of .env, re-arming the
// real scanner and GMGN poller mid-test. dotenv never overwrites a key that
// already EXISTS, so falsy-but-present is the only way to keep a scheduler dark.
process.env.TELEGRAM_BOT_TOKEN = '';
process.env.GMGN_API_KEY = '';
process.env.AUTO_TRADE_ENABLED = 'false';
process.env.AUTO_TRADE_LIVE_ENABLED = '';
process.env.TG_REPORTS_ENABLED = 'false';
process.env.WALLET_ENCRYPTION_KEY = 'ab'.repeat(32);

// --- stub undici: nothing may leave the machine ----------------------------
const strayCalls = [];
const undiciPath = require.resolve('undici');
require.cache[undiciPath] = {
  id: undiciPath, filename: undiciPath, loaded: true,
  exports: {
    Agent: class Agent { constructor(opts) { this.opts = opts; } },
    fetch: async (url) => {
      strayCalls.push(String(url));
      return { ok: false, status: 500, json: async () => ({}) };
    },
  },
};

// --- inject pg-mem as `pg` -------------------------------------------------
const { newDb } = require('pg-mem');
const mem = newDb();
mem.public.interceptQueries(sql => {
  // pg-mem can't parse partial-index conflict targets; rewrite (harness-only).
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

const DAY = 86400000;
let failures = 0;
function check(label, cond, detail) {
  if (cond) { console.log(`  PASS  ${label}`); }
  else { failures++; console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`); }
}
const near = (a, b, eps = 1e-4) => Math.abs(a - b) < eps;

// Swallow the script's own console output during a driven run — the harness
// prints its own assertions and the full table would bury them.
async function quietly(fn) {
  const real = console.log;
  console.log = () => {};
  try { return await fn(); } finally { console.log = real; }
}

(async () => {
  const pool = require('./db');
  await pool.query(`CREATE TABLE users (id SERIAL PRIMARY KEY, email TEXT UNIQUE NOT NULL)`);

  const app = require('./server');
  const T = app._test;
  for (let i = 0; i < 100 && !T.isDbReady(); i++) await new Promise(r => setTimeout(r, 20));
  if (!T.isDbReady()) throw new Error('schema init failed');

  const repair = require('./repair-pnl');

  const { rows: [u] } = await pool.query(
    `INSERT INTO users (email) VALUES ('victim@local') RETURNING id`);
  const userId = u.id;
  // 500% single-level TP — what the founder's account was actually running.
  await pool.query(
    `INSERT INTO bot_settings (user_id, telegram_chat_id, tp_levels, sl_percent, paper_balance_sol)
     VALUES ($1, '999', '[500]', 20, $2)`,
    [userId, 175602]);   // the corrupted balance from the screenshots

  const SOL_USD = 200;
  let seq = 0;
  // amount_tokens is derived so the implied-SOL-price rule (C) sees a SANE $200
  // on every fixture — otherwise every row would trip rule C and the test would
  // prove nothing about rules A and B.
  async function seed({ sym, pnl, amount = 1, entry = 0.001, exitUsd = null,
                        status = 'closed', exit = 'tp', hit = '[500]', paper = true,
                        tokens = null, closedAt = Date.now() - DAY }) {
    const amountTokens = tokens === null ? (amount * SOL_USD) / entry : tokens;
    const { rows } = await pool.query(
      `INSERT INTO positions (user_id, token_address, token_symbol, amount_sol, amount_tokens,
                              entry_price_usd, exit_price_usd, status, paper, exit_reason,
                              pnl_sol, tp_levels_hit, opened_at, closed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14) RETURNING id`,
      [userId, `MINT${++seq}`, sym, amount, amountTokens, entry,
       exitUsd === null ? entry * (1 + pnl / amount) : exitUsd,
       status, paper, status === 'closed' ? exit : null, pnl, hit,
       new Date(closedAt - DAY), status === 'closed' ? new Date(closedAt) : null]);
    return rows[0].id;
  }

  // ── The three production fixtures ────────────────────────────────────────
  const idCto   = await seed({ sym: 'CTO',     pnl: 926.9772 });
  const idFries = await seed({ sym: 'FRIES',   pnl: 174590.9875 });
  const idZec   = await seed({ sym: 'ZECBALL', pnl: 4.9998 });

  // ── Rows that must survive: legitimate outcomes ──────────────────────────
  // A real stop-loss. Deeper than the 20% stop because the price gapped — a rug
  // does that between ticks. Flagging this would quietly delete real losses,
  // which is the one error that makes a bad strategy look good.
  const idSl = await seed({ sym: 'RUGGED', pnl: -0.93, exit: 'sl', hit: '[]' });
  // A genuine gap-up: +1400% realized against a +500% trigger = 2.8x overshoot.
  // Under the 10x default this is a WIN, not a bug — the monitor polls, so price
  // really can run past a level before the sell fires.
  const idGap = await seed({ sym: 'GAPPER', pnl: 14.0 });
  // An exactly-on-target exit.
  const idOk = await seed({ sym: 'CLEAN', pnl: 5.0 });

  // ── Rows that must be caught by rules A and C specifically ───────────────
  // Lost more than the stake — physically impossible, price floors at zero.
  const idImposs = await seed({ sym: 'IMPOSSIBLE', pnl: -3.4, exit: 'sl', hit: '[]' });
  // A stop-loss that made money: a flat contradiction regardless of magnitude.
  const idSlPos = await seed({ sym: 'BACKWARDS', pnl: 0.4, exit: 'sl', hit: '[]' });
  // priceNative read where priceUsd belonged: SOL priced at ~$1 instead of ~$200.
  // P&L is modest, so ONLY rule C can catch this one.
  const idUnit = await seed({ sym: 'UNITERR', pnl: 0.6, tokens: (1 * 1) / 0.001 });

  // The sub-guard case — the one rule B exists for. Rule A's 100x tick guard
  // only fires above +10000%, which on a +500% trigger is 20x overshoot. A row
  // at 15x (+75 SOL where +5 is correct) sits UNDER rule A and is caught by the
  // trigger comparison alone. Same shape as the 50x decoy in
  // test-autotrade-quote.js: the corruption that is too small to look impossible
  // is exactly the corruption that survives a magnitude check.
  const idSubGuard = await seed({ sym: 'SUBGUARD', pnl: 75.0 });

  // ── A LIVE row with absurd P&L — must be untouchable ─────────────────────
  // Live P&L comes from the Jupiter swap's actual outAmount (real on-chain SOL),
  // so it is ground truth even when it looks insane. The script must not reach it.
  const idLive = await seed({ sym: 'LIVEWIN', pnl: 900.5, paper: false });

  console.log('\nclassify() — the three production fixtures\n');

  const levels = [500];
  const cls = async (id) => {
    const { rows } = await pool.query(`SELECT * FROM positions WHERE id = $1`, [id]);
    return repair.classify(rows[0], levels);
  };

  const rCto = await cls(idCto), rFries = await cls(idFries), rZec = await cls(idZec);
  check('CTO (+926.98 on 1 SOL, +500% trigger) is flagged', rCto.reasons.length > 0);
  check('CTO ratio is ~185x the trigger', near(rCto.ratio, 185.395, 0.01),
        `got ${rCto.ratio}`);
  check('FRIES (+174590.99) is flagged', rFries.reasons.length > 0);
  check('FRIES trips the impossible-magnitude rule too',
        rFries.reasons.some(x => x.startsWith('impossible')), rFries.reasons.join(' | '));
  check('ZECBALL (+4.9998) is NOT flagged — same bug window, correct number',
        rZec.reasons.length === 0, rZec.reasons.join(' | '));
  check('ZECBALL ratio is ~1.0x (landed on its trigger)', near(rZec.ratio, 1.0, 0.01),
        `got ${rZec.ratio}`);

  console.log('\nclassify() — legitimate rows survive\n');

  const rSl = await cls(idSl), rGap = await cls(idGap), rOk = await cls(idOk);
  check('a real -93% stop-loss is NOT flagged (rugs gap through the stop)',
        rSl.reasons.length === 0, rSl.reasons.join(' | '));
  check('a genuine gap-up (+1400% on a +500% trigger, 2.8x) is NOT flagged',
        rGap.reasons.length === 0, rGap.reasons.join(' | '));
  check('an exactly-on-target +500% exit is NOT flagged',
        rOk.reasons.length === 0, rOk.reasons.join(' | '));

  console.log('\nclassify() — rule B catches what rule A cannot\n');

  const rSub = await cls(idSubGuard);
  check('a 15x-overshoot row (+75 SOL where +5 is right) is flagged',
        rSub.reasons.length > 0, rSub.reasons.join(' | '));
  check('...by the TRIGGER comparison, not the magnitude guard',
        rSub.reasons.some(x => x.startsWith('overshoot')) &&
        !rSub.reasons.some(x => x.startsWith('impossible')), rSub.reasons.join(' | '));

  console.log('\nclassify() — rules A and C fire on their own\n');

  const rImposs = await cls(idImposs), rSlPos = await cls(idSlPos), rUnit = await cls(idUnit);
  check('losing more than the stake is flagged as impossible',
        rImposs.reasons.some(x => x.startsWith('impossible')), rImposs.reasons.join(' | '));
  check("a stop-loss with positive P&L is flagged as a contradiction",
        rSlPos.reasons.some(x => x.startsWith('contradiction')), rSlPos.reasons.join(' | '));
  check('a ~$1 implied SOL price is flagged as a unit error',
        rUnit.reasons.some(x => x.startsWith('unit error')), rUnit.reasons.join(' | '));
  check('the unit-error row is caught by rule C ALONE (its P&L looks normal)',
        rUnit.reasons.length === 1, rUnit.reasons.join(' | '));

  console.log('\nthreshold is a knob, not a constant\n');

  const rGapTight = repair.classify(
    (await pool.query(`SELECT * FROM positions WHERE id = $1`, [idGap])).rows[0], levels, 2);
  check('--overshoot 2 DOES flag the 2.8x gap-up (tolerance is tunable)',
        rGapTight.reasons.some(x => x.startsWith('overshoot')));

  console.log('\ndry run writes nothing\n');

  await quietly(() => repair.main([]));
  const { rows: afterDry } = await pool.query(
    `SELECT COUNT(*)::int AS c FROM positions WHERE pnl_suspect = TRUE`);
  check('dry run flagged 0 rows', afterDry[0].c === 0, `got ${afterDry[0].c}`);
  const { rows: balDry } = await pool.query(
    `SELECT paper_balance_sol FROM bot_settings WHERE user_id = $1`, [userId]);
  check('dry run left the corrupted balance alone',
        near(Number(balDry[0].paper_balance_sol), 175602), `got ${balDry[0].paper_balance_sol}`);

  console.log('\n--apply quarantines and rebuilds the balance\n');

  await quietly(() => repair.main(['--apply']));

  const flaggedOf = async (id) => {
    const { rows } = await pool.query(`SELECT pnl_suspect, pnl_sol FROM positions WHERE id = $1`, [id]);
    return rows[0];
  };
  check('CTO is now quarantined',    (await flaggedOf(idCto)).pnl_suspect === true);
  check('FRIES is now quarantined',  (await flaggedOf(idFries)).pnl_suspect === true);
  check('SUBGUARD is now quarantined', (await flaggedOf(idSubGuard)).pnl_suspect === true);
  check('ZECBALL is NOT quarantined',(await flaggedOf(idZec)).pnl_suspect === false);
  check('the real stop-loss is NOT quarantined', (await flaggedOf(idSl)).pnl_suspect === false);
  check('the gap-up win is NOT quarantined',     (await flaggedOf(idGap)).pnl_suspect === false);

  // The evidence survives — this is why it flags instead of nulling.
  check('the flagged row KEEPS its original pnl_sol for forensics',
        near(Number((await flaggedOf(idCto)).pnl_sol), 926.9772),
        `got ${(await flaggedOf(idCto)).pnl_sol}`);

  console.log('\nlive rows are unreachable\n');

  const live = await flaggedOf(idLive);
  check('the live +900.5 SOL row was NOT flagged despite an absurd ratio',
        live.pnl_suspect === false);
  check('the live row kept its P&L untouched', near(Number(live.pnl_sol), 900.5));

  console.log('\nbalance replay\n');

  // Survivors: ZECBALL +4.9998, RUGGED -0.93, GAPPER +14.0, CLEAN +5.0.
  // BACKWARDS/IMPOSSIBLE/UNITERR are quarantined, CTO and FRIES are quarantined,
  // LIVEWIN is not paper. Nothing is open. So: 100 + 23.0698 = 123.0698.
  const expected = 100 + 4.9998 - 0.93 + 14.0 + 5.0;
  const { rows: balAfter } = await pool.query(
    `SELECT paper_balance_sol FROM bot_settings WHERE user_id = $1`, [userId]);
  check(`balance replayed to ${expected.toFixed(4)} SOL (was 175602)`,
        near(Number(balAfter[0].paper_balance_sol), expected),
        `got ${balAfter[0].paper_balance_sol}`);

  console.log('\n--unflag reverses a false positive\n');

  // Assert the starting state, or this whole section passes vacuously against a
  // row that was never flagged — which is exactly how the ANY($1::int[]) write
  // bug hid here the first time.
  check('(precondition) CTO is quarantined before --unflag',
        (await flaggedOf(idCto)).pnl_suspect === true);
  await quietly(() => repair.main(['--apply', '--unflag', String(idCto)]));
  check('CTO is un-quarantined after --unflag', (await flaggedOf(idCto)).pnl_suspect === false);
  check('its P&L is still the original value', near(Number((await flaggedOf(idCto)).pnl_sol), 926.9772));
  // Put it back for the report assertions below.
  await pool.query(`UPDATE positions SET pnl_suspect = TRUE WHERE id = $1`, [idCto]);

  console.log('\nreports exclude quarantined rows\n');

  const fromMs = Date.now() - 3 * DAY;
  const toMs = Date.now() + DAY;
  const rep = await T.buildTradeReport(userId, fromMs, toMs);

  check('report counts only the 4 surviving paper trades', rep.paper.trades === 4,
        `got ${rep.paper.trades}`);
  check('report counts 6 quarantined rows separately', rep.paper.suspect === 6,
        `got ${rep.paper.suspect}`);
  check('report P&L excludes the fiction', near(rep.paper.pnl, 23.0698),
        `got ${rep.paper.pnl}`);
  check('the +174590 row is not the "best" trade', rep.paper.best && rep.paper.best.sym === 'GAPPER',
        rep.paper.best && rep.paper.best.sym);
  check('volume counts only surviving trades', near(rep.paper.volume, 4),
        `got ${rep.paper.volume}`);
  check('the live track still sees its own trade', rep.live.trades === 1, `got ${rep.live.trades}`);

  const text = T.formatTradeReport('daily', 'test window', {
    ...rep, fromMs, openRealized: rep.openRealized, open: rep.open });
  check('the report tells the reader rows were withdrawn', /6 trades excluded/.test(text),
        text.split('\n').filter(l => l.includes('excluded')).join(' | '));
  check('the report does not print the fabricated number', !/174590/.test(text));

  console.log('\nisolation\n');
  check('no network calls escaped', strayCalls.length === 0, strayCalls.slice(0, 3).join(', '));

  console.log('');
  if (failures) { console.log(`${failures} check(s) FAILED\n`); process.exit(1); }
  console.log('All checks passed.\n');
  process.exit(0);
})().catch(err => { console.error('\nharness crashed:', err); process.exit(1); });
