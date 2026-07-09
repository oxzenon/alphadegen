// /withdraw harness — ISOLATED (pg-mem, stubbed Telegram client, FAKE chain).
// Same pattern as test-tgcmd-settings.js. Drives the REAL handleTgCommand,
// REAL address validation (jupiter.js isValidAddress via web3.js), and the
// REAL loadUserKeypair decrypt chain (crypto-utils → bs58 → Keypair). Only
// createJupiter is stubbed, so no RPC is dialed and no tx exists — the stub
// records what WOULD have been signed so the harness can assert on lamports,
// destination, and which keypair signed.
//
// Covers: usage/address/amount validation, confirm-with-nothing-pending,
// happy path (audit row pending→sent→confirmed + balance cache refresh),
// double-confirm race, "all" headroom math, insufficient balance (no audit
// row), failed and unknown tx outcomes. NOT covered: the 60s expiry timer
// (in-memory, not worth mocking clocks over) — logic is a one-line compare.
//
// Run: node test-tgcmd-withdraw.js
'use strict';
require('dotenv').config({ override: true });

// --- isolate --------------------------------------------------------------
process.env.DATABASE_URL = 'postgres://pgmem:pgmem@pgmem.local:5432/pgmem';
process.env.DATABASE_SSL = 'false';
delete process.env.TELEGRAM_BOT_TOKEN;      // schedulers + getUpdates loop stay dark
delete process.env.GMGN_API_KEY;
process.env.AUTO_TRADE_ENABLED = 'false';
// Test-only encryption key (32 bytes hex) — real loadUserKeypair path needs it.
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

// --- stub ONLY createJupiter; keep real isValidAddress + lamports helpers --
const realJup = require('./jupiter');
const jupPath = require.resolve('./jupiter');
const chain = { balanceLamports: 0, outcome: 'confirmed', sent: [] };
require.cache[jupPath].exports = {
  ...realJup,
  createJupiter: () => ({
    getBalanceLamports: async () => chain.balanceLamports,
    sendSolTransfer: async ({ keypair, toAddress, lamports }) => {
      chain.sent.push({ toAddress, lamports, signer: keypair.publicKey.toBase58() });
      const signature = `FAKESIG_${chain.sent.length}`;
      if (chain.outcome === 'confirmed') {
        chain.balanceLamports -= lamports + 5000;   // amount + fee leave the wallet
        return { signature, status: 'confirmed' };
      }
      if (chain.outcome === 'failed') return { signature, status: 'failed', error: 'InstructionError: custom(1)' };
      return { signature, status: 'unknown' };
    },
  }),
};

// --- inject pg-mem as `pg` (same pattern as test-tgcmd-settings.js) --------
const { newDb } = require('pg-mem');
const mem = newDb();
mem.public.interceptQueries(sql => {
  if (/\bON CONFLICT\s*\([^)]*\)\s*WHERE\b/i.test(sql)) {
    const rewritten = sql.replace(/(\bON CONFLICT\s*\([^)]*\))\s*WHERE\s+[\s\S]*?\s+DO\b/i, '$1 DO');
    return mem.public.many(rewritten);
  }
  return null;
});
const pgAdapter = mem.adapters.createPg();
require.cache[require.resolve('pg')] = { id: require.resolve('pg'), filename: require.resolve('pg'), loaded: true, exports: pgAdapter };

const CHAT = '777';
const SOL = 1e9;

let failures = 0;
function check(label, cond, detail) {
  if (cond) { console.log(`  PASS  ${label}`); }
  else { failures++; console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`); }
}

async function send(input) {
  tgSent.length = 0;
  await module.T.handleTgCommand(CHAT, input);
  return tgSent.length ? tgSent[tgSent.length - 1].text : null;
}

(async () => {
  const pool = require('./db');
  await pool.query(`CREATE TABLE users (id SERIAL PRIMARY KEY, email TEXT UNIQUE NOT NULL)`);

  const app = require('./server');
  module.T = app._test;
  for (let i = 0; i < 100 && !module.T.isDbReady(); i++) await new Promise(r => setTimeout(r, 20));
  if (!module.T.isDbReady()) throw new Error('schema init failed');

  // Real keypair, encrypted at rest exactly like generateUserWallet does, so
  // the confirm leg exercises the genuine decrypt → sign chain.
  const { Keypair } = require('@solana/web3.js');
  const bs58mod = require('bs58');
  const bs58 = bs58mod.default || bs58mod;
  const { encrypt } = require('./crypto-utils');
  const kp = Keypair.generate();
  const DEST = Keypair.generate().publicKey.toBase58();   // any valid address

  const { rows: [u] } = await pool.query(`INSERT INTO users (email) VALUES ('wd@local') RETURNING id`);
  await pool.query(
    `INSERT INTO bot_settings (user_id, buy_amount_sol, tp_levels, sl_percent,
                               auto_trade_enabled, paper_mode, min_conviction, max_rug_risk, telegram_chat_id)
     VALUES ($1, 0.1, '[40]'::jsonb, 20, TRUE, TRUE, 65, 35, $2)`, [u.id, CHAT]);
  await pool.query(
    `INSERT INTO user_wallets (user_id, encrypted_privkey, public_key, sol_balance_cached)
     VALUES ($1, $2, $3, 1)`,
    [u.id, encrypt(bs58.encode(kp.secretKey), process.env.WALLET_ENCRYPTION_KEY), kp.publicKey.toBase58()]);

  async function wdRows() {
    const { rows } = await pool.query(`SELECT * FROM withdrawals ORDER BY id`);
    return rows;
  }

  console.log('═══ request-leg validation ═══');
  let r = await send('/withdraw');
  check('no args → usage', r && r.includes('Usage: /withdraw'), r);
  r = await send('/withdraw abc ' + DEST);
  check('non-numeric amount → usage', r && r.includes('Usage: /withdraw'), r);
  r = await send('/withdraw -1 ' + DEST);
  check('negative amount → usage', r && r.includes('Usage: /withdraw'), r);
  r = await send('/withdraw 0.5 notanaddress');
  check('bad address rejected', r && r.includes('valid Solana address'), r);
  r = await send('/withdraw confirm');
  check('confirm with nothing pending', r && r.includes('No withdrawal pending'), r);
  check('no audit rows yet', (await wdRows()).length === 0);
  check('nothing signed yet', chain.sent.length === 0);

  console.log('\n═══ happy path: 0.5 SOL, confirmed ═══');
  chain.balanceLamports = 1 * SOL;
  chain.outcome = 'confirmed';
  r = await send('/withdraw 0.5 ' + DEST);
  check('confirm prompt shown', r && r.includes('Confirm withdrawal') && r.includes('0.5 SOL'), r);
  check('prompt did not sign', chain.sent.length === 0);
  r = await send('/withdraw confirm');
  check('confirmed reply + solscan', r && r.startsWith('✅') && r.includes('solscan.io/tx/FAKESIG_1'), r);
  check('signed exactly once', chain.sent.length === 1);
  check('signed by user wallet', chain.sent[0] && chain.sent[0].signer === kp.publicKey.toBase58());
  check('right dest + lamports', chain.sent[0] && chain.sent[0].toAddress === DEST && chain.sent[0].lamports === 0.5 * SOL);
  let rows = await wdRows();
  check('one audit row, confirmed', rows.length === 1 && rows[0].status === 'confirmed' && rows[0].tx === 'FAKESIG_1',
    JSON.stringify(rows.map(x => x.status)));
  check('amount recorded', rows.length === 1 && Number(rows[0].amount_sol) === 0.5);
  const { rows: [w1] } = await pool.query(`SELECT sol_balance_cached FROM user_wallets WHERE user_id = $1`, [u.id]);
  check('balance cache refreshed from chain', Math.abs(Number(w1.sol_balance_cached) - chain.balanceLamports / SOL) < 1e-9,
    `cached=${w1.sol_balance_cached} chain=${chain.balanceLamports / SOL}`);

  console.log('\n═══ double-confirm race ═══');
  r = await send('/withdraw confirm');
  check('second confirm finds nothing', r && r.includes('No withdrawal pending'), r);
  check('still signed exactly once', chain.sent.length === 1);

  console.log('\n═══ /withdraw all — headroom math ═══');
  chain.balanceLamports = 0.2 * SOL;
  r = await send('/withdraw all ' + DEST);
  check('all prompt shown', r && r.includes('ALL'), r);
  r = await send('/withdraw confirm');
  check('all sends balance minus headroom', chain.sent.length === 2 && chain.sent[1].lamports === 0.2 * SOL - 0.005 * SOL,
    chain.sent[1] && String(chain.sent[1].lamports));

  console.log('\n═══ insufficient balance ═══');
  chain.balanceLamports = 0.1 * SOL;
  const before = (await wdRows()).length;
  await send('/withdraw 0.1 ' + DEST);           // 0.1 + headroom > 0.1 → reject at confirm
  r = await send('/withdraw confirm');
  check('insufficient → clean refusal', r && r.includes('Insufficient balance'), r);
  check('no signing attempt', chain.sent.length === 2);
  check('no audit row created', (await wdRows()).length === before);

  console.log('\n═══ failed tx outcome ═══');
  chain.balanceLamports = 1 * SOL;
  chain.outcome = 'failed';
  await send('/withdraw 0.3 ' + DEST);
  r = await send('/withdraw confirm');
  check('failed reply, funds-not-moved wording', r && r.startsWith('❌') && r.includes('have not moved'), r);
  rows = await wdRows();
  let last = rows[rows.length - 1];
  check('audit row failed + reason', last.status === 'failed' && /InstructionError/.test(last.fail_reason || ''),
    JSON.stringify({ status: last.status, reason: last.fail_reason }));

  console.log('\n═══ unknown tx outcome (never claim failure) ═══');
  chain.outcome = 'unknown';
  await send('/withdraw 0.3 ' + DEST);
  r = await send('/withdraw confirm');
  check('unknown → submitted wording + link', r && r.includes('not yet confirmed') && r.includes('solscan.io/tx/'), r);
  rows = await wdRows();
  last = rows[rows.length - 1];
  check('audit row stays sent with tx', last.status === 'sent' && !!last.tx,
    JSON.stringify({ status: last.status, tx: last.tx }));

  console.log(`\n${failures === 0 ? '✔ ALL CHECKS PASSED' : `✗ ${failures} CHECK(S) FAILED`}`);
  process.exit(failures === 0 ? 0 : 1);
})().catch(e => { console.error('[harness] FAILED:', e); process.exit(1); });
