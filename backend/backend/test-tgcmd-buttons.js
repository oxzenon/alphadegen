// Inline-button / tap-menu harness — ISOLATED (pg-mem, stubbed Telegram, no
// network sends). Drives the REAL handleTgCallback and the paste-a-CA predicate.
//
// The property that matters most here: buttons are NAVIGATION ONLY. No callback
// may open a position, sell, withdraw, or leave paper mode — a mis-tap on a
// phone must never move real SOL. Every money path stays typed-confirm. So this
// harness asserts, for every nav:* callback, that bot_settings and positions are
// UNCHANGED except for the two toggles that are deliberately tappable
// (pause/resume), and that resume is refused for a live-armed user.
//
// Run: node test-tgcmd-buttons.js
'use strict';
require('dotenv').config({ override: true });

// --- isolate --------------------------------------------------------------
process.env.DATABASE_URL = 'postgres://pgmem:pgmem@pgmem.local:5432/pgmem';
process.env.DATABASE_SSL = 'false';
process.env.GMGN_API_KEY = '';              // '' not delete — dotenv re-injects (see CLAUDE.md)
process.env.AUTO_TRADE_ENABLED = 'false';   // monitor dark; handlers don't need it
delete process.env.AUTO_TRADE_LIVE_ENABLED; // per-user auth only, no global override
// Stub token: handleTgCallback calls tgBotApi('answerCallbackQuery') directly,
// which needs a token to build its URL. tgBotApi uses the module-level fetch, not
// ./telegramBot, so it isn't covered by the require.cache stub — every ack will
// attempt a real HTTPS call to api.telegram.org and fail. That's fine and is
// swallowed by design (the ack helper try/catches); it just means the acks are
// no-ops here and only tgCmdReply output is observable.
process.env.TELEGRAM_BOT_TOKEN = 'stubbed';

// --- stub ./telegramBot so replies are captured, not sent ------------------
// postMessage now takes replyMarkup — capture it so keyboard shape is assertable.
const tgSent = [];
const tgPath = require.resolve('./telegramBot');
require.cache[tgPath] = {
  id: tgPath, filename: tgPath, loaded: true,
  exports: {
    postMessage: async ({ channelId, text, replyMarkup }) => {
      tgSent.push({ chatId: String(channelId), text: String(text), replyMarkup: replyMarkup || null });
      return { ok: true, messageId: tgSent.length, raw: {} };
    },
    buildMessageUrl: () => null,
    TelegramRateLimitError: class TelegramRateLimitError extends Error {},
  },
};

// --- inject pg-mem as `pg` -------------------------------------------------
const { newDb } = require('pg-mem');
const mem = newDb();
mem.public.interceptQueries(sql => {
  if (/\bON CONFLICT\s*\([^)]*\)\s*WHERE\b/i.test(sql)) {
    return mem.public.many(sql.replace(/(\bON CONFLICT\s*\([^)]*\))\s*WHERE\s+[\s\S]*?\s+DO\b/i, '$1 DO'));
  }
  return null;
});
const pgAdapter = mem.adapters.createPg();
require.cache[require.resolve('pg')] = { id: require.resolve('pg'), filename: require.resolve('pg'), loaded: true, exports: pgAdapter };

const CHAT = '555';
const CHAT_UNLINKED = '666';
// Real mainnet mints. WSOL is used for the "valid CA" path because the token
// preview does a real DexScreener lookup and WSOL always resolves (same
// stand-in trick as test-autotrade-paper.js).
const WSOL = 'So11111111111111111111111111111111111111112';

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

  const { rows: [u] } = await pool.query(`INSERT INTO users (email) VALUES ('buttons@local') RETURNING id`);
  await pool.query(
    `INSERT INTO bot_settings (user_id, buy_amount_sol, tp_levels, sl_percent,
                               auto_trade_enabled, paper_mode, min_conviction, max_rug_risk, telegram_chat_id)
     VALUES ($1, 0.05, '[40,50,100]'::jsonb, 20, TRUE, TRUE, 65, 35, $2)`,
    [u.id, CHAT]);
  await pool.query(
    `INSERT INTO user_wallets (user_id, encrypted_privkey, public_key, sol_balance_cached)
     VALUES ($1, 'test-encrypted', 'ButtonsWalletPubkey1111', 1.25)`, [u.id]);

  // Fire one callback, return the last reply.
  async function tap(data, chatId = CHAT) {
    tgSent.length = 0;
    await T.handleTgCallback('cb-1', chatId, data, 4242);
    return tgSent.length ? tgSent[tgSent.length - 1] : null;
  }
  async function settings() {
    const { rows: [r] } = await pool.query(
      `SELECT buy_amount_sol, sl_percent, tp_levels, paper_mode, auto_trade_enabled,
              live_authorized_at, telegram_chat_id
         FROM bot_settings WHERE user_id = $1`, [u.id]);
    return r;
  }
  async function positionCount() {
    const { rows: [r] } = await pool.query(
      `SELECT COUNT(*)::int AS n FROM positions WHERE user_id = $1`, [u.id]);
    return r.n;
  }
  const btnTexts = (kb) => !kb ? [] : kb.inline_keyboard.flat().map(b => b.text);
  const btnData  = (kb) => !kb ? [] : kb.inline_keyboard.flat().map(b => b.callback_data);

  console.log('═══ menus render with buttons attached ═══');
  let r = await tap('nav:menu');
  check('menu replies', !!r);
  check('menu carries a keyboard', !!(r && r.replyMarkup && r.replyMarkup.inline_keyboard));
  const main = btnTexts(r && r.replyMarkup);
  check('main menu has Wallet + Positions', main.some(t => t.includes('Wallet')) && main.some(t => t.includes('Positions')),
    main.join(' | '));
  check('main menu advertises CA paste', !!r && r.text.includes('paste'), r && r.text.slice(0, 60));
  check('all callback_data is nav:-namespaced', btnData(r && r.replyMarkup).every(d => d.startsWith('nav:')),
    btnData(r && r.replyMarkup).join(','));
  // Telegram hard-caps callback_data at 64 BYTES — a silent send failure if over.
  check('callback_data within Telegram 64-byte cap',
    btnData(r && r.replyMarkup).every(d => Buffer.byteLength(d, 'utf8') <= 64));

  r = await tap('nav:wallet');
  check('wallet button shows the deposit wallet', !!r && r.text.includes('deposit wallet'), r && r.text.slice(0, 60));
  check('wallet reply has a back button', btnTexts(r && r.replyMarkup).some(t => t.includes('Menu')));

  r = await tap('nav:positions');
  check('positions button replies', !!r && r.text.includes('No positions'), r && r.text.slice(0, 60));

  r = await tap('nav:settings');
  check('settings button shows settings', !!r && r.text.includes('auto-trade settings'), r && r.text.slice(0, 60));
  const sub = btnTexts(r && r.replyMarkup);
  check('settings submenu offers buy/tp/sl', sub.some(t => t.includes('Buy')) && sub.some(t => t.includes('Take-profit')) && sub.some(t => t.includes('Stop-loss')),
    sub.join(' | '));

  r = await tap('nav:help');
  check('help button replies', !!r && r.text.includes('auto-trade commands'), r && r.text.slice(0, 60));

  console.log('\n═══ settings submenu is READ-ONLY (explains, never writes) ═══');
  const before = await settings();
  for (const [label, data, want] of [
    ['buy size', 'nav:set_buy', '/settings buy'],
    ['take-profit', 'nav:set_tp', '/settings tp'],
    ['stop-loss', 'nav:set_sl', '/settings sl'],
  ]) {
    r = await tap(data);
    check(`${label} explains the typed command`, !!r && r.text.includes(want), r && r.text.slice(0, 70));
  }
  const after = await settings();
  check('no setting was mutated by the submenu',
    Number(after.buy_amount_sol) === Number(before.buy_amount_sol)
    && Number(after.sl_percent) === Number(before.sl_percent)
    && JSON.stringify(after.tp_levels) === JSON.stringify(before.tp_levels),
    `${JSON.stringify(before)} → ${JSON.stringify(after)}`);

  console.log('\n═══ paper button NEVER flips the mode ═══');
  r = await tap('nav:paper');
  check('paper button shows current state', !!r && r.text.includes('currently'), r && r.text.slice(0, 60));
  check('paper_mode still TRUE after tapping', (await settings()).paper_mode === true);

  console.log('\n═══ pause/resume are the only mutating taps ═══');
  r = await tap('nav:pause');
  check('pause replies', !!r && r.text.includes('paused'), r && r.text.slice(0, 60));
  check('auto_trade_enabled now false', (await settings()).auto_trade_enabled === false);
  r = await tap('nav:resume');
  check('resume replies (paper user, one tap is fine)', !!r && r.text.includes('resumed'), r && r.text.slice(0, 60));
  check('auto_trade_enabled back to true', (await settings()).auto_trade_enabled === true);

  console.log('\n═══ resume is REFUSED for a live-armed user ═══');
  // paper_mode=false + live_authorized_at set = real SOL would be at stake.
  await pool.query(
    `UPDATE bot_settings SET paper_mode = FALSE, live_authorized_at = NOW(), auto_trade_enabled = FALSE
      WHERE user_id = $1`, [u.id]);
  r = await tap('nav:resume');
  check('live-armed resume asks for the typed command', !!r && r.text.includes('/resume'), r && r.text.slice(0, 80));
  check('live-armed resume warns about real SOL', !!r && r.text.includes('LIVE'), r && r.text.slice(0, 80));
  check('auto_trade_enabled NOT flipped by the tap', (await settings()).auto_trade_enabled === false);
  // The typed command still works — the button defers, it doesn't block.
  tgSent.length = 0;
  await T.handleTgCommand(CHAT, '/resume');
  check('typed /resume still arms it', (await settings()).auto_trade_enabled === true);
  await pool.query(
    `UPDATE bot_settings SET paper_mode = TRUE, live_authorized_at = NULL WHERE user_id = $1`, [u.id]);

  console.log('\n═══ buy button is a PROMPT, not an execution ═══');
  r = await tap(`nav:buy:${WSOL}`);
  check('buy button replies with the command to send', !!r && r.text.includes(`/buy ${WSOL}`), r && r.text.slice(0, 80));
  check('no position was opened by the tap', (await positionCount()) === 0);

  console.log('\n═══ paste-a-CA predicate ═══');
  const mint = T.looksLikeSolanaMint;
  check('accepts a real mint', mint(WSOL) === true);
  check('accepts a real mint with whitespace', mint(`  ${WSOL}\n`) === true);
  check('rejects ordinary chat', mint('hey how do i buy something') === false);
  check('rejects a single word', mint('gm') === false);
  check('rejects a command', mint('/wallet') === false);
  check('rejects empty', mint('') === false && mint(null) === false);
  // Base58 excludes 0, O, I and l — a 43-char string containing them has the
  // right length but cannot be an address.
  check('rejects right-length non-base58', mint('0'.repeat(43)) === false);
  check('rejects a too-short base58 run', mint('abc123') === false);
  // A 43-char base58 string can decode to 43 bytes rather than 32 — right
  // length, wrong key size — and must be refused. This is the isValidAddress
  // half of the check doing work the regex can't.
  check('rejects right-length base58 that is not a 32-byte key', mint('1'.repeat(43)) === false);
  // NOTE the deliberate limit: '2'.repeat(44) DOES decode to 32 bytes, so it is
  // a structurally valid address and this predicate accepts it. Nothing local can
  // tell a valid key from a real token mint — that needs a price lookup, and
  // tgCmdToken already handles the miss ("no live price data"). Asserted so the
  // boundary is documented rather than mistaken for a bug later.
  check('accepts structurally-valid non-mint (documented limit)', mint('2'.repeat(44)) === true);

  console.log('\n═══ CA paste renders a scored preview ═══');
  // Real DexScreener call (WSOL stand-in), same as the paper/live harnesses —
  // if this flakes with a fetch error, that's the documented "premature close"
  // issue, not a regression. Driven through 'nav:tok', the same code path the
  // poll loop reaches after looksLikeSolanaMint passes.
  r = await tap(`nav:tok:${WSOL}`);
  if (r && /No live price|Something went wrong/.test(r.text)) {
    console.log('  SKIP  DexScreener unavailable — token preview assertions skipped (known flake)');
  } else {
    check('preview names the token', !!r && (r.text.includes('SOL') || r.text.includes('Unknown')), r && r.text.slice(0, 70));
    check('preview shows conviction', !!r && r.text.includes('Conviction'), r && r.text.slice(0, 70));
    check('preview shows rug risk', !!r && r.text.includes('Rug risk'), r && r.text.slice(0, 70));
    check('preview echoes the mint', !!r && r.text.includes(WSOL));
    const tokBtns = btnTexts(r && r.replyMarkup);
    check('preview offers Buy + Refresh', tokBtns.some(t => t.includes('Buy')) && tokBtns.some(t => t.includes('Refresh')),
      tokBtns.join(' | '));
    check('token callback_data still within 64 bytes',
      btnData(r && r.replyMarkup).every(d => Buffer.byteLength(d, 'utf8') <= 64),
      btnData(r && r.replyMarkup).join(','));
    check('preview opened no position', (await positionCount()) === 0);
  }

  console.log('\n═══ callback edges ═══');
  r = await tap('nav:menu', CHAT_UNLINKED);
  check('unlinked chat gets nothing from a tap', r === null, r && r.text.slice(0, 60));
  r = await tap('nav:frobnicate');
  check('unknown nav action is a silent no-op', r === null, r && r.text.slice(0, 60));
  r = await tap('totally-unknown');
  check('unknown callback family is a silent no-op', r === null, r && r.text.slice(0, 60));
  r = await tap('nav:tok:not-a-real-mint');
  check('invalid mint in callback is ignored', r === null, r && r.text.slice(0, 60));

  console.log('\n═══ key-ack gate applies to buttons too ═══');
  // A revealed-but-unacknowledged key must hold buttons the same way it holds
  // typed commands, or the button grid would be a way around the nudge.
  await pool.query(
    `UPDATE bot_settings SET key_revealed_at = NOW(), key_ack_at = NULL WHERE user_id = $1`, [u.id]);
  r = await tap('nav:pause');
  check('gated tap sends no reply', r === null, r && r.text.slice(0, 60));
  check('gated tap did not mutate settings', (await settings()).auto_trade_enabled === true);
  await pool.query(
    `UPDATE bot_settings SET key_revealed_at = NULL WHERE user_id = $1`, [u.id]);

  console.log('\n═══ typed commands still carry keyboards ═══');
  tgSent.length = 0;
  await T.handleTgCommand(CHAT, '/start');
  let last = tgSent[tgSent.length - 1];
  check('/start has the main menu attached', !!(last && last.replyMarkup), last && last.text.slice(0, 40));
  tgSent.length = 0;
  await T.handleTgCommand(CHAT, '/menu');
  last = tgSent[tgSent.length - 1];
  check('/menu works as a typed command', !!last && last.text.includes('AlphaDegen auto-trade'), last && last.text.slice(0, 50));
  tgSent.length = 0;
  await T.handleTgCommand(CHAT, '/help');
  last = tgSent[tgSent.length - 1];
  check('/help mentions the paste shortcut', !!last && last.text.includes('paste'), last && last.text.slice(0, 60));

  console.log(`\n${failures === 0 ? '✔ ALL CHECKS PASSED' : `✗ ${failures} CHECK(S) FAILED`}`);
  process.exit(failures === 0 ? 0 : 1);
})().catch(e => { console.error('[harness] FAILED:', e); process.exit(1); });
