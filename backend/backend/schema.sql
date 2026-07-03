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
CREATE UNIQUE INDEX IF NOT EXISTS positions_one_open_idx ON positions (user_id, token_address) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS positions_user_status_idx ON positions (user_id, status);
CREATE INDEX IF NOT EXISTS positions_status_idx ON positions (status);
