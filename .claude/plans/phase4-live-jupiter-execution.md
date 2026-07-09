# Phase 4: Real Jupiter Execution (live trading behind `paper_mode = false`)

## Pre-flight facts confirmed this session

- **`@solana/web3.js` 1.98.4** and **`bs58` 6.0.0** are physically installed in `backend/backend/node_modules` (not just declared). web3.js is the classic v1 API (`Connection`, `Keypair`, `VersionedTransaction`) — exactly what Jupiter's swap API examples target. bs58 v6 is ESM, but the existing `getBs58()` loader (server.js:731) already normalizes the `.default` interop.
- **`decryptSecret`** is imported (server.js:65) and works, but is called nowhere yet — this is the signing seam.
- **Exits are currently DB-only**: `monitorPositions()` calls `closePosition()` / `partialExit()` (pure SQL UPDATEs) inline. Live selling needs a new execution wrapper in front of them.
- **`SOLANA_RPC_URL`** already exists in `.env.example` (defaults to public mainnet-beta).
- `executeBuy()` already fail-closes on `paper_mode = false` (server.js:7426) — that block is exactly what this phase replaces.

## Design decisions

### 1. New module: `backend/backend/jupiter.js` (factory pattern, lazy-loaded)

Like `crypto-utils.js`, a small sibling module — but it needs the custom no-keepalive
`fetch` wrapper (Jupiter's `lite-api.jup.ag` is Cloudflare-fronted, same premature-close
risk as DexScreener), and that wrapper lives inside server.js. So the module exports a
**factory** that server.js injects `fetch` into, loaded lazily like `getSolanaWeb3`:

```js
// jupiter.js
module.exports.createJupiter = ({ fetch, rpcUrl, slippageBps }) => ({ getQuote, buildSwapTx, sendAndConfirm, getBalanceLamports, getMintDecimals });

// server.js — same lazy pattern as getSolanaWeb3/getBs58
let _jupiter;
function getJupiter() {
  if (!_jupiter) _jupiter = require('./jupiter').createJupiter({
    fetch,
    rpcUrl: process.env.SOLANA_RPC_URL,
    slippageBps: Number(process.env.AUTO_TRADE_SLIPPAGE_BPS) || 500,
  });
  return _jupiter;
}
```

Endpoints (same host the codebase already uses for token lists):
- `GET https://lite-api.jup.ag/swap/v1/quote?inputMint=…&outputMint=…&amount=<raw>&slippageBps=…`
- `POST https://lite-api.jup.ag/swap/v1/swap` with `{ quoteResponse, userPublicKey, wrapAndUnwrapSol: true, dynamicComputeUnitLimit: true, prioritizationFeeLamports: 'auto' }` → base64 serialized tx

**Confirmation by polling, not websocket**: after `sendRawTransaction`, poll
`getSignatureStatuses` every ~2s until confirmed or `lastValidBlockHeight` passes.
web3.js's default `confirmTransaction` opens a websocket subscription — on this deploy
host (the same one that needed the no-keepalive fetch hack) a long-lived ws is exactly
the kind of connection that dies silently. Polling is boring and survivable.

### 2. Signing seam: `loadUserKeypair(userId)` in server.js

```
encrypted_privkey (DB) → decryptSecret(packed, WALLET_ENCRYPTION_KEY) → bs58.decode → Keypair.fromSecretKey
```
- Decrypted material exists only inside this function's scope; never logged, never in any
  API response, never attached to a position row or error message. Catch-blocks around it
  log `err.message` only, never the inputs.
- Called immediately before signing, not cached — a keypair held in a long-lived map is a
  bigger blast radius than a per-trade decrypt.

### 3. Double gate for live trading: new `AUTO_TRADE_LIVE_ENABLED` env

Going live should take **two deliberate flips**, not one: the user's `/paper off` AND a
global `AUTO_TRADE_LIVE_ENABLED=true`. Follows the existing self-disable convention —
when unset, `paper_mode=false` users keep hitting the current fail-closed refusal (with a
clearer log line). This means the code can merge and deploy while every wallet stays
paper-only until the founder flips the env for his own test account.

### 4. Reserve-then-execute: `status='pending'` rows

Today the one-position-per-token guard is an `ON CONFLICT` on insert — fine for paper
(insert IS the fill), wrong for live (if we insert only after the tx confirms, two
concurrent signals could both sign and send, and the loser's ON CONFLICT would silently
orphan real purchased tokens).

Live buy flow:
1. INSERT position `status='pending'` (unique index extended to cover `open` + `pending`) — this is the reservation; losing the race here costs nothing.
2. Balance check → quote → sign → send. Store the signature on the row (`entry_tx`) immediately after send.
3. Confirmed → UPDATE to `status='open'` with actual fill numbers.
4. Failed/expired → UPDATE to `status='failed'` with the error (audit trail, and the reservation releases).
5. **Reconciliation**: `monitorPositions()` re-polls any `pending` row that has an `entry_tx` — a tx can land *after* our polling window, and marking it failed while tokens arrived would strand real funds untracked. Only mark failed once the blockhash is provably expired.

### 5. Raw token amounts are the canonical unit

Jupiter quotes take/return **raw** amounts (integer, `10^decimals` scaled). Paper mode
stores UI amounts (`amount_tokens`), which is fine for math against USD prices but
useless for building a sell quote. Live positions store:
- `token_decimals` — fetched once at buy time via `getParsedAccountInfo(mint)`
- `amount_tokens_raw` (NUMERIC as string) — from the buy quote's `outAmount`, decremented by each partial sell
- `amount_tokens` stays (UI display, derived) so `/positions` and existing paper logic don't change.

### 6. Exit side: `executeClose()` / `executePartialExit()` wrappers

`monitorPositions()` currently calls the DB-only functions directly. New wrappers route
by `pos.paper`:
- **paper** → existing `closePosition`/`partialExit` unchanged (zero behavior change for current testers)
- **live** → quote token→SOL for the tranche's raw amount → sign → send → confirm → then call the same DB functions with **actual** SOL received (from the swap's `outAmount`) and append `exit_tx`.
- **Sell failure** (route not found / liquidity gone / tx failed): keep the position open, log, notify the user once ("exit failed, retrying"), retry next 30s tick. No auto-escalation of slippage in the prototype — that's how bots buy the top of a rug's exit wick. A position that fails to sell N ticks in a row is exactly the alert the founder should see manually during beta.
- SL is a full-exit of remaining raw amount; tiered TP sells `amount_tokens_raw / remainingLevels` tranches — same tranche math as paper, just in raw units.

### 7. Balance safeguard (the non-negotiable hard cap)

Immediately before signing a buy: `connection.getBalance(pubkey)` (live, not cached) and
reject unless `balanceLamports >= buyLamports + FEE_HEADROOM` (~0.01 SOL for fees +
rent-exempt minimums + wSOL account). On every confirmed buy/sell, refresh
`sol_balance_cached` from chain so `/wallet` stays honest. Also a global per-trade
ceiling `AUTO_TRADE_MAX_BUY_SOL` (default 0.1) so a fat-fingered `/settings buy 5` can't
drain a wallet in one trade during beta.

## File-by-file changes

**`backend/backend/schema.sql`** (idempotent ALTERs at the bottom, per convention)
- `positions`: `token_decimals INT`, `amount_tokens_raw NUMERIC`, `fail_reason TEXT` (tx signatures go in the **existing** `tx_hash_buy`/`tx_hash_sell` columns — no new tx columns)
- Extend the partial unique index: `WHERE status IN ('open','pending')` (drop+recreate under a new name, `IF NOT EXISTS`-guarded)
- New `withdrawals` table: `id`, `user_id`, `amount_sol`, `to_address`, `tx`, `status` (`sent`/`confirmed`/`failed`), `fail_reason`, `created_at`

**`backend/backend/jupiter.js`** (new, ~150 lines)
- `createJupiter({ fetch, rpcUrl, slippageBps })` factory: `getQuote`, `buildSwapTx`, `sendAndConfirm` (poll-based), `getBalanceLamports`, `getMintDecimals`
- Lazy-requires `@solana/web3.js` internally (same boot-safety rationale as `getSolanaWeb3`)

**`backend/backend/server.js`**
- `getJupiter()` lazy loader (top, next to `getSolanaWeb3`)
- `loadUserKeypair(userId)` (next to `generateUserWallet`)
- `executeBuy()`: replace the fail-closed block with the live path (double-gated on `AUTO_TRADE_LIVE_ENABLED`), pending-row reservation flow
- New `executeClose(pos, …)` / `executePartialExit(pos, …)`; `monitorPositions()` calls these instead of the DB functions directly; add pending-row reconciliation at the top of the tick
- `refreshWalletBalance(userId)` after confirmed trades; `/wallet` command shows live-mode indicator
- Buy/sell Telegram DMs include a Solscan tx link for live trades
- `/paper off` requires `/paper off confirm` and warns it trades real SOL (only takes effect if `AUTO_TRADE_LIVE_ENABLED` is also on — say so in the reply)
- Export new pieces via `module.exports._test`

**`backend/backend/.env.example`**
- `AUTO_TRADE_LIVE_ENABLED` (default false, documented as the second key of the two-key launch)
- `AUTO_TRADE_SLIPPAGE_BPS` (default 500 — memecoins need wide slippage; document the tradeoff)
- `AUTO_TRADE_MAX_BUY_SOL` (default 0.1)

**`backend/backend/test-jupiter-live.js`** (new, manual — like `test-openrouter.js`)
- Founder-only script: derives keypair from a `TEST_*` env override or the founder's own user row, does one 0.01 SOL buy of a liquid token (e.g. a top pump.fun graduate), confirms, sells it back, prints both Solscan links. Never runs from a scheduler.

### 8. `/withdraw` — in Phase 4, before any real deposit (founder requirement)

Hard rule: **no wallet gets funded — including the founder's own test deposit — before
funds can come back out.** So `/withdraw` ships in this phase, and in the build order it
lands *before* the live-trading test step.

- `/withdraw <amount|all> <address>` — validates the address (must parse as a Solana
  `PublicKey`), then replies with a summary and asks for `/withdraw confirm` within 60s
  (pending request held in an in-memory map keyed by chat id; expires silently).
- On confirm: live `getBalance` at sign time (same discipline as buys), require
  `amount + FEE_HEADROOM ≤ balance`; `all` = balance − fee headroom. Plain
  `SystemProgram.transfer` signed via `loadUserKeypair`, sent and confirmed by the same
  polling path as swaps.
- **Gating**: requires `AUTO_TRADE_ENABLED` (the command surface's existing gate) but
  deliberately NOT `AUTO_TRADE_LIVE_ENABLED` — the live flag gates *automated spending*;
  getting your own money out must never depend on trading being armed.
- Audit trail: new `withdrawals` table (user_id, amount_sol, to_address, tx, status,
  created_at) — every real fund movement leaves a row.

## Build order within Phase 4

1. Schema ALTERs (incl. `withdrawals` table) + `.env.example` docs
2. `jupiter.js` module + `getJupiter()` + `loadUserKeypair()` (no callers yet — deployable, inert)
3. `/withdraw` command (validate → confirm → transfer → confirm-by-poll → audit row)
4. Live `executeBuy` path with pending-reservation flow
5. `executeClose`/`executePartialExit` + `monitorPositions` wiring + reconciliation
6. Balance refresh, Telegram tx links, `/paper off confirm`
7. `test-jupiter-live.js` → founder runs one tiny mainnet round-trip (0.01 SOL) — only after `/withdraw` is verified working with the same deposit

## Safeguards audit (CLAUDE.md non-negotiables → where enforced)

| Safeguard | Enforcement point |
|---|---|
| Keys encrypted at rest, never logged/returned | `loadUserKeypair` scope-only decrypt; no key material in errors, logs, or rows |
| Never spend more than balance, checked at sign time | Live `getBalance` + fee headroom check inside `executeBuy`, after decrypt, before sign |
| One open position per user per token | `pending`+`open` unique index reservation *before* any tx is signed |
| Kill switch | `AUTO_TRADE_ENABLED` (existing, halts everything) + `AUTO_TRADE_LIVE_ENABLED` (new, halts only real-money signing) + per-user `/pause` |

## Explicitly out of scope (deliberate, prototype-first)

- Slippage auto-escalation on failed sells, MEV protection (Jito), multi-RPC failover
- Devnet anything (per CLAUDE.md — no memecoin liquidity there, false signal)
