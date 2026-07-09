'use strict';

// Jupiter swap execution + Solana RPC helpers for the auto-trade bot (Phase 4).
//
// Factory pattern, not a plain module: server.js must inject its custom
// no-keepalive `fetch` wrapper. Jupiter's lite-api.jup.ag is Cloudflare-fronted
// like DexScreener/pump.fun — the exact hosts that produced the "premature
// close" errors the wrapper exists to fight — so using global fetch here would
// reintroduce the bug class on the most money-sensitive calls in the codebase.
//
// @solana/web3.js is lazy-required (same rationale as getSolanaWeb3 in
// server.js): merely loading this module must never pull the dependency in, so
// the server boots fine when the auto-trade feature is dark.
//
// AMOUNTS: everything crossing this module is RAW integer units — lamports for
// SOL, 10^decimals base units for tokens. Jupiter's quote/swap API only speaks
// raw. Callers convert to/from human amounts at the edges (positions store
// amount_tokens_raw as the canonical unit for exactly this reason).

const JUP_SWAP_BASE = 'https://lite-api.jup.ag/swap/v1';
const LAMPORTS_PER_SOL = 1_000_000_000;

let _web3;
function getWeb3() {
  if (!_web3) _web3 = require('@solana/web3.js');
  return _web3;
}

function solToLamports(sol) {
  return Math.round(Number(sol) * LAMPORTS_PER_SOL);
}
function lamportsToSol(lamports) {
  return Number(lamports) / LAMPORTS_PER_SOL;
}

// Cheap validity check for user-supplied addresses (/withdraw): a real base58
// 32-byte ed25519 public key parses, anything else throws.
function isValidAddress(str) {
  try {
    const { PublicKey } = getWeb3();
    return Boolean(new PublicKey(String(str)));
  } catch (_) {
    return false;
  }
}

function createJupiter({ fetch, rpcUrl, slippageBps = 500 }) {
  if (typeof fetch !== 'function') throw new Error('createJupiter: fetch (the custom wrapper) is required');
  if (!rpcUrl) throw new Error('createJupiter: rpcUrl is required (SOLANA_RPC_URL)');

  let _conn;
  function getConnection() {
    if (!_conn) {
      const { Connection } = getWeb3();
      // 'confirmed' commitment: the standard bot tradeoff — 'processed' can be
      // rolled back, 'finalized' adds ~10-20s to every confirmation.
      _conn = new Connection(rpcUrl, { commitment: 'confirmed' });
    }
    return _conn;
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ── Jupiter HTTP ──────────────────────────────────────────────────────────

  // GET /quote. Returns the full quoteResponse object — pass it UNMODIFIED to
  // buildSwapTx (Jupiter validates it server-side; cherry-picking fields breaks
  // the swap call). Key fields callers read: outAmount (raw), priceImpactPct.
  async function getQuote({ inputMint, outputMint, amountRaw, slippage }) {
    const params = new URLSearchParams({
      inputMint,
      outputMint,
      amount: String(amountRaw),
      slippageBps: String(slippage != null ? slippage : slippageBps),
    });
    const r = await fetch(`${JUP_SWAP_BASE}/quote?${params}`, {
      timeout: 20000,
      headers: { Accept: 'application/json' },
    });
    const data = await r.json().catch(() => null);
    if (!r.ok || !data || data.error) {
      // Jupiter returns {error: "..."} with a 200 in some no-route cases —
      // treat both shapes as failure. "no route" here usually means the
      // token's liquidity is gone (rugged/migrated), not a transient blip.
      throw new Error(`jupiter quote failed: ${(data && data.error) || `HTTP ${r.status}`}`);
    }
    if (!data.outAmount) throw new Error('jupiter quote failed: no outAmount in response');
    return data;
  }

  // POST /swap: quote → unsigned serialized VersionedTransaction (base64) +
  // lastValidBlockHeight (the expiry horizon pollSignature checks against).
  async function buildSwapTx({ quoteResponse, userPublicKey }) {
    const r = await fetch(`${JUP_SWAP_BASE}/swap`, {
      method: 'POST',
      timeout: 20000,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        quoteResponse,
        userPublicKey,
        wrapAndUnwrapSol: true,          // pay/receive native SOL, no manual wSOL account
        dynamicComputeUnitLimit: true,   // right-size CU instead of the 1.4M default
        prioritizationFeeLamports: 'auto',
      }),
    });
    const data = await r.json().catch(() => null);
    if (!r.ok || !data || !data.swapTransaction) {
      throw new Error(`jupiter swap build failed: ${(data && data.error) || `HTTP ${r.status}`}`);
    }
    return {
      txBase64: data.swapTransaction,
      lastValidBlockHeight: data.lastValidBlockHeight || null,
    };
  }

  // ── Confirmation: poll, never subscribe ───────────────────────────────────
  // web3.js's confirmTransaction opens a WEBSOCKET subscription; a long-lived
  // ws on this deploy host is the same class of connection the no-keepalive
  // fetch wrapper exists to avoid. Boring 2s polling survives anything.
  //
  // Outcomes (callers must handle all four):
  //   'confirmed' — landed at confirmed/finalized commitment
  //   'failed'    — landed but the program errored (error field says why)
  //   'expired'   — blockhash provably expired unlanded; safe to treat as failed
  //   'unknown'   — polling window ended without proof either way. The tx may
  //                 STILL land — caller must reconcile later (pending-row
  //                 re-poll in monitorPositions), never assume failure.
  async function pollSignature(signature, lastValidBlockHeight, opts = {}) {
    const intervalMs = opts.intervalMs || 2000;
    const maxWaitMs = opts.maxWaitMs || 90000;
    const conn = getConnection();
    const started = Date.now();

    for (;;) {
      const res = await conn.getSignatureStatuses([signature]).catch(() => null);
      const st = res && res.value && res.value[0];
      if (st) {
        if (st.err) return { status: 'failed', error: JSON.stringify(st.err) };
        if (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized') {
          return { status: 'confirmed' };
        }
      }
      if (lastValidBlockHeight) {
        const height = await conn.getBlockHeight('confirmed').catch(() => null);
        if (height != null && height > lastValidBlockHeight) {
          // One last status check — the height can pass while the status cache
          // is still catching up on a tx that actually made it in.
          const again = await conn.getSignatureStatuses([signature]).catch(() => null);
          const st2 = again && again.value && again.value[0];
          if (st2 && st2.err) return { status: 'failed', error: JSON.stringify(st2.err) };
          if (st2 && (st2.confirmationStatus === 'confirmed' || st2.confirmationStatus === 'finalized')) {
            return { status: 'confirmed' };
          }
          return { status: 'expired' };
        }
      }
      if (Date.now() - started > maxWaitMs) return { status: 'unknown' };
      await sleep(intervalMs);
    }
  }

  // Sign a Jupiter-built swap tx and send it. Returns { signature, status,
  // error? } — the signature is returned EVEN when status isn't 'confirmed',
  // so callers can persist it (tx_hash_buy/sell) before deciding what to do.
  async function sendAndConfirm({ txBase64, keypair, lastValidBlockHeight }) {
    const { VersionedTransaction } = getWeb3();
    const conn = getConnection();
    const tx = VersionedTransaction.deserialize(Buffer.from(txBase64, 'base64'));
    tx.sign([keypair]);
    const signature = await conn.sendRawTransaction(tx.serialize(), {
      skipPreflight: false,   // let the RPC simulate first — catches slippage/balance errors for free
      maxRetries: 2,
    });
    const outcome = await pollSignature(signature, lastValidBlockHeight);
    return { signature, ...outcome };
  }

  // Plain SOL transfer (/withdraw). Same sign → send → poll-confirm discipline
  // as swaps, no Jupiter involved.
  async function sendSolTransfer({ keypair, toAddress, lamports }) {
    const { SystemProgram, Transaction, PublicKey } = getWeb3();
    const conn = getConnection();
    const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash('confirmed');
    const tx = new Transaction({
      feePayer: keypair.publicKey,
      blockhash,
      lastValidBlockHeight,
    }).add(
      SystemProgram.transfer({
        fromPubkey: keypair.publicKey,
        toPubkey: new PublicKey(toAddress),
        lamports: Math.round(Number(lamports)),
      })
    );
    tx.sign(keypair);
    const signature = await conn.sendRawTransaction(tx.serialize(), { maxRetries: 2 });
    const outcome = await pollSignature(signature, lastValidBlockHeight);
    return { signature, ...outcome };
  }

  // ── RPC reads ─────────────────────────────────────────────────────────────

  // LIVE on-chain balance — the non-negotiable pre-sign check reads this, not
  // sol_balance_cached. Throws on RPC failure (callers must fail-closed: no
  // balance proof, no trade).
  async function getBalanceLamports(pubkeyStr) {
    const { PublicKey } = getWeb3();
    return getConnection().getBalance(new PublicKey(pubkeyStr));
  }

  // Mint decimals, read once at buy time and stored on the position
  // (token_decimals) — needed to build raw-amount sell quotes later.
  async function getMintDecimals(mint) {
    const { PublicKey } = getWeb3();
    const info = await getConnection().getParsedAccountInfo(new PublicKey(mint));
    const decimals = info && info.value && info.value.data
      && info.value.data.parsed && info.value.data.parsed.info
      ? info.value.data.parsed.info.decimals : undefined;
    if (!Number.isInteger(decimals)) {
      throw new Error(`getMintDecimals: could not read decimals for ${mint}`);
    }
    return decimals;
  }

  // Wallet's RAW balance of one mint, summed across its token accounts.
  // This is reconciliation's GROUND TRUTH ("did the tokens actually arrive /
  // leave?") and the pre-sell idempotency clamp ("never sell more than held").
  // Returns { raw: string, decimals: number|null } — decimals null only when
  // the wallet holds no account for the mint (raw '0').
  async function getTokenBalanceRaw(ownerPubkeyStr, mint) {
    const { PublicKey } = getWeb3();
    const res = await getConnection().getParsedTokenAccountsByOwner(
      new PublicKey(ownerPubkeyStr), { mint: new PublicKey(mint) });
    let raw = 0n;
    let decimals = null;
    for (const { account } of (res && res.value) || []) {
      const info = account && account.data && account.data.parsed
        && account.data.parsed.info;
      const amt = info && info.tokenAmount;
      if (!amt) continue;
      raw += BigInt(amt.amount);
      if (decimals == null && Number.isInteger(amt.decimals)) decimals = amt.decimals;
    }
    return { raw: raw.toString(), decimals };
  }

  // One-shot signature status for reconciliation — a single read, unlike
  // pollSignature's loop. searchTransactionHistory: true because reconciled
  // txs are minutes old, past the RPC's recent-status cache.
  // Returns 'confirmed' | 'failed' | 'not_found' ('processed' counts as
  // not_found — it can still be rolled back, which is not proof either way).
  async function getSignatureStatusOnce(signature) {
    const res = await getConnection()
      .getSignatureStatuses([signature], { searchTransactionHistory: true })
      .catch(() => null);
    const st = res && res.value && res.value[0];
    if (!st) return 'not_found';
    if (st.err) return 'failed';
    if (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized') return 'confirmed';
    return 'not_found';
  }

  return {
    getConnection,
    getQuote,
    buildSwapTx,
    sendAndConfirm,
    sendSolTransfer,
    pollSignature,
    getBalanceLamports,
    getMintDecimals,
    getTokenBalanceRaw,
    getSignatureStatusOnce,
  };
}

module.exports = {
  createJupiter,
  isValidAddress,
  solToLamports,
  lamportsToSol,
  LAMPORTS_PER_SOL,
};
