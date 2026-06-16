-- AlphaDegen PostgreSQL schema
-- Run this once against your Railway database to initialize tables.

CREATE TABLE IF NOT EXISTS users (
  id                    SERIAL PRIMARY KEY,
  email                 TEXT UNIQUE NOT NULL,
  password_hash         TEXT,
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

-- Idempotent migrations for databases initialized before column renames.
-- Safe to re-run.
ALTER TABLE users ADD COLUMN IF NOT EXISTS google_user_id TEXT;
