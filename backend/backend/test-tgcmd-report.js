// Daily/weekly trade-report harness — ISOLATED (pg-mem, stubbed Telegram AND a
// stubbed undici, so nothing leaves the machine).
//
// Reports are the surface the founder will read to decide whether the bot works.
// A report that quietly lies is worse than no report, so this asserts the four
// ways it could lie, plus the two ways the scheduler could misbehave:
//
//   1. Paper and live are NEVER summed. 100 SOL of simulated PnL added to 0.05
//      SOL of real PnL is a number that describes nothing.
//   2. NUMERIC columns come back from pg as STRINGS. Summing them unconverted
//      concatenates ("0.5" + "0.3" = "0.50.3") — the totals must be real numbers.
//   3. Window boundaries are [from, to): a trade closed one ms early, or at the
//      instant the period ends, must not be counted in it.
//   4. Only CLOSED trades count. An open position's paper markup is a quote, not
//      a result — it's reported as a separate count, never folded into PnL.
//   5. FIRST SIGHT SEEDS, IT DOES NOT SEND — a user linked today must not get
//      blasted with a report for a period they weren't using the bot in — and a
//      re-tick after a send is a no-op, so a restart can't double-post.
//   6. Pinning replaces: the PREVIOUS pin is removed before the new one goes up,
//      or the pin bar stops being a "current state" surface.
//
// Run: node test-tgcmd-report.js
'use strict';
require('dotenv').config({ override: true });

// --- isolate --------------------------------------------------------------
// DATABASE_URL must be SET (ensureCallsSchema early-returns without it) but is a
// decoy — the pg module is replaced by pg-mem below, so nothing is dialed.
process.env.DATABASE_URL = 'postgres://pgmem:pgmem@pgmem.local:5432/pgmem';
process.env.DATABASE_SSL = 'false';
// '' not delete. server.js runs dotenv.config() at require time and dotenv
// re-injects any key ABSENT from process.env straight out of .env, which re-arms
// the real scanner mid-test. dotenv never overwrites a key that already EXISTS,
// so falsy-but-present is the only reliable way to keep a scheduler dark.
// Keeping the token falsy ALSO keeps the report scheduler's own setInterval
// dark: this harness drives maybeSendTradeReports() by hand so it controls the
// clock, and a background tick racing it would make every assertion flaky.
process.env.TELEGRAM_BOT_TOKEN = '';
process.env.GMGN_API_KEY = '';
process.env.AUTO_TRADE_ENABLED = 'false';
process.env.AUTO_TRADE_LIVE_ENABLED = '';
process.env.TG_REPORTS_ENABLED = 'true';
process.env.WALLET_ENCRYPTION_KEY = 'ab'.repeat(32);

// --- stub undici so tgBotApi's pin/unpin can be OBSERVED --------------------
// tgBotApi uses server.js's module-local `fetch`, built from require('undici')
// at the top of the file — NOT ./telegramBot — because pin/unpin have no wrapper.
// Replacing the undici module in require.cache before server.js loads is the only
// seam that catches them. It also guarantees no external call can escape.
const tgApiCalls = [];
let nextMessageId = 500;
const undiciPath = require.resolve('undici');
require.cache[undiciPath] = {
  id: undiciPath, filename: undiciPath, loaded: true,
  exports: {
    Agent: class Agent { constructor(opts) { this.opts = opts; } },
    fetch: async (url, opts) => {
      const m = /\/bot[^/]*\/(\w+)$/.exec(String(url));
      const method = m ? m[1] : 'unknown';
      let body = {};
      try { body = JSON.parse((opts && opts.body) || '{}'); } catch (_) {}
      tgApiCalls.push({ method, body });
      const result = method === 'sendMessage' ? { message_id: ++nextMessageId } : true;
      return { ok: true, status: 200, json: async () => ({ ok: true, result }) };
    },
  },
};

// --- stub ./telegramBot so report bodies are captured, not sent -------------
const tgSent = [];
const tgPath = require.resolve('./telegramBot');
require.cache[tgPath] = {
  id: tgPath, filename: tgPath, loaded: true,
  exports: {
    postMessage: async ({ channelId, text }) => {
      const messageId = ++nextMessageId;
      tgSent.push({ chatId: String(channelId), text: String(text), messageId });
      return { ok: true, messageId, raw: {} };
    },
    sendPhoto: async () => ({ ok: true, messageId: ++nextMessageId }),
    buildMessageUrl: () => null,
    TelegramRateLimitError: class TelegramRateLimitError extends Error {},
  },
};

// --- inject pg-mem as `pg` --------------------------------------------------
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

// ADMIN_EMAILS is a hardcoded Set in server.js — use a real entry so the
// all-testers roll-up path is exercised rather than stubbed.
const ADMIN_EMAIL  = 'oxzenon001@gmail.com';
const TESTER_EMAIL = 'tester@local';
const QUIET_EMAIL  = 'quiet@local';     // linked, but never traded
const UNLINKED_EML = 'nochat@local';    // has an account, no Telegram chat
const CHAT_ADMIN   = '111';
const CHAT_TESTER  = '222';
const CHAT_QUIET   = '333';

const DAY = 86400000;
let failures = 0;
function check(label, cond, detail) {
  if (cond) { console.log(`  PASS  ${label}`); }
  else { failures++; console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`); }
}
const near = (a, b) => Math.abs(a - b) < 1e-6;

(async () => {
  const pool = require('./db');
  await pool.query(`CREATE TABLE users (id SERIAL PRIMARY KEY, email TEXT UNIQUE NOT NULL)`);

  const app = require('./server');
  const T = app._test;
  for (let i = 0; i < 100 && !T.isDbReady(); i++) await new Promise(r => setTimeout(r, 20));
  if (!T.isDbReady()) throw new Error('schema init failed');

  const mkUser = async (email) => (await pool.query(
    `INSERT INTO users (email) VALUES ($1) RETURNING id`, [email])).rows[0].id;
  const admin    = await mkUser(ADMIN_EMAIL);
  const tester   = await mkUser(TESTER_EMAIL);
  const quiet    = await mkUser(QUIET_EMAIL);
  const unlinked = await mkUser(UNLINKED_EML);

  const link = (userId, chatId) => pool.query(
    `INSERT INTO bot_settings (user_id, telegram_chat_id) VALUES ($1, $2)`, [userId, chatId]);
  await link(admin, CHAT_ADMIN);
  await link(tester, CHAT_TESTER);
  await link(quiet, CHAT_QUIET);
  // Linked-less on purpose: an account with no chat must never be a recipient.
  await pool.query(`INSERT INTO bot_settings (user_id) VALUES ($1)`, [unlinked]);

  // The window under test is yesterday (UTC) — the same period the scheduler
  // reports, derived from the same helper so this can't drift from production.
  const now = new Date();
  const dayKey = T.lastCompletedDayKey(now);
  const fromMs = Date.parse(`${dayKey}T00:00:00.000Z`);
  const toMs   = fromMs + DAY;

  let seq = 0;
  async function seed({ user, paper = true, pnl, amount = 0.1, closedAt,
                        status = 'closed', sym = null, exit = 'tp' }) {
    await pool.query(
      `INSERT INTO positions (user_id, token_address, token_symbol, amount_sol,
                              status, paper, exit_reason, pnl_sol, opened_at, closed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [user, `MINT${++seq}`, sym || `TK${seq}`, amount, status, paper,
       status === 'closed' ? exit : null,
       pnl == null ? null : pnl,
       new Date(fromMs - DAY),
       status === 'closed' ? new Date(closedAt) : null]);
  }

  // --- tester's yesterday -------------------------------------------------
  // Paper: +0.5, +0.3, -0.2 → +0.6 on 0.3 SOL deployed. The first two are the
  // string-concat tripwire: "0.5" + "0.3" is "0.50.3", not 0.8.
  await seed({ user: tester, pnl: 0.5,  amount: 0.1, closedAt: fromMs,            sym: 'WIF' });
  await seed({ user: tester, pnl: 0.3,  amount: 0.1, closedAt: fromMs + 3600000,  sym: 'BONK' });
  await seed({ user: tester, pnl: -0.2, amount: 0.1, closedAt: fromMs + 7200000,  sym: 'RUG', exit: 'sl' });
  // Live: one small real trade, which must stay in its own column.
  await seed({ user: tester, paper: false, pnl: 0.02, amount: 0.05, closedAt: fromMs + 100, sym: 'LIVEA' });
  // Boundary probes — one ms before the window, and exactly at its end.
  await seed({ user: tester, pnl: 99, amount: 1, closedAt: fromMs - 1,  sym: 'TOOEARLY' });
  await seed({ user: tester, pnl: 77, amount: 1, closedAt: toMs,        sym: 'TOOLATE' });
  // An OPEN position — counted separately, never folded into PnL.
  await seed({ user: tester, pnl: 5, amount: 0.1, status: 'open', sym: 'STILLOPEN' });
  // --- admin's yesterday (so the roll-up has two accounts) -----------------
  await seed({ user: admin, pnl: 0.11, amount: 0.1, closedAt: fromMs + 60000, sym: 'ADMINA' });

  console.log('═══ the fold: what the numbers actually say ═══');
  const s = await T.buildTradeReport(tester, fromMs, toMs);
  check('paper trade count is the 3 in-window paper trades',
    s.paper.trades === 3, `got ${s.paper.trades}`);
  check('paper PnL summed as NUMBERS, not concatenated strings',
    typeof s.paper.pnl === 'number' && near(s.paper.pnl, 0.6), JSON.stringify(s.paper.pnl));
  check('paper volume is capital actually deployed',
    near(s.paper.volume, 0.3), String(s.paper.volume));
  check('W/L/flat split is right', s.paper.wins === 2 && s.paper.losses === 1 && s.paper.flat === 0,
    `${s.paper.wins}W/${s.paper.losses}L/${s.paper.flat}=`);
  check('exit reasons counted', s.paper.tp === 2 && s.paper.sl === 1, `${s.paper.tp}tp/${s.paper.sl}sl`);
  check('best/worst named', s.paper.best && s.paper.best.sym === 'WIF'
    && s.paper.worst && s.paper.worst.sym === 'RUG',
    JSON.stringify([s.paper.best, s.paper.worst]));

  check('LIVE is tracked separately, not merged into paper',
    s.live.trades === 1 && near(s.live.pnl, 0.02), JSON.stringify(s.live));
  check('paper PnL was NOT contaminated by the live trade', near(s.paper.pnl, 0.6));

  check('a trade closed 1ms BEFORE the window is excluded', !near(s.paper.pnl, 99.6));
  check('a trade closed AT the window end is excluded (half-open [from,to))',
    !near(s.paper.pnl, 77.6) && s.paper.trades === 3);

  check('open positions counted separately', s.open.paper === 1, String(s.open.paper));
  check('an open position\'s markup is NOT in realized PnL', near(s.paper.pnl, 0.6));

  console.log('\n═══ the rendered report ═══');
  const built = await T.composeReportFor(
    { user_id: tester, email: TESTER_EMAIL }, 'daily', dayKey);
  check('is a daily report', built.text.includes('DAILY TRADE REPORT'), built.text.slice(0, 40));
  check('states TOTAL TRADES', built.text.includes('Trades: <b>3</b>'));
  check('states PnL', /PnL: <b>[+\-]/.test(built.text));
  check('shows the paper track', built.text.includes('Paper'));
  check('shows the live track separately', built.text.includes('Live'));
  check('surfaces the still-open position', built.text.includes('Still open: 1'));
  check('a plain tester gets NO all-testers block',
    !built.text.includes('All testers'), built.text.slice(-120));

  const adminBuilt = await T.composeReportFor(
    { user_id: admin, email: ADMIN_EMAIL }, 'daily', dayKey);
  check('an ADMIN_EMAILS chat DOES get the all-testers block',
    adminBuilt.text.includes('All testers'), adminBuilt.text.slice(-160));
  check('roll-up names both trading accounts',
    adminBuilt.text.includes(TESTER_EMAIL) && adminBuilt.text.includes(ADMIN_EMAIL));
  check('roll-up keeps paper and live on separate lines',
    /Paper [+\-][\d.]+ SOL · Live [+\-][\d.]+ SOL/.test(adminBuilt.text),
    (adminBuilt.text.match(/Paper .*Live .*/) || [''])[0]);

  const weekBuilt = await T.composeReportFor(
    { user_id: tester, email: TESTER_EMAIL }, 'weekly', weekKeyFor(fromMs));
  check('weekly report carries the day-by-day consistency view',
    weekBuilt.text.includes('Day by day'), weekBuilt.text.slice(0, 80));
  check('weekly day-by-day reports how many days were green',
    /\d+\/\d+ green/.test(weekBuilt.text));

  console.log('\n═══ the scheduler: seed, fire, then shut up ═══');
  const markKey = T.reportMarkKey('daily', tester);
  const pinKey  = T.reportPinKey('daily', tester);

  tgSent.length = 0; tgApiCalls.length = 0;
  await T.maybeSendTradeReports();
  check('FIRST tick sends nothing (a new user is seeded, not backfilled)',
    tgSent.length === 0, `${tgSent.length} message(s)`);
  check('...but the marker was written', (await T.getAppState(markKey)) === dayKey,
    String(await T.getAppState(markKey)));

  // Rewind the marker: exactly what a real UTC midnight looks like to the tick.
  await T.setAppState(markKey, '1970-01-01');
  await T.setAppState(T.reportMarkKey('weekly', tester), '1970-01-01');
  await T.setAppState(T.reportMarkKey('daily', admin), '1970-01-01');
  await T.setAppState(T.reportMarkKey('daily', quiet), '1970-01-01');

  tgSent.length = 0; tgApiCalls.length = 0;
  await T.maybeSendTradeReports();
  const toTester = tgSent.filter(m => m.chatId === CHAT_TESTER);
  check('SECOND tick delivers the tester\'s report', toTester.length >= 1,
    `${toTester.length} message(s)`);
  check('the delivered report is the daily one',
    toTester.some(m => m.text.includes('DAILY TRADE REPORT')));
  check('and it carries the trade count + PnL the user asked for',
    toTester.some(m => m.text.includes('Trades: <b>3</b>') && m.text.includes('PnL:')));
  check('the admin got theirs too', tgSent.some(m => m.chatId === CHAT_ADMIN));
  check('a linked user who never traded gets NO daily report (silence is the signal)',
    !tgSent.some(m => m.chatId === CHAT_QUIET && m.text.includes('DAILY')),
    tgSent.filter(m => m.chatId === CHAT_QUIET).map(m => m.text.slice(0, 40)).join(' | '));
  check('...but their marker still advanced, so it won\'t retry hourly all day',
    (await T.getAppState(T.reportMarkKey('daily', quiet))) === dayKey);
  check('an account with NO telegram_chat_id is never a recipient',
    (await T.getAppState(T.reportMarkKey('daily', unlinked))) === null);

  console.log('\n═══ pinning ═══');
  const pinned = tgApiCalls.filter(c => c.method === 'pinChatMessage');
  check('the report was pinned', pinned.length >= 1, `${pinned.length} pin(s)`);
  check('pinned in the same chat it was sent to',
    pinned.some(c => String(c.body.chat_id) === CHAT_TESTER),
    JSON.stringify(pinned.map(c => c.body.chat_id)));
  check('pin is silent (the report itself already pinged them)',
    pinned.every(c => c.body.disable_notification === true));
  check('the pinned message id was remembered', (await T.getAppState(pinKey)) != null,
    String(await T.getAppState(pinKey)));
  const firstPinId = String(await T.getAppState(pinKey));
  check('nothing was unpinned on the FIRST report (there was no previous pin)',
    !tgApiCalls.some(c => c.method === 'unpinChatMessage'
      && String(c.body.chat_id) === CHAT_TESTER));

  // Roll forward one more period: the previous pin must come DOWN first.
  await T.setAppState(markKey, '1970-01-02');
  tgSent.length = 0; tgApiCalls.length = 0;
  await T.maybeSendTradeReports();
  const unpins = tgApiCalls.filter(c => c.method === 'unpinChatMessage'
    && String(c.body.chat_id) === CHAT_TESTER);
  const repins = tgApiCalls.filter(c => c.method === 'pinChatMessage'
    && String(c.body.chat_id) === CHAT_TESTER);
  check('the PREVIOUS pin is removed before the new one goes up',
    unpins.length === 1 && String(unpins[0].body.message_id) === firstPinId,
    `unpinned ${unpins.map(c => c.body.message_id)} vs stored ${firstPinId}`);
  check('unpin happens BEFORE pin (pin bar never holds two reports)',
    tgApiCalls.findIndex(c => c.method === 'unpinChatMessage')
      < tgApiCalls.findIndex(c => c.method === 'pinChatMessage'));
  check('the new pin replaced the stored id',
    String(await T.getAppState(pinKey)) === String(repins[0].body.message_id),
    `${await T.getAppState(pinKey)} vs ${repins[0] && repins[0].body.message_id}`);

  console.log('\n═══ idempotence: a restart must not double-post ═══');
  tgSent.length = 0; tgApiCalls.length = 0;
  await T.maybeSendTradeReports();
  check('re-ticking the SAME period sends nothing',
    tgSent.length === 0, tgSent.map(m => m.text.slice(0, 40)).join(' | '));
  check('and pins nothing', tgApiCalls.length === 0, `${tgApiCalls.length} api call(s)`);

  console.log('\n═══ /report on demand ═══');
  tgSent.length = 0; tgApiCalls.length = 0;
  await T.handleTgCommand(CHAT_TESTER, '/report');
  let r = tgSent.length ? tgSent[tgSent.length - 1].text : null;
  check('/report answers immediately', !!r && r.includes('DAILY TRADE REPORT'), r && r.slice(0, 60));
  check('/report says it is a live view of the period in progress',
    !!r && r.includes('Live view'), r && r.slice(-90));
  check('a manual /report does NOT pin (that would clobber the end-of-day pin)',
    !tgApiCalls.some(c => c.method === 'pinChatMessage'),
    JSON.stringify(tgApiCalls.map(c => c.method)));

  tgSent.length = 0;
  await T.handleTgCommand(CHAT_TESTER, '/report week');
  r = tgSent.length ? tgSent[tgSent.length - 1].text : null;
  check('/report week answers with the weekly form',
    !!r && r.includes('WEEKLY TRADE REPORT'), r && r.slice(0, 60));

  tgSent.length = 0;
  await T.handleTgCommand('999999', '/report');
  r = tgSent.length ? tgSent[tgSent.length - 1].text : null;
  check('an unlinked chat cannot read anyone\'s numbers',
    !!r && r.includes('private beta'), r && r.slice(0, 60));

  console.log('\n═══ discoverability ═══');
  tgSent.length = 0;
  await T.handleTgCommand(CHAT_TESTER, '/help');
  r = tgSent.length ? tgSent[tgSent.length - 1].text : null;
  check('/help advertises /report', !!r && r.includes('/report'), r && r.slice(0, 60));

  tgSent.length = 0; tgApiCalls.length = 0;
  await T.handleTgCallback('cb1', CHAT_TESTER, 'nav:report', 4242);
  r = tgSent.length ? tgSent[tgSent.length - 1].text : null;
  check('the 📈 Today button returns the same read-only report',
    !!r && r.includes('DAILY TRADE REPORT'), r && r.slice(0, 60));
  check('a button tap still never pins (buttons are navigation only)',
    !tgApiCalls.some(c => c.method === 'pinChatMessage'));

  tgSent.length = 0;
  await T.handleTgCallback('cb2', CHAT_TESTER, 'nav:reportweek', 4243);
  r = tgSent.length ? tgSent[tgSent.length - 1].text : null;
  check('the 🗓 This week button returns the weekly form',
    !!r && r.includes('WEEKLY TRADE REPORT'), r && r.slice(0, 60));

  console.log('\n═══ the kill switch ═══');
  process.env.TG_REPORTS_ENABLED = 'false';
  await T.setAppState(markKey, '1970-01-03');
  tgSent.length = 0; tgApiCalls.length = 0;
  await T.maybeSendTradeReports();
  check('TG_REPORTS_ENABLED=false silences the sweep entirely', tgSent.length === 0,
    `${tgSent.length} message(s)`);
  check('and does not burn the marker (reports resume where they left off)',
    (await T.getAppState(markKey)) === '1970-01-03');
  process.env.TG_REPORTS_ENABLED = 'true';

  console.log(`\n${failures ? `✗ ${failures} failure(s)` : '✔ all checks passed'}`);
  process.exit(failures ? 1 : 0);
})().catch(err => {
  console.error('\nHARNESS ERROR:', err && err.stack || err);
  process.exit(1);
});

// Monday (UTC) of the week containing `ms`, as a YYYY-MM-DD key — the same shape
// lastCompletedWeekKey produces, so a weekly window lines up with a real one.
function weekKeyFor(ms) {
  const d = new Date(ms);
  const dow = (d.getUTCDay() + 6) % 7;          // Mon=0 … Sun=6
  d.setUTCDate(d.getUTCDate() - dow);
  return d.toISOString().slice(0, 10);
}
