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
