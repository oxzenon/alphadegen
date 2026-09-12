-- AlphaDegen PostgreSQL schema
-- Run this once against your Railway database to initialize tables.

CREATE TABLE IF NOT EXISTS users (
  id                    SERIAL PRIMARY KEY,
  email                 TEXT UNIQUE NOT NULL,
  password_hash         TEXT,
  name                  TEXT,
  is_early_adopter      BOOLEAN NOT NULL DEFAULT FALSE,
  early_adopter_number  INT,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  session_token         TEXT,
  username              TEXT,
  google_user_id        TEXT,
  annual_plan           BOOLEAN NOT NULL DEFAULT FALSE,
  default_data_source   TEXT NOT NULL DEFAULT 'pump',
  jobber_skills         TEXT[] NOT NULL DEFAULT '{}',
  notification_prefs    JSONB NOT NULL DEFAULT '{}',
  active_jobber_session JSONB,
  reset_code            TEXT,
  reset_code_expires_at TIMESTAMPTZ,
  reset_code_attempts   INT NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS subscriptions (
  id            SERIAL PRIMARY KEY,
  user_id       INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan          TEXT NOT NULL DEFAULT 'free',
  status        TEXT NOT NULL DEFAULT 'trial',
  trial_ends_at TIMESTAMPTZ,
  renews_at     TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS credits (
  id            SERIAL PRIMARY KEY,
  user_id       INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  balance       INT NOT NULL DEFAULT 3,
  purchased     INT NOT NULL DEFAULT 0,
  last_reset_at DATE
);

CREATE TABLE IF NOT EXISTS credit_txns (
  id         SERIAL PRIMARY KEY,
  user_id    INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  amount     INT NOT NULL,
  reason     TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS jobs (
  id             SERIAL PRIMARY KEY,
  source         TEXT NOT NULL,
  source_job_id  TEXT NOT NULL,
  title          TEXT NOT NULL,
  company_name   TEXT,
  location       TEXT,
  remote         BOOLEAN NOT NULL DEFAULT FALSE,
  description    TEXT,
  apply_url      TEXT,
  salary_min     INT,
  salary_max     INT,
  posted_at      TIMESTAMPTZ,
  tags           TEXT[] NOT NULL DEFAULT '{}',
  dedupe_hash    TEXT UNIQUE,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS saved_searches (
  id          SERIAL PRIMARY KEY,
  user_id     INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  keywords    TEXT NOT NULL,
  location    TEXT,
  remote_only BOOLEAN NOT NULL DEFAULT FALSE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS saved_jobs (
  id         SERIAL PRIMARY KEY,
  user_id    INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  job_id     INT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, job_id)
);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id         SERIAL PRIMARY KEY,
  user_id    INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint   TEXT NOT NULL,
  p256dh     TEXT NOT NULL,
  auth       TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS notified_jobs (
  id              SERIAL PRIMARY KEY,
  user_id         INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  job_id          INT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  saved_search_id INT NOT NULL REFERENCES saved_searches(id) ON DELETE CASCADE,
  notified_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, job_id, saved_search_id)
);

CREATE TABLE IF NOT EXISTS ingest_counts (
  id       SERIAL PRIMARY KEY,
  user_id  INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day      DATE NOT NULL,
  count    INT NOT NULL DEFAULT 0,
  UNIQUE (user_id, day)
);

-- Idempotent migrations for databases initialized before column renames.
-- Safe to re-run.
ALTER TABLE users ADD COLUMN IF NOT EXISTS google_user_id TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS name TEXT;

-- Phase 3: AI call track-record (leaderboard source of truth).
-- The deploy host's storage/ folder is ephemeral and wiped on every redeploy,
-- so the JSONL log alone loses the leaderboard each time. This table is the
-- durable mirror: every call + its grade updates upsert here, and the server
-- hydrates callsIndex from here on boot. `data` holds the full record as JSONB
-- so new fields ride along without migrations; the columns are just for
-- indexing / windowed loads.
CREATE TABLE IF NOT EXISTS calls (
  id          TEXT PRIMARY KEY,
  ca          TEXT,
  ts          BIGINT,
  source      TEXT,
  outcome     TEXT,
  data        JSONB NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS calls_ts_idx ON calls (ts);
CREATE INDEX IF NOT EXISTS calls_ca_idx ON calls (ca);

-- Phase 4: GMGN Smart-Money Auto-Trade Bot
-- Custodial Solana wallets. Private key encrypted at rest (AES-256-GCM).
-- One wallet per user (UNIQUE on user_id).
CREATE TABLE IF NOT EXISTS user_wallets (
  id                 SERIAL PRIMARY KEY,
  user_id            INT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  encrypted_privkey  TEXT NOT NULL,
  public_key         TEXT NOT NULL,
  sol_balance_cached NUMERIC(20,9) NOT NULL DEFAULT 0,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS user_wallets_pubkey_idx ON user_wallets (public_key);

CREATE TABLE IF NOT EXISTS bot_settings (
  id                 SERIAL PRIMARY KEY,
  user_id            INT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  buy_amount_sol     NUMERIC(20,9) NOT NULL DEFAULT 0.05,
  tp_levels          JSONB NOT NULL DEFAULT '[40, 50, 100]',
  sl_percent         INT NOT NULL DEFAULT 20,
  auto_trade_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  paper_mode         BOOLEAN NOT NULL DEFAULT TRUE,
  min_conviction     INT NOT NULL DEFAULT 65,
  max_rug_risk       INT NOT NULL DEFAULT 35,
  telegram_chat_id   TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- One-time private-key reveal state (idempotent — safe to re-run).
-- key_revealed_at: set atomically the moment the raw bs58 key is DM'd, so it is
--   transmitted at most once, ever (never re-sent, even on later /wallet calls).
-- key_ack_at: set when the user taps "I've saved my private key".
ALTER TABLE bot_settings ADD COLUMN IF NOT EXISTS key_revealed_at TIMESTAMPTZ;
ALTER TABLE bot_settings ADD COLUMN IF NOT EXISTS key_ack_at TIMESTAMPTZ;

-- Simulated bankroll for paper mode. Seeded at 100 SOL; paper buys debit it and
-- paper exits credit proceeds (entry basis + realized PnL) back. /paper reset
-- restores it to the seed. Never touches the real on-chain wallet balance.
ALTER TABLE bot_settings ADD COLUMN IF NOT EXISTS paper_balance_sol NUMERIC(20,9) NOT NULL DEFAULT 100;

-- Per-user real-money authorization, set when an invite code is redeemed
-- (idempotent — safe to re-run). This is what replaced flipping the global
-- AUTO_TRADE_LIVE_ENABLED env var for everyone at once: a redeemed code
-- authorizes real-money buys for THAT user only. Being authorized is NOT the
-- same as being armed — paper_mode stays TRUE until the user runs
-- "/paper off confirm", so a fresh redemption can never spend SOL on its own.
ALTER TABLE bot_settings ADD COLUMN IF NOT EXISTS live_authorized_at TIMESTAMPTZ;

-- One open position per token per user enforced via a partial unique index
-- (below). Closed positions are unconstrained so re-entry history is preserved.
CREATE TABLE IF NOT EXISTS positions (
  id              SERIAL PRIMARY KEY,
  user_id         INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_address   TEXT NOT NULL,
  token_symbol    TEXT,
  entry_price_usd NUMERIC(30,15),
  entry_mc        BIGINT,
  amount_sol      NUMERIC(20,9) NOT NULL,
  amount_tokens   NUMERIC(30,9),
  status          TEXT NOT NULL DEFAULT 'open',
  paper           BOOLEAN NOT NULL DEFAULT TRUE,
  tp_levels_hit   JSONB NOT NULL DEFAULT '[]',
  exit_reason     TEXT,
  exit_price_usd  NUMERIC(30,15),
  pnl_sol         NUMERIC(20,9),
  signal_source   TEXT,
  signal_data     JSONB,
  tx_hash_buy     TEXT,
  tx_hash_sell    TEXT,
  opened_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  closed_at       TIMESTAMPTZ
);
-- The uniqueness guard covers 'pending' as well as 'open': live buys insert a
-- 'pending' reservation row BEFORE signing/sending the swap, so two concurrent
-- signals for the same token can never both send a real transaction (the loser
-- fails the insert, costing nothing). Paper buys still insert straight to 'open'.
-- (Replaces the old positions_one_open_idx, dropped in the migration block below.)
CREATE UNIQUE INDEX IF NOT EXISTS positions_one_active_idx ON positions (user_id, token_address) WHERE status IN ('open', 'pending');
CREATE INDEX IF NOT EXISTS positions_user_status_idx ON positions (user_id, status);
CREATE INDEX IF NOT EXISTS positions_status_idx ON positions (status);

-- Withdrawals — audit trail for every real SOL movement OUT of a custodial
-- wallet (/withdraw command). Non-negotiable companion to deposits: no wallet
-- is funded before funds can come back out, and every attempt leaves a row.
-- status: 'pending' (row created before signing) → 'sent' (tx submitted) →
-- 'confirmed' | 'failed' (fail_reason says why).
CREATE TABLE IF NOT EXISTS withdrawals (
  id          SERIAL PRIMARY KEY,
  user_id     INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  amount_sol  NUMERIC(20,9) NOT NULL,
  to_address  TEXT NOT NULL,
  tx          TEXT,
  status      TEXT NOT NULL DEFAULT 'pending',
  fail_reason TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS withdrawals_user_idx ON withdrawals (user_id);

-- Invite codes — the ONLY self-service way into the auto-trade bot while it is
-- in private beta. The founder mints codes with /gencode in a bot DM and hands
-- them out; a tester redeems one with "/redeem <CODE> <email>", which links
-- their Telegram chat to their existing AlphaDegen account, creates the
-- encrypted custodial wallet, and authorizes real-money mode for them.
--
-- This replaced the old onboarding, where every new tester needed the founder to
-- curl the INTERNAL_INGEST_SECRET-gated /api/debug/link-tg by hand (link-me.sh).
--
-- SINGLE-USE: redeemed_by_user_id IS NOT NULL is the spent marker, so a code
-- that leaks after redemption is inert. revoked_at kills an unredeemed code that
-- was handed to the wrong person. Codes are kept forever (never deleted) so
-- "who let this account in" stays answerable.
CREATE TABLE IF NOT EXISTS access_codes (
  id                  SERIAL PRIMARY KEY,
  code                TEXT NOT NULL UNIQUE,
  created_by_user_id  INT REFERENCES users(id) ON DELETE SET NULL,
  note                TEXT,
  expires_at          TIMESTAMPTZ,
  redeemed_by_user_id INT REFERENCES users(id) ON DELETE SET NULL,
  redeemed_chat_id    TEXT,
  redeemed_at         TIMESTAMPTZ,
  revoked_at          TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS access_codes_redeemed_by_idx ON access_codes (redeemed_by_user_id);

-- ── Phase 4 live-execution migrations (idempotent, safe to re-run) ──────────
-- Jupiter quotes speak RAW integer token amounts (10^decimals scaled), so live
-- positions store the raw amount as the canonical unit for building sell quotes;
-- amount_tokens stays as the human-readable UI amount (and is all paper mode uses).
ALTER TABLE positions ADD COLUMN IF NOT EXISTS token_decimals    INT;
ALTER TABLE positions ADD COLUMN IF NOT EXISTS amount_tokens_raw NUMERIC(30,0);
-- Why a live buy/sell attempt ended up status='failed' (quote error, tx expired…).
ALTER TABLE positions ADD COLUMN IF NOT EXISTS fail_reason       TEXT;
-- Superseded by positions_one_active_idx above (adds 'pending' to the predicate).
DROP INDEX IF EXISTS positions_one_open_idx;

-- ── Pool-pinned pricing (idempotent, safe to re-run) ────────────────────────
-- WHICH POOL the entry price came from. A Solana mint trades in many pools and
-- their prices are genuinely different numbers (measured: 101x apart on one real
-- token, 985x across a shared ticker). Re-resolving "the deepest pool" at exit
-- therefore compares two different markets, and the gap was being booked as
-- profit — a 1 SOL position reported +926 SOL. Storing the pair address makes
-- entry and exit two readings of ONE market. See CLAUDE.md "Pricing".
-- Existing rows stay NULL and fall back to the deepest pool, as before.
ALTER TABLE positions ADD COLUMN IF NOT EXISTS pair_address       TEXT;
-- The SOL-denominated entry, kept SEPARATE from entry_price_usd on purpose:
-- priceNative and priceUsd are different units and conflating them is a ~200x error.
ALTER TABLE positions ADD COLUMN IF NOT EXISTS entry_price_native NUMERIC(30,15);

-- Quarantine marker for rows whose pnl_sol was produced by the pre-fix per-mint
-- pricing above (entry read in one pool, exit in another). Set by repair-pnl.js.
--
-- A marker column, NOT just pnl_sol = NULL: buildTradeReport does
-- `Number(r.pnl_sol) || 0`, so a bare NULL reads as 0.0 and the trade still
-- counts toward trades/volume and lands in the "flat" bucket — quietly dragging
-- ROI down instead of being excluded. Reports skip suspect rows entirely and
-- print the count separately, so a quarantined trade is visible, not erased.
ALTER TABLE positions ADD COLUMN IF NOT EXISTS pnl_suspect BOOLEAN NOT NULL DEFAULT FALSE;
