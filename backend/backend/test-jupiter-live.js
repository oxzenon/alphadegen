'use strict';

// ══════════════════════════════════════════════════════════════════════════
// test-jupiter-live.js — FOUNDER-ONLY, MANUAL live-execution probe (Step 7).
//
// Purpose: prove the REAL money path end-to-end with tiny amounts, one
// transaction at a time, each fired only after an explicit typed confirmation.
// It mirrors the production executeLiveBuy sequence (server.js:7843) —
// getMintDecimals → getQuote → buildSwapTx → HARD on-chain balance gate →
// decrypt keypair → sign → poll-confirm → verify tokens landed — but drives it
// by hand instead of from a GMGN signal.
//
// WHAT THIS IS NOT:
//   • NOT wired to any scheduler. It refuses to run unless invoked directly
//     as `node test-jupiter-live.js …` (require.main guard below). Importing
//     it is a hard error, so nothing in the server can ever call it.
//   • NOT the pg-mem harness (test-autotrade-live.js). This touches the REAL
//     mainnet, the REAL Postgres wallet row, and REAL SOL.
//   • It deliberately does NOT write to the positions/withdrawals tables —
//     it's an isolated execution probe, so production accounting stays clean
//     and the monitorPositions loop can never pick up a row this script made.
//
// PERMANENT SAFETY GUARDS (not workarounds — keep them forever):
//   1. Pubkey assertion hard-stop: the keypair decrypted from the DB must
//      derive EXACTLY EXPECTED_PUBKEY, or the script aborts before touching
//      the chain. Catches a wrong wallet row, a wrong encryption key, a wrong
//      DATABASE_URL pointing at the wrong environment — anything that would
//      otherwise sign with a keypair you didn't mean to.
//   2. AUTO_TRADE_MAX_BUY_SOL cap: a buy larger than the platform ceiling is
//      refused here too, exactly like executeLiveBuy.
//   3. Hard on-chain balance gate immediately before signing (live getBalance,
//      never the cached column).
//   4. Typed confirmation before EVERY real transaction. Ctrl-C at any prompt
//      aborts with nothing signed.
//
// USAGE:
//   node test-jupiter-live.js                 # steps 1–3 only: derive + assert
//                                             #   pubkey + report balances. NO trade.
//   node test-jupiter-live.js buy <MINT>      # quote + (typed-confirm) buy 0.01 SOL of MINT
//   node test-jupiter-live.js sell <MINT>     # quote + (typed-confirm) sell ALL held MINT → SOL
//
// The default (no args) is safe to run the moment DATABASE_URL + the prod
// WALLET_ENCRYPTION_KEY are present, even with an empty wallet — it just
// reports "0 SOL, nothing to trade" and exits. Run it that way FIRST to
// confirm the derive + assert path before any funds exist.
// ══════════════════════════════════════════════════════════════════════════

// Refuse to be imported — this must only ever run as a hand-invoked CLI.
if (require.main !== module) {
  throw new Error('test-jupiter-live.js is a manual founder script and must not be imported/required');
}

require('dotenv').config();   // real env — NOT override; this uses prod DATABASE_URL + key

const readline = require('readline');
const { createJupiter, solToLamports, lamportsToSol, isValidAddress } = require('./jupiter');
const { decrypt: decryptSecret } = require('./crypto-utils');

// ── The wallet this script is allowed to touch. The assertion below makes this
// the single source of truth: if the DB/key/env ever derive a different pubkey,
// the script stops rather than sign with the wrong wallet. ────────────────────
const EXPECTED_PUBKEY = 'BAUyNCBafbamh3zMRahRYNzAQpWKF1MKuG7k1JfmNjTD';

const WSOL_MINT = 'So11111111111111111111111111111111111111112';
// Mirror the production constants so behaviour matches executeLiveBuy exactly.
const BUY_SOL = Number(process.env.TEST_BUY_SOL) || 0.01;
const MAX_BUY_SOL = Number(process.env.AUTO_TRADE_MAX_BUY_SOL) || 0.1;
const SLIPPAGE_BPS = Number(process.env.AUTO_TRADE_SLIPPAGE_BPS) || 500;
const SWAP_FEE_HEADROOM_SOL = 0.01;   // == server.js SWAP_FEE_HEADROOM_SOL

// ── Custom no-keepalive fetch wrapper, copied verbatim from server.js (top of
// file). Jupiter's lite-api.jup.ag is Cloudflare-fronted like DexScreener, so
// the swap calls need the SAME dispatcher the server uses — using global fetch
// here would reintroduce the "premature close" bug class on money calls. ──────
let _undici = null;
try { _undici = require('undici'); } catch (e) { console.warn('[fetch] undici missing:', e.message); }
const _externalDispatcher = _undici ? new _undici.Agent({
  keepAliveTimeout: 1,
  keepAliveMaxTimeout: 1,
  connect: { timeout: 10_000, autoSelectFamily: true, autoSelectFamilyAttemptTimeout: 500 },
}) : null;
const _nativeFetch = (_undici && _undici.fetch) || global.fetch;
function _describeCause(cause) {
  if (!cause) return null;
  if (Array.isArray(cause.errors) && cause.errors.length) {
    return cause.errors.map(e => `${e.code || ''} ${e.message || e}`.trim()).join(' | ');
  }
  return `${cause.code || cause.name || ''} ${cause.message || cause}`.trim();
}
const fetch = _nativeFetch
  ? function fetch(url, opts = {}) {
      const o = { ...opts };
      if (o.timeout != null && o.signal == null) {
        try { o.signal = AbortSignal.timeout(o.timeout); } catch (_) {}
      }
      delete o.timeout;
      o.headers = { 'Accept-Encoding': 'identity', ...(o.headers || {}) };
      if (_externalDispatcher && !o.dispatcher) o.dispatcher = _externalDispatcher;
      return _nativeFetch(url, o).catch(err => {
        const cause = _describeCause(err && err.cause);
        if (cause) err.message = `${err.message} | cause: ${cause}`;
        throw err;
      });
    }
  : require('node-fetch');

const RPC_URL = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com';
const jup = createJupiter({ fetch, rpcUrl: RPC_URL, slippageBps: SLIPPAGE_BPS });

// ── Small helpers ─────────────────────────────────────────────────────────
function die(msg) { console.error(`\n✖ ${msg}`); process.exit(1); }

// Ask a free-form question. Ctrl-C / EOF => abort (nothing signed).
function ask(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (answer) => { rl.close(); resolve(String(answer).trim()); });
  });
}

// Typed confirmation gate: the founder must type EXACTLY `phrase` to proceed.
// Anything else (including empty / "no") aborts the whole script — fail-closed.
async function confirmExact(phrase, context) {
  console.log(`\n${context}`);
  const typed = await ask(`   Type exactly  ${phrase}  to proceed (anything else aborts): `);
  if (typed !== phrase) die(`Confirmation "${typed}" did not match "${phrase}" — aborted. Nothing signed.`);
  console.log('   ✓ confirmed\n');
}

// Preflight: env + DB row + decrypt + THE PUBKEY ASSERTION. Returns { userId,
// keypair, pubkey }. Mirrors server.js loadUserKeypair (846) but locates the
// wallet by its known public key so it's deterministically "my own account".
async function deriveFounderKeypair(pool) {
  if (!process.env.WALLET_ENCRYPTION_KEY) die('WALLET_ENCRYPTION_KEY not set — cannot decrypt the wallet.');
  if (!process.env.DATABASE_URL) die('DATABASE_URL not set — this script reads the encrypted key from Postgres. Point it at production (or run on the prod host).');

  let rows;
  try {
    ({ rows } = await pool.query(
      'SELECT user_id, encrypted_privkey, public_key FROM user_wallets WHERE public_key = $1',
      [EXPECTED_PUBKEY]));
  } catch (err) {
    die(`DB query failed (${err.message}). Is DATABASE_URL reachable from here?`);
  }
  if (!rows.length) die(`No user_wallets row with public_key ${EXPECTED_PUBKEY}. Wrong database, or the wallet was never created.`);

  const { user_id: userId, encrypted_privkey, public_key: storedPubkey } = rows[0];

  // Decrypt → bs58 → Keypair, exactly as loadUserKeypair does. Decrypted
  // material stays in this scope: never logged, never returned upward.
  const { Keypair } = require('@solana/web3.js');
  const bs58mod = require('bs58');
  const bs58 = bs58mod && bs58mod.default ? bs58mod.default : bs58mod;
  let keypair;
  try {
    const secretB58 = decryptSecret(encrypted_privkey, process.env.WALLET_ENCRYPTION_KEY);
    keypair = Keypair.fromSecretKey(bs58.decode(secretB58));
  } catch (err) {
    die(`Decrypt/derive failed (${err.message}). WALLET_ENCRYPTION_KEY likely does not match the one that created this wallet.`);
  }

  const derived = keypair.publicKey.toBase58();

  // ── GUARD #1: the permanent pubkey assertion. Two independent checks. ──────
  if (storedPubkey !== EXPECTED_PUBKEY) {
    die(`DB public_key (${storedPubkey}) != EXPECTED_PUBKEY (${EXPECTED_PUBKEY}).`);
  }
  if (derived !== EXPECTED_PUBKEY) {
    die(`SAFETY STOP: derived keypair (${derived}) != EXPECTED_PUBKEY (${EXPECTED_PUBKEY}). ` +
        `The decrypted key does not control the wallet this script targets. Refusing to sign anything.`);
  }

  console.log(`✓ pubkey assertion passed — derived ${derived} (user ${userId})`);
  return { userId, keypair, pubkey: derived };
}

// Live SOL/USD via WSOL on DexScreener — best-effort, only for readable P&L.
async function getSolPriceUsd() {
  try {
    const r = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${WSOL_MINT}`,
      { timeout: 15000, headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' } });
    if (!r.ok) return null;
    const data = await r.json();
    const pairs = Array.isArray(data.pairs) ? data.pairs : [];
    pairs.sort((a, b) => Number(b.liquidity?.usd || 0) - Number(a.liquidity?.usd || 0));
    const p = pairs[0] && Number(pairs[0].priceUsd);
    return p > 0 ? p : null;
  } catch (_) { return null; }
}

// Steps 1–3: report on-chain SOL + the target token's balance (if given).
async function reportState(pubkey, mint) {
  const lamports = await jup.getBalanceLamports(pubkey);
  const sol = lamportsToSol(lamports);
  const solPrice = await getSolPriceUsd();
  console.log('\n── on-chain state ─────────────────────────────');
  console.log(`   wallet:  ${pubkey}`);
  console.log(`   SOL:     ${sol.toFixed(6)} SOL${solPrice ? `  (~$${(sol * solPrice).toFixed(2)}, SOL=$${solPrice.toFixed(2)})` : ''}`);
  if (mint) {
    const { raw, decimals } = await jup.getTokenBalanceRaw(pubkey, mint);
    const ui = decimals != null ? Number(raw) / Math.pow(10, decimals) : 0;
    console.log(`   token:   ${mint}`);
    console.log(`   holding: ${raw === '0' ? '0 (no token account)' : `${ui} (raw ${raw}, ${decimals} decimals)`}`);
  }
  console.log('───────────────────────────────────────────────');
  return { lamports, sol, solPrice };
}

// ── BUY: quote 0.01 SOL → MINT, show it, typed-confirm, sign, confirm ────────
async function doBuy(pool, mint) {
  if (!isValidAddress(mint)) die(`"${mint}" is not a valid Solana mint address.`);
  if (mint === WSOL_MINT) die('Refusing to "buy" WSOL with SOL.');

  // GUARD #2: platform cap, same as executeLiveBuy.
  if (BUY_SOL > MAX_BUY_SOL) die(`TEST_BUY_SOL ${BUY_SOL} exceeds AUTO_TRADE_MAX_BUY_SOL ${MAX_BUY_SOL}.`);

  const { keypair, pubkey } = await deriveFounderKeypair(pool);
  const state = await reportState(pubkey, mint);

  const buyLamports = solToLamports(BUY_SOL);
  // GUARD #3 (advisory here; hard read happens again right before signing).
  if (state.lamports < buyLamports + solToLamports(SWAP_FEE_HEADROOM_SOL)) {
    die(`Insufficient SOL: need ~${(BUY_SOL + SWAP_FEE_HEADROOM_SOL).toFixed(4)} (buy + fee headroom), have ${state.sol.toFixed(6)}.`);
  }

  console.log(`\n[1/4] reading mint decimals for ${mint} …`);
  const decimals = await jup.getMintDecimals(mint);

  console.log(`[2/4] quoting ${BUY_SOL} SOL → token (slippage ${SLIPPAGE_BPS}bps) …`);
  const quote = await jup.getQuote({ inputMint: WSOL_MINT, outputMint: mint, amountRaw: buyLamports });
  const outUi = Number(quote.outAmount) / Math.pow(10, decimals);
  const impact = quote.priceImpactPct != null ? `${(Number(quote.priceImpactPct) * 100).toFixed(3)}%` : 'n/a';
  console.log(`      → expect ~${outUi} tokens  |  price impact ${impact}`);
  console.log(`      → est. cost: ${BUY_SOL} SOL + ~0.000005 network fee + priority fee (auto) + ~0.002 temp wSOL rent (refunded)`);

  console.log('[3/4] building swap tx …');
  const { txBase64, lastValidBlockHeight } = await jup.buildSwapTx({ quoteResponse: quote, userPublicKey: pubkey });

  // GUARD #3 (hard): live on-chain read immediately before signing.
  const liveLamports = await jup.getBalanceLamports(pubkey);
  if (liveLamports < buyLamports + solToLamports(SWAP_FEE_HEADROOM_SOL)) {
    die(`Hard balance gate: on-chain ${lamportsToSol(liveLamports).toFixed(6)} SOL < required. Not signing.`);
  }

  await confirmExact('BUY',
    `About to sign a REAL buy: ${BUY_SOL} SOL → ~${outUi} tokens of ${mint}.\n` +
    `   Watch on Solscan for: a Jupiter swap, SOL out ≈ ${BUY_SOL}, token balance appearing on ${pubkey}.`);

  console.log('[4/4] signing + sending + polling …');
  const result = await jup.sendAndConfirm({ txBase64, keypair, lastValidBlockHeight });
  console.log(`\n   signature: ${result.signature}`);
  console.log(`   https://solscan.io/tx/${result.signature}`);
  console.log(`   status: ${result.status}${result.error ? ` (${result.error})` : ''}`);

  if (result.status === 'confirmed') {
    // Ground-truth: read what actually landed, not the quote estimate.
    const { raw } = await jup.getTokenBalanceRaw(pubkey, mint);
    console.log(`   ✓ on-chain token balance now: raw ${raw} (${Number(raw) / Math.pow(10, decimals)} tokens)`);
    console.log(`\n   NEXT (when you're ready — run it yourself, nothing auto-fires):`);
    console.log(`     node test-jupiter-live.js sell ${mint}`);
  } else if (result.status === 'unknown') {
    console.log('   ⏳ UNCONFIRMED — the tx may still land. Check the Solscan link before retrying; do NOT assume it failed.');
  } else {
    console.log('   ✖ did not land — funds were not spent (or will be reverted). Safe to retry.');
  }
}

// ── SELL: sell the FULL on-chain balance of MINT → SOL, typed-confirm ────────
async function doSell(pool, mint) {
  if (!isValidAddress(mint)) die(`"${mint}" is not a valid Solana mint address.`);

  const { keypair, pubkey } = await deriveFounderKeypair(pool);
  await reportState(pubkey, mint);

  // Idempotency clamp / ground truth: sell exactly what the wallet holds.
  const { raw, decimals } = await jup.getTokenBalanceRaw(pubkey, mint);
  if (raw === '0' || !decimals) die('Wallet holds none of this token — nothing to sell.');
  const heldUi = Number(raw) / Math.pow(10, decimals);

  console.log(`\n[1/3] quoting sell of ALL ${heldUi} tokens → SOL (slippage ${SLIPPAGE_BPS}bps) …`);
  const quote = await jup.getQuote({ inputMint: mint, outputMint: WSOL_MINT, amountRaw: raw });
  const outSol = Number(quote.outAmount) / 1e9;
  const impact = quote.priceImpactPct != null ? `${(Number(quote.priceImpactPct) * 100).toFixed(3)}%` : 'n/a';
  console.log(`      → expect ~${outSol.toFixed(6)} SOL back  |  price impact ${impact}`);
  const pnl = outSol - BUY_SOL;
  console.log(`      → rough round-trip P&L vs ${BUY_SOL} SOL basis: ${pnl >= 0 ? '+' : ''}${pnl.toFixed(6)} SOL (before fees; tiny loss expected from spread+fees)`);

  console.log('[2/3] building swap tx …');
  const { txBase64, lastValidBlockHeight } = await jup.buildSwapTx({ quoteResponse: quote, userPublicKey: pubkey });

  await confirmExact('SELL ALL',
    `About to sign a REAL sell: ALL ${heldUi} tokens of ${mint} → ~${outSol.toFixed(6)} SOL.\n` +
    `   Watch on Solscan for: a Jupiter swap, token balance → 0, SOL in ≈ ${outSol.toFixed(6)}.`);

  console.log('[3/3] signing + sending + polling …');
  const result = await jup.sendAndConfirm({ txBase64, keypair, lastValidBlockHeight });
  console.log(`\n   signature: ${result.signature}`);
  console.log(`   https://solscan.io/tx/${result.signature}`);
  console.log(`   status: ${result.status}${result.error ? ` (${result.error})` : ''}`);

  if (result.status === 'confirmed') {
    const after = await jup.getTokenBalanceRaw(pubkey, mint);
    console.log(`   ✓ token balance now: raw ${after.raw} (expect 0)`);
    const solAfter = lamportsToSol(await jup.getBalanceLamports(pubkey));
    console.log(`   ✓ wallet SOL now: ${solAfter.toFixed(6)} SOL`);
  } else if (result.status === 'unknown') {
    console.log('   ⏳ UNCONFIRMED — may still land. Check Solscan; the tokens may or may not have left yet.');
  } else {
    console.log('   ✖ sell did not land — you still hold the tokens. Safe to retry.');
  }
}

(async () => {
  const pool = require('./db');   // real pg Pool from DATABASE_URL
  const [, , cmd, mint] = process.argv;
  try {
    if (!cmd) {
      // Default: steps 1–3 only. Safe with an empty wallet — reports and exits.
      const { pubkey } = await deriveFounderKeypair(pool);
      await reportState(pubkey, null);
      console.log('\nNo trade requested. To trade (each step typed-confirmed):');
      console.log('  node test-jupiter-live.js buy  <MINT>');
      console.log('  node test-jupiter-live.js sell <MINT>');
    } else if (cmd === 'buy') {
      if (!mint) die('Usage: node test-jupiter-live.js buy <MINT>');
      await doBuy(pool, mint);
    } else if (cmd === 'sell') {
      if (!mint) die('Usage: node test-jupiter-live.js sell <MINT>');
      await doSell(pool, mint);
    } else {
      die(`Unknown command "${cmd}". Use: (none) | buy <MINT> | sell <MINT>`);
    }
  } catch (err) {
    // err.message only — never key material, never inputs (loadUserKeypair contract).
    die(`Unexpected error: ${err && err.message}`);
  } finally {
    try { await pool.end(); } catch (_) {}
  }
})();
