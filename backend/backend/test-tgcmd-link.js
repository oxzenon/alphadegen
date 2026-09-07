// Founder-bootstrap harness — ISOLATED (pg-mem, stubbed Telegram, no network).
// Drives the REAL handleTgCommand from server.js through "/link <email>", the
// one-shot admin bootstrap that replaces curling link-me.sh on a fresh database.
//
// What would actually hurt in production, and is asserted here:
//
//   1. /link works for an ADMIN_EMAILS address on an unlinked chat, and the chat
//      can immediately run /gencode — that is the whole point of the command.
//   2. It is NOT a self-serve door: a non-admin email gets the same private-beta
//      brush-off a stranger gets, and creates no bot_settings row.
//   3. It SELF-CLOSES: once that admin account is linked, /link from any other
//      chat is refused and the existing link is left untouched. So the ADMIN_EMAILS
//      allowlist leaking later buys an attacker nothing.
//   4. Linking authorizes live mode but does NOT arm it (paper_mode stays TRUE) —
//      same invariant /redeem holds.
//   5. Failures name the precondition that failed (missing account vs already
//      linked), because the whole reason this exists is that link-me.sh's failures
//      were only visible in server logs.
//   6. /link is not advertised in /help.
//
// Run: node test-tgcmd-link.js
'use strict';
require('dotenv').config({ override: true });

// --- isolate --------------------------------------------------------------
// DATABASE_URL must be SET (ensureCallsSchema early-returns without it) but is a
// decoy — the pg module is replaced by pg-mem below, so nothing is dialed.
process.env.DATABASE_URL = 'postgres://pgmem:pgmem@pgmem.local:5432/pgmem';
process.env.DATABASE_SSL = 'false';
// NOTE: '' not delete — server.js runs dotenv.config() at require time, and
// dotenv re-injects any key ABSENT from process.env straight out of .env, which
// would re-arm the real scanner and GMGN poller mid-test. Falsy-but-present wins.
process.env.TELEGRAM_BOT_TOKEN = '';
process.env.GMGN_API_KEY = '';
process.env.AUTO_TRADE_ENABLED = 'false';
// MUST be falsy: it's the global override that would authorize live for everyone
// and mask the per-user live_authorized_at assertion below.
process.env.AUTO_TRADE_LIVE_ENABLED = '';
// Real key — /link creates a real encrypted wallet through generateUserWallet.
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

// --- inject pg-mem as `pg` (same pattern as test-tgcmd-redeem.js) ----------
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

// ADMIN_EMAILS is a hardcoded Set in server.js — use real entries so the
// authorization path is exercised rather than stubbed. ADMIN_NO_ACCOUNT is the
// second allowlist entry, deliberately left WITHOUT a users row so the
// "no account on this database" branch can be reached with an admin email.
const ADMIN_EMAIL       = 'oxzenon001@gmail.com';
const ADMIN_NO_ACCOUNT  = 'babalolaifeoluwa2009@gmail.com';
const TESTER_EMAIL      = 'tester@local';
const CHAT_ADMIN        = '111';
const CHAT_TESTER       = '222';
const CHAT_ATTACKER     = '333';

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

  // NOTHING is seeded into bot_settings — a fresh database with nobody linked is
  // exactly the state this command exists to get out of.

  // Returns every reply the command produced. /link's success path sends TWO
  // messages (the confirmation, then the one-time key reveal), so asserting on
  // "the last reply" alone would miss the confirmation.
  async function send(chatId, input) {
    tgSent.length = 0;
    await T.handleTgCommand(chatId, input);
    return tgSent.map(m => m.text);
  }
  const last = (replies) => (replies.length ? replies[replies.length - 1] : null);
  const anyIncludes = (replies, needle) => replies.some(t => t.includes(needle));

  async function settingsRow(userId) {
    const { rows } = await pool.query(
      `SELECT telegram_chat_id, paper_mode, live_authorized_at, auto_trade_enabled,
              key_revealed_at
         FROM bot_settings WHERE user_id = $1`, [userId]);
    return rows[0] || null;
  }
  async function walletRow(userId) {
    const { rows } = await pool.query(
      `SELECT public_key, encrypted_privkey FROM user_wallets WHERE user_id = $1`, [userId]);
    return rows[0] || null;
  }

  console.log('═══ /link argument handling ═══');
  let r = await send(CHAT_ADMIN, '/link');
  check('bare /link explains the format', anyIncludes(r, '/link your@email.com'), last(r));

  console.log('\n═══ /link is NOT a self-serve door ═══');
  r = await send(CHAT_ADMIN, `/link ${TESTER_EMAIL}`);
  check('non-admin email gets the private-beta brush-off', anyIncludes(r, 'private beta'), last(r));
  check('brush-off points at /redeem, not /link', anyIncludes(r, '/redeem'));
  check('brush-off does not confirm the email exists', !anyIncludes(r, TESTER_EMAIL), last(r));
  check('no bot_settings row created for the tester', (await settingsRow(tester.id)) === null);
  check('no bot_settings row created for the admin', (await settingsRow(admin.id)) === null);

  // A tester trying to link THEMSELVES with their own real email must also fail —
  // the gate is the allowlist, not "is this your address".
  r = await send(CHAT_TESTER, `/link ${TESTER_EMAIL}`);
  check('tester cannot self-link with their own valid email', anyIncludes(r, 'private beta'), last(r));
  check('still no bot_settings row for the tester', (await settingsRow(tester.id)) === null);

  console.log('\n═══ precise failure: admin email with no account on THIS db ═══');
  r = await send(CHAT_ADMIN, `/link ${ADMIN_NO_ACCOUNT}`);
  check('names the missing account instead of a generic error',
    anyIncludes(r, 'No AlphaDegen account'), last(r));
  check('says it is about the database this server is using',
    anyIncludes(r, 'database this server is currently using'), last(r));
  check('still nothing linked', (await settingsRow(admin.id)) === null);

  console.log('\n═══ the bootstrap itself ═══');
  r = await send(CHAT_ADMIN, `/link ${ADMIN_EMAIL}`);
  check('admin chat is linked', anyIncludes(r, 'Linked.'), last(r));
  check('reply points at /gencode (the reason to link)', anyIncludes(r, '/gencode'));
  const row = await settingsRow(admin.id);
  check('bot_settings row now carries THIS chat id',
    !!row && String(row.telegram_chat_id) === CHAT_ADMIN, JSON.stringify(row));
  check('live mode is AUTHORIZED', !!row && row.live_authorized_at != null);
  check('...but NOT armed — paper_mode stays TRUE', !!row && row.paper_mode === true);
  check('auto_trade stays OFF', !!row && row.auto_trade_enabled === false);
  const w = await walletRow(admin.id);
  check('custodial wallet created', !!w && !!w.public_key);
  check('private key is stored encrypted, not raw bs58',
    !!w && w.encrypted_privkey.includes(':'), w && String(w.encrypted_privkey).slice(0, 24));
  // The key reveal can't be observed through the ./telegramBot stub: it calls
  // tgBotApi('sendMessage') directly, because it needs an inline keyboard. With
  // no bot token that send fails — but its atomic once-only claim stamps
  // key_revealed_at BEFORE sending, so the DB is the honest observable for "the
  // one-time reveal path fired, exactly once".
  check('the one-time key reveal was claimed', !!row && row.key_revealed_at != null);

  console.log('\n═══ /gencode now works — the whole point ═══');
  r = await send(CHAT_ADMIN, '/gencode 2 beta wave 1');
  check('admin can mint codes immediately after /link',
    anyIncludes(r, '2 invite codes'), last(r));
  // De-duplicated: the reply lists the codes AND repeats the first one in its
  // "/redeem <code> their@email.com" example line.
  const codes = [...new Set(
    [...(last(r) || '').matchAll(/ALPHA-[A-Z2-9]{4}-[A-Z2-9]{4}/g)].map(m => m[0]))];
  check('two distinct codes came back', codes.length === 2, JSON.stringify(codes));

  console.log('\n═══ the bootstrap SELF-CLOSES ═══');
  r = await send(CHAT_ATTACKER, `/link ${ADMIN_EMAIL}`);
  check('a second chat is refused once the account is linked',
    anyIncludes(r, 'already linked to a different Telegram'), last(r));
  const after = await settingsRow(admin.id);
  check('the original link is UNCHANGED',
    !!after && String(after.telegram_chat_id) === CHAT_ADMIN, JSON.stringify(after));
  r = await send(CHAT_ATTACKER, '/wallet');
  check('the refused chat still has no access', anyIncludes(r, 'private beta'), last(r));

  console.log('\n═══ a linked chat re-running /link ═══');
  r = await send(CHAT_ADMIN, `/link ${ADMIN_EMAIL}`);
  check('says already linked, not "Unknown command"',
    anyIncludes(r, 'already linked') && !anyIncludes(r, 'Unknown command'), last(r));
  check('re-running /link did not re-reveal the private key', r.length === 1, `${r.length} replies`);

  console.log('\n═══ /link stays unadvertised ═══');
  r = await send(CHAT_ADMIN, '/help');
  check('/help does not mention /link', !anyIncludes(r, '/link'), last(r));

  console.log(`\n${failures ? `✗ ${failures} failure(s)` : '✔ all checks passed'}`);
  process.exit(failures ? 1 : 0);
})().catch(err => {
  console.error('\nHARNESS ERROR:', err && err.stack || err);
  process.exit(1);
});
