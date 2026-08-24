// Telegram DM command harness — ISOLATED (pg-mem, stubbed Telegram client, no
// network sends). Drives the REAL handleTgCommand from server.js and stress-
// tests /settings with malformed input: non-numeric, out-of-bounds, empty args,
// too many TP levels, negatives. Asserts two things per case:
//   1. the reply is a clean rejection (or correct confirmation) — no throw
//   2. bot_settings still holds exactly the expected values (no bad writes)
//
// Run: node test-tgcmd-settings.js
'use strict';
require('dotenv').config({ override: true });

// --- isolate --------------------------------------------------------------
// DATABASE_URL must be SET (ensureCallsSchema early-returns without it) but is
// a decoy — the pg module is replaced by pg-mem below, so nothing is dialed.
process.env.DATABASE_URL = 'postgres://pgmem:pgmem@pgmem.local:5432/pgmem';
process.env.DATABASE_SSL = 'false';
delete process.env.TELEGRAM_BOT_TOKEN;      // schedulers + getUpdates loop stay dark
delete process.env.GMGN_API_KEY;
process.env.AUTO_TRADE_ENABLED = 'false';   // monitor loop dark; handleTgCommand doesn't need it

// --- stub ./telegramBot so replies are captured, not sent ------------------
// tgCmdReply calls postMessage directly; with the real module and no token it
// would throw-and-swallow, hiding the reply text this harness must assert on.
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

// --- inject pg-mem as `pg` (same pattern as test-autotrade-paper.js) -------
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
const pgAdapter = mem.adapters.createPg();
require.cache[require.resolve('pg')] = { id: require.resolve('pg'), filename: require.resolve('pg'), loaded: true, exports: pgAdapter };

const CHAT = '777';           // linked test user's DM chat id
const CHAT_UNLINKED = '999';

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

  const { rows: [u] } = await pool.query(`INSERT INTO users (email) VALUES ('tgcmd@local') RETURNING id`);
  await pool.query(
    `INSERT INTO bot_settings (user_id, buy_amount_sol, tp_levels, sl_percent,
                               auto_trade_enabled, paper_mode, min_conviction, max_rug_risk, telegram_chat_id)
     VALUES ($1, 0.1, '[40,50,100]'::jsonb, 20, TRUE, TRUE, 65, 35, $2)`,
    [u.id, CHAT]);

  // Expected persisted state, updated only when a case SHOULD write.
  const expected = { buy: 0.1, tp: [40, 50, 100], sl: 20 };

  async function currentRow() {
    const { rows: [r] } = await pool.query(
      `SELECT buy_amount_sol, tp_levels, sl_percent FROM bot_settings WHERE user_id = $1`, [u.id]);
    return { buy: Number(r.buy_amount_sol), tp: r.tp_levels.map(Number), sl: Number(r.sl_percent) };
  }

  // One case: send `input`, assert a reply arrived, assert accept/reject by the
  // ✅/⚠️ prefix convention, assert DB matches `expected` (mutated by `applies`).
  async function run(label, input, { rejected, applies, chatId = CHAT, replyHas } = {}) {
    console.log(`\n▶ ${label}: "${input}"`);
    tgSent.length = 0;
    let threw = null;
    try { await T.handleTgCommand(chatId, input); } catch (e) { threw = e; }
    check('no crash', !threw, threw && threw.message);

    const reply = tgSent.length ? tgSent[tgSent.length - 1].text : null;
    check('replied', !!reply);
    if (reply) console.log(`  reply: ${reply.split('\n')[0].slice(0, 100)}`);

    if (rejected === true)  check('rejected cleanly', !!reply && reply.startsWith('⚠️'), `got: ${reply && reply.slice(0, 60)}`);
    if (rejected === false) check('accepted', !!reply && reply.startsWith('✅'), `got: ${reply && reply.slice(0, 60)}`);
    if (replyHas) check(`reply mentions "${replyHas}"`, !!reply && reply.includes(replyHas));

    if (applies) Object.assign(expected, applies);
    const row = await currentRow();
    const same = row.buy === expected.buy && row.sl === expected.sl
      && JSON.stringify(row.tp) === JSON.stringify(expected.tp);
    check('bot_settings match expected', same,
      `db=${JSON.stringify(row)} expected=${JSON.stringify(expected)}`);
  }

  console.log('═══ /settings buy — malformed + bounds ═══');
  await run('non-numeric',        '/settings buy abc',        { rejected: true });
  await run('empty value',        '/settings buy',            { rejected: true });
  await run('zero',               '/settings buy 0',          { rejected: true });
  await run('negative',           '/settings buy -0.5',       { rejected: true });
  await run('below minimum',      '/settings buy 0.0001',     { rejected: true });
  await run('above maximum',      '/settings buy 11',         { rejected: true });
  await run('Infinity',           '/settings buy Infinity',   { rejected: true });
  await run('injection-ish',      "/settings buy 0.05; DROP TABLE bot_settings", { rejected: true });
  await run('valid buy',          '/settings buy 0.05',       { rejected: false, applies: { buy: 0.05 } });

  console.log('\n═══ /settings tp — malformed + bounds ═══');
  await run('non-numeric',        '/settings tp abc',         { rejected: true });
  await run('empty value',        '/settings tp',             { rejected: true });
  await run('all negative',       '/settings tp -10,-20',     { rejected: true });
  await run('zero level',         '/settings tp 0',           { rejected: true });
  await run('over 10000%',        '/settings tp 99999',       { rejected: true });
  await run('too many levels (8)', '/settings tp 10,20,30,40,50,60,70,80',
    { rejected: false, applies: { tp: [10, 20, 30, 40, 50, 60] }, replyHas: 'Max 6 levels' });
  await run('dupes deduped',      '/settings tp 40,40,50',    { rejected: false, applies: { tp: [40, 50] } });
  await run('spaces tolerated',   '/settings tp 40, 50, 100', { rejected: false, applies: { tp: [40, 50, 100] } });

  console.log('\n═══ /settings sl — malformed + bounds ═══');
  await run('non-numeric',        '/settings sl abc',         { rejected: true });
  await run('empty value',        '/settings sl',             { rejected: true });
  await run('zero',               '/settings sl 0',           { rejected: true });
  await run('negative',           '/settings sl -5',          { rejected: true });
  await run('above 95',           '/settings sl 96',          { rejected: true });
  await run('valid sl',           '/settings sl 25',          { rejected: false, applies: { sl: 25 } });

  console.log('\n═══ dispatch edges ═══');
  await run('unknown setting field', '/settings foo 1',       { rejected: true, replyHas: 'buy, tp, sl' });
  await run('bare /settings shows state', '/settings',        { replyHas: 'auto-trade settings' });
  await run('unknown command',    '/frobnicate',              { replyHas: 'Unknown command' });
  await run('unlinked chat',      '/settings buy 5',          { chatId: CHAT_UNLINKED, replyHas: 'private beta' });
  await run('/start welcome (linked)', '/start',              { replyHas: 'Welcome to AlphaDegen' });
  check('welcome points to /wallet', tgSent[tgSent.length - 1].text.includes('/wallet'));
  check('welcome mentions smart-money signals', tgSent[tgSent.length - 1].text.includes('smart-money signals'));
  check('welcome mentions private beta', tgSent[tgSent.length - 1].text.includes('private beta'));
  await run('/start welcome (unlinked, no lock icon)', '/start', { chatId: CHAT_UNLINKED, replyHas: 'Welcome to AlphaDegen' });
  check('unlinked /start still says invite-only', tgSent[tgSent.length - 1].text.includes('invite-only'));
  check('unlinked /start is friendly (no 🔒 lead)', !tgSent[tgSent.length - 1].text.startsWith('🔒'));

  // ═══ /paper off confirm-gate (step 6) ═══
  // paper_mode isn't in the `expected` buy/tp/sl snapshot, so assert on it
  // directly. Seeded TRUE; AUTO_TRADE_LIVE_ENABLED is unset in this harness.
  console.log('\n═══ /paper confirm gate ═══');
  async function paperMode() {
    const { rows: [r] } = await pool.query(`SELECT paper_mode FROM bot_settings WHERE user_id = $1`, [u.id]);
    return r.paper_mode;
  }
  await run('bare /paper shows state',  '/paper',             { replyHas: 'currently' });
  await run('/paper off alone warns',   '/paper off',         { rejected: true, replyHas: '/paper off confirm' });
  check('paper_mode NOT flipped by warning', (await paperMode()) === true);
  await run('/paper off confirm flips', '/paper off confirm', { replyHas: 'Paper mode OFF' });
  check('paper_mode now false', (await paperMode()) === false);
  check('reply states this account is not live-authorized', tgSent[tgSent.length - 1].text.includes('not authorized for live trading'));
  await run('/paper on immediate (no confirm)', '/paper on',  { replyHas: 'Paper mode ON' });
  check('paper_mode back to true', (await paperMode()) === true);

  // ═══ /wallet mode line (step 6) ═══
  // Wallet row seeded directly (no WALLET_ENCRYPTION_KEY needed);
  // AUTO_TRADE_ENABLED=false here → cached-balance path, "(cached)" label.
  console.log('\n═══ /wallet mode line ═══');
  await pool.query(
    `INSERT INTO user_wallets (user_id, encrypted_privkey, public_key, sol_balance_cached)
     VALUES ($1, 'test-encrypted', 'WalletPubKey1111', 2.5)`, [u.id]);
  await run('paper user sees paper mode line', '/wallet',     { replyHas: '📝 Paper' });
  check('cached label shown (no RPC in harness)', tgSent[tgSent.length - 1].text.includes('(cached)'));
  check('balance rendered', tgSent[tgSent.length - 1].text.includes('2.5000 SOL'));
  await pool.query(`UPDATE bot_settings SET paper_mode = FALSE WHERE user_id = $1`, [u.id]);
  await run('live user sees LIVE + unauthorized note', '/wallet', { replyHas: '💸 LIVE' });
  check('unauthorized account noted', tgSent[tgSent.length - 1].text.includes('authorized for live trading'));
  await pool.query(`UPDATE bot_settings SET paper_mode = TRUE WHERE user_id = $1`, [u.id]);

  console.log(`\n${failures === 0 ? '✔ ALL CHECKS PASSED' : `✗ ${failures} CHECK(S) FAILED`}`);
  process.exit(failures === 0 ? 0 : 1);
})().catch(e => { console.error('[harness] FAILED:', e); process.exit(1); });
