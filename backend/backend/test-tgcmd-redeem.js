// Invite-code harness — ISOLATED (pg-mem, stubbed Telegram, no network sends).
// Drives the REAL handleTgCommand from server.js through the whole /redeem and
// /gencode surface. Asserts the things that would actually hurt in production:
//
//   1. An unlinked chat can run /redeem and NOTHING else.
//   2. A code is single-use, and racing two chats for one code admits exactly one.
//   3. Every code-shaped rejection returns the SAME generic message (a prober and
//      a tester who fat-fingered learn the same thing).
//   4. Redeeming links the chat, creates a wallet, and authorizes live mode —
//      but leaves paper_mode TRUE, so nothing can spend SOL on its own.
//   5. /gencode works for an ADMIN_EMAILS chat and is invisible to everyone else.
//   6. A failure AFTER the code is claimed releases it (no locked-out tester).
//
// Run: node test-tgcmd-redeem.js
'use strict';
require('dotenv').config({ override: true });

// --- isolate --------------------------------------------------------------
// DATABASE_URL must be SET (ensureCallsSchema early-returns without it) but is
// a decoy — the pg module is replaced by pg-mem below, so nothing is dialed.
process.env.DATABASE_URL = 'postgres://pgmem:pgmem@pgmem.local:5432/pgmem';
process.env.DATABASE_SSL = 'false';
// '' NOT delete. server.js runs dotenv.config() at require time, and dotenv
// re-injects any key ABSENT from process.env straight out of .env — deleting
// these re-armed the real trending scanner, which then posted a channel message
// into the shared tgSent buffer mid-test and clobbered the "last reply" every
// assertion below reads. dotenv never overwrites a key that already EXISTS, so
// falsy-but-present is the only reliable way to keep a scheduler dark.
process.env.TELEGRAM_BOT_TOKEN = '';        // schedulers + getUpdates loop stay dark
process.env.GMGN_API_KEY = '';
process.env.AUTO_TRADE_ENABLED = 'false';   // monitor dark; handleTgCommand doesn't need it
// MUST be falsy: it's the global override that would authorize live for everyone
// and mask the per-user live_authorized_at assertions below.
process.env.AUTO_TRADE_LIVE_ENABLED = '';
// Real key — /redeem creates a real encrypted wallet through generateUserWallet.
process.env.WALLET_ENCRYPTION_KEY = 'ab'.repeat(32);

// --- stub ./telegramBot so replies are captured, not sent ------------------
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

// ADMIN_EMAILS is a hardcoded Set in server.js — use a real entry so the
// /gencode authorization path is exercised rather than stubbed.
const ADMIN_EMAIL  = 'oxzenon001@gmail.com';
const TESTER_EMAIL = 'tester@local';
const CHAT_ADMIN   = '111';
const CHAT_TESTER  = '222';
const CHAT_OTHER   = '333';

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

  const { rows: [admin] } = await pool.query(
    `INSERT INTO users (email) VALUES ($1) RETURNING id`, [ADMIN_EMAIL]);
  const { rows: [tester] } = await pool.query(
    `INSERT INTO users (email) VALUES ($1) RETURNING id`, [TESTER_EMAIL]);

  // The founder is linked by hand (link-me.sh / api/debug/link-tg) — that's the
  // documented bootstrap, and it's what lets /gencode recognize them.
  await pool.query(
    `INSERT INTO bot_settings (user_id, telegram_chat_id) VALUES ($1, $2)`,
    [admin.id, CHAT_ADMIN]);

  // Send one command, return the last reply text.
  async function send(chatId, input) {
    tgSent.length = 0;
    await T.handleTgCommand(chatId, input);
    return tgSent.length ? tgSent[tgSent.length - 1].text : null;
  }
  async function settingsRow(userId) {
    const { rows } = await pool.query(
      `SELECT telegram_chat_id, paper_mode, live_authorized_at, auto_trade_enabled
         FROM bot_settings WHERE user_id = $1`, [userId]);
    return rows[0] || null;
  }
  async function codeRow(code) {
    const { rows } = await pool.query(
      `SELECT redeemed_by_user_id, redeemed_chat_id, redeemed_at, revoked_at
         FROM access_codes WHERE code = $1`, [code]);
    return rows[0] || null;
  }

  console.log('═══ unlinked chat: /redeem is the ONLY door ═══');
  let r = await send(CHAT_TESTER, '/wallet');
  check('/wallet blocked for unlinked chat', !!r && r.includes('private beta'), r && r.slice(0, 70));
  check('brush-off advertises /redeem', !!r && r.includes('/redeem'));
  r = await send(CHAT_TESTER, '/start');
  check('/start is friendly (no lock lead)', !!r && !r.startsWith('🔒'));
  check('/start explains how to redeem', !!r && r.includes('/redeem'));
  r = await send(CHAT_TESTER, '/positions');
  check('/positions blocked for unlinked chat', !!r && r.includes('private beta'));
  check('no bot_settings row created by blocked commands', (await settingsRow(tester.id)) === null);

  console.log('\n═══ /redeem argument handling ═══');
  r = await send(CHAT_TESTER, '/redeem');
  check('bare /redeem explains the format', !!r && r.includes('/redeem YOUR-CODE'));
  r = await send(CHAT_TESTER, '/redeem ONLYCODE');
  check('missing email explains the format', !!r && r.includes('/redeem YOUR-CODE'));

  // Every code-shaped failure must be byte-identical, or the difference itself
  // tells a prober which codes exist.
  const GENERIC = '❌ That code is invalid, expired, or already used.';
  r = await send(CHAT_TESTER, '/redeem ALPHA-ZZZZ-ZZZZ nobody@nowhere.com');
  check('unknown email is NOT the generic reply (it is safe to be specific)',
    !!r && r.includes('No AlphaDegen account'), r && r.slice(0, 70));
  r = await send(CHAT_TESTER, `/redeem ALPHA-ZZZZ-ZZZZ ${TESTER_EMAIL}`);
  check('nonexistent code → generic', r === GENERIC, r && r.slice(0, 70));
  r = await send(CHAT_TESTER, `/redeem short ${TESTER_EMAIL}`);
  check('malformed code → generic', r === GENERIC, r && r.slice(0, 70));
  r = await send(CHAT_TESTER, `/redeem ALPHA-OOOO-0000 ${TESTER_EMAIL}`);
  check('excluded chars (O/0) rejected, not remapped → generic', r === GENERIC, r && r.slice(0, 70));
  check('still no bot_settings row for tester', (await settingsRow(tester.id)) === null);

  console.log('\n═══ /gencode: admin only ═══');
  r = await send(CHAT_TESTER, '/gencode 3');
  check('/gencode invisible to unlinked chat', !!r && r.includes('private beta'));
  r = await send(CHAT_ADMIN, '/gencode 3 beta wave 1');
  check('admin got codes', !!r && r.includes('3 invite codes'), r && r.slice(0, 80));
  const codes = [...(r || '').matchAll(/ALPHA-[A-Z2-9]{4}-[A-Z2-9]{4}/g)].map(m => m[0]);
  check('3 distinct codes minted', new Set(codes).size === 3, `got ${codes.length}`);
  check('codes avoid ambiguous chars', codes.every(c => !/[ILO01]/.test(c.replace('ALPHA-', ''))), codes.join(','));
  const { rows: codeCount } = await pool.query(`SELECT COUNT(*)::int AS n FROM access_codes`);
  check('codes persisted', codeCount[0].n === 3, `db has ${codeCount[0].n}`);
  r = await send(CHAT_ADMIN, '/codes');
  check('/codes lists 3 open', !!r && r.includes('3 still open'), r && r.slice(0, 70));

  console.log('\n═══ redeem the happy path ═══');
  const CODE = codes[0];
  // Lowercase + dashes stripped: exactly what someone types on a phone.
  const typed = CODE.replace(/-/g, '').toLowerCase();
  r = await send(CHAT_TESTER, `/redeem ${typed} ${TESTER_EMAIL.toUpperCase()}`);
  check('sloppy input accepted (no dashes, wrong case)', !!r && r.includes("You're in"), r && r.slice(0, 80));
  const row = await settingsRow(tester.id);
  check('chat linked', !!row && String(row.telegram_chat_id) === CHAT_TESTER);
  check('live AUTHORIZED by the code', !!row && row.live_authorized_at != null);
  check('but still in PAPER mode (authorized ≠ armed)', !!row && row.paper_mode === true);
  check('auto-entries not silently enabled', !!row && row.auto_trade_enabled === false);
  const { rows: wRows } = await pool.query(
    `SELECT public_key, encrypted_privkey FROM user_wallets WHERE user_id = $1`, [tester.id]);
  check('encrypted wallet created', wRows.length === 1 && !!wRows[0].public_key);
  check('privkey is not stored in plaintext', wRows.length === 1
    && wRows[0].encrypted_privkey !== wRows[0].public_key
    && wRows[0].encrypted_privkey.includes(':'));
  const spent = await codeRow(CODE);
  check('code marked redeemed by the right user', !!spent && spent.redeemed_by_user_id === tester.id);
  check('redeeming chat recorded', !!spent && String(spent.redeemed_chat_id) === CHAT_TESTER);
  check('no reply leaked the private key',
    !tgSent.some(m => wRows.length && m.text.includes(wRows[0].encrypted_privkey)));

  console.log('\n═══ single-use + post-redeem behaviour ═══');
  r = await send(CHAT_TESTER, '/wallet');
  check('linked chat can now use /wallet', !!r && r.includes('deposit wallet'), r && r.slice(0, 70));
  r = await send(CHAT_TESTER, `/redeem ${codes[1]} ${TESTER_EMAIL}`);
  check('already-linked chat cannot spend a second code', !!r && r.includes('already have access'));
  check('second code untouched', (await codeRow(codes[1])).redeemed_by_user_id === null);
  // A DIFFERENT chat trying the already-spent code.
  r = await send(CHAT_OTHER, `/redeem ${CODE} ${TESTER_EMAIL}`);
  check('spent code rejected for another chat', r !== null && r.includes('already linked to a different Telegram'),
    r && r.slice(0, 80));

  console.log('\n═══ race: two chats, one code ═══');
  const { rows: [racerA] } = await pool.query(`INSERT INTO users (email) VALUES ('racea@local') RETURNING id`);
  const { rows: [racerB] } = await pool.query(`INSERT INTO users (email) VALUES ('raceb@local') RETURNING id`);
  const RACE = codes[1];
  const [ra, rb] = await Promise.all([
    T.handleTgCommand('901', `/redeem ${RACE} racea@local`).then(() => 'done').catch(e => e.message),
    T.handleTgCommand('902', `/redeem ${RACE} raceb@local`).then(() => 'done').catch(e => e.message),
  ]);
  check('neither racer crashed', ra === 'done' && rb === 'done', `${ra} / ${rb}`);
  const raceWinner = await codeRow(RACE);
  const linkedA = await settingsRow(racerA.id);
  const linkedB = await settingsRow(racerB.id);
  const admitted = [linkedA, linkedB].filter(x => x && x.telegram_chat_id).length;
  check('exactly ONE racer admitted', admitted === 1, `admitted ${admitted}`);
  check('code attributed to the admitted racer', !!raceWinner && raceWinner.redeemed_by_user_id != null);

  console.log('\n═══ claimed-then-failed releases the code ═══');
  // Break wallet creation AFTER the code is claimed. The code must come back.
  const { rows: [broke] } = await pool.query(`INSERT INTO users (email) VALUES ('broke@local') RETURNING id`);
  const savedKey = process.env.WALLET_ENCRYPTION_KEY;
  delete process.env.WALLET_ENCRYPTION_KEY;
  r = await send('904', `/redeem ${codes[2]} broke@local`);
  process.env.WALLET_ENCRYPTION_KEY = savedKey;
  check('failure is reported honestly', !!r && r.includes('has NOT been used'), r && r.slice(0, 80));
  const released = await codeRow(codes[2]);
  check('code released for retry', !!released && released.redeemed_by_user_id === null,
    released && JSON.stringify(released));
  check('no half-linked account left behind', (await settingsRow(broke.id))?.telegram_chat_id == null);
  // And it genuinely works on the retry.
  r = await send('904', `/redeem ${codes[2]} broke@local`);
  check('retry after fix succeeds', !!r && r.includes("You're in"), r && r.slice(0, 80));

  console.log('\n═══ rate limiting ═══');
  let limited = null;
  for (let i = 0; i < 7; i++) {
    limited = await send('905', `/redeem ALPHA-ZZZZ-ZZZ${'23456789'[i % 8]} nobody${i}@nowhere.com`);
  }
  check('brute force eventually rate-limited', !!limited && limited.includes('Too many failed attempts'),
    limited && limited.slice(0, 80));

  console.log(`\n${failures === 0 ? '✔ ALL CHECKS PASSED' : `✗ ${failures} CHECK(S) FAILED`}`);
  process.exit(failures === 0 ? 0 : 1);
})().catch(e => { console.error('[harness] FAILED:', e); process.exit(1); });
