// One-shot migration: copy every row from one Postgres to another.
// Run from project root:   node migrate-db.js
// Prompts for both connection URLs interactively so nothing is committed and
// nothing lands in shell history.
//
// ⚠️ HISTORY / WHY THE TABLE LIST IS EXPLICIT AND ORDERED
// This script used to copy FOUR tables — users, subscriptions, credits,
// credit_txns — from a time when those were the only ones that existed. Twelve
// more have shipped since, and running the old version would have silently left
// behind:
//   • user_wallets  — the AES-encrypted CUSTODIAL PRIVATE KEYS. Losing these
//     makes any SOL in those wallets permanently unrecoverable. There is no
//     recovery path: the plaintext key was shown once and never stored.
//   • calls         — the entire graded track record the public leaderboard is
//     built from (storage/ is wiped on every redeploy, so Postgres IS the copy).
//   • positions     — open trades. Orphaning these strands money mid-trade with
//     no TP/SL management.
//   • withdrawals   — the audit trail for every real SOL movement out.
//   • access_codes  — who was invited and who redeemed.
// Keep TABLES in sync with schema.sql. If you add a table there, add it here.

const { Client } = require('pg');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const SCHEMA_FILE = path.join(__dirname, 'backend', 'backend', 'schema.sql');

// FOREIGN-KEY SAFE ORDER — parents before children. Every table below except
// users, jobs and calls references users(id); saved_jobs also needs jobs, and
// notified_jobs needs jobs AND saved_searches. Copying out of order fails on a
// FK violation, so this order is load-bearing, not cosmetic.
const TABLES = [
  // no dependencies
  'users',
  'jobs',
  'calls',
  // → users
  'subscriptions',
  'credits',
  'credit_txns',
  'saved_searches',
  'push_subscriptions',
  'ingest_counts',
  'user_wallets',
  'bot_settings',
  'positions',
  'withdrawals',
  'access_codes',
  // → users + jobs (+ saved_searches)
  'saved_jobs',
  'notified_jobs',
];

// Columns to drop on the way over (legacy / unused).
// Privy is gone — Google Auth handles login now, so we don't migrate those.
const SKIP_COLUMNS = new Set(['privy_user_id']);

function ask(question) {
  return new Promise(resolve => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, ans => { rl.close(); resolve(ans.trim()); });
  });
}

// Map information_schema's udt_name → SQL we can pass to ALTER TABLE.
// We use udt_name (the canonical Postgres type) rather than data_type because
// data_type returns "ARRAY" / "USER-DEFINED" for things we can't reconstruct.
function buildColType(col) {
  const u = col.udt_name;
  if (u === '_text') return 'text[]';
  if (u === '_int4') return 'integer[]';
  if (u === 'int2') return 'smallint';
  if (u === 'int4') return 'integer';
  if (u === 'int8') return 'bigint';
  if (u === 'bool') return 'boolean';
  if (u === 'timestamptz') return 'timestamptz';
  if (u === 'timestamp') return 'timestamp';
  // NUMERIC(20,9) etc. — precision matters for money columns (amount_sol,
  // pnl_sol, paper_balance_sol). Dropping it silently rounds balances.
  if (u === 'numeric' && col.numeric_precision != null) {
    return `numeric(${col.numeric_precision},${col.numeric_scale || 0})`;
  }
  if (col.character_maximum_length) return `${u}(${col.character_maximum_length})`;
  return u;
}

// Does this table exist at the destination at all?
async function tableExists(client, table) {
  const { rows } = await client.query(
    `SELECT 1 FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = $1 LIMIT 1`, [table]);
  return rows.length > 0;
}

// Sync drifted columns from source → destination. We add any missing column
// as nullable with no default; row data carries the actual values.
async function ensureColumns(src, dst, table) {
  const { rows: srcCols } = await src.query(`
    SELECT column_name, udt_name, character_maximum_length,
           numeric_precision, numeric_scale
    FROM information_schema.columns
    WHERE table_name = $1 AND table_schema = 'public'
    ORDER BY ordinal_position
  `, [table]);
  const { rows: dstCols } = await dst.query(`
    SELECT column_name FROM information_schema.columns
    WHERE table_name = $1 AND table_schema = 'public'
  `, [table]);
  const dstSet = new Set(dstCols.map(c => c.column_name));
  const added = [];
  for (const col of srcCols) {
    if (SKIP_COLUMNS.has(col.column_name)) continue;
    if (dstSet.has(col.column_name)) continue;
    const typeSql = buildColType(col);
    await dst.query(`ALTER TABLE ${table} ADD COLUMN "${col.column_name}" ${typeSql}`);
    added.push(`${col.column_name} ${typeSql}`);
  }
  if (added.length) console.log(`    [${table}] +columns: ${added.join(', ')}`);
}

// Copy one table. Returns { copied, skipped } so the caller can report honestly.
//
// Two things worth not "simplifying":
//   • ORDER BY is by primary key, and `calls.id` is TEXT while every other
//     table uses SERIAL — the old `ORDER BY id` happened to work but the
//     sequence reset below did not, so the PK type is looked up rather than
//     assumed.
//   • Rows are inserted inside ONE transaction per table. A mid-table failure
//     used to leave a half-copied table behind after the TRUNCATE, which for
//     user_wallets means keys deleted at the destination and no replacement.
async function copyTable(src, dst, table) {
  if (!(await tableExists(src, table))) {
    console.log(`  [${table}] not present at source — skipping`);
    return { copied: 0, skipped: true };
  }
  if (!(await tableExists(dst, table))) {
    // schema.sql should have created it; if not, that's a real problem worth
    // stopping for rather than papering over.
    throw new Error(`table "${table}" missing at destination — did schema.sql apply?`);
  }

  // Order by the actual primary key so the copy is deterministic.
  const { rows: pkRows } = await src.query(`
    SELECT a.attname AS col
      FROM pg_index i
      JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
     WHERE i.indrelid = $1::regclass AND i.indisprimary
     ORDER BY a.attnum LIMIT 1`, [table]);
  const orderCol = pkRows.length ? `"${pkRows[0].col}"` : null;

  const { rows } = await src.query(
    `SELECT * FROM ${table}${orderCol ? ` ORDER BY ${orderCol}` : ''}`);
  if (rows.length === 0) {
    console.log(`  [${table}] 0 rows`);
    return { copied: 0, skipped: false };
  }

  const cols = Object.keys(rows[0]).filter(c => !SKIP_COLUMNS.has(c));
  const colList = cols.map(c => `"${c}"`).join(', ');
  const placeholders = cols.map((_, i) => `$${i + 1}`).join(', ');

  await dst.query('BEGIN');
  try {
    // TRUNCATE for idempotency (re-runnable). CASCADE because of the FK web;
    // the ordered TABLES list means a cascaded child is refilled right after.
    await dst.query(`TRUNCATE TABLE ${table} RESTART IDENTITY CASCADE`);
    for (const row of rows) {
      await dst.query(
        `INSERT INTO ${table} (${colList}) VALUES (${placeholders})`,
        cols.map(c => row[c])
      );
    }
    // Reset the SERIAL sequence so new inserts don't collide with copied ids.
    // pg_get_serial_sequence returns NULL for a TEXT primary key (calls), and
    // setval(NULL, …) throws — so only do this when a sequence actually exists.
    const { rows: seqRows } = await dst.query(
      `SELECT pg_get_serial_sequence($1, 'id') AS seq`, [table]);
    if (seqRows.length && seqRows[0].seq) {
      await dst.query(
        `SELECT setval($1, COALESCE((SELECT MAX(id) FROM ${table}), 1), true)`,
        [seqRows[0].seq]);
    }
    await dst.query('COMMIT');
  } catch (err) {
    await dst.query('ROLLBACK').catch(() => {});
    throw new Error(`[${table}] copy failed and was rolled back: ${err.message}`);
  }
  console.log(`  [${table}] copied ${rows.length} rows`);
  return { copied: rows.length, skipped: false };
}

(async () => {
  console.log('\n=== AlphaDegen DB migration ===\n');
  console.log('Copies EVERY table in schema.sql, including user_wallets');
  console.log('(encrypted custodial keys), calls, positions and access_codes.\n');
  console.log('You will paste two connection URLs.');
  console.log('They look like: postgresql://user:pass@host:port/dbname\n');
  console.log('For Supabase, use the SESSION POOLER string:');
  console.log('  postgresql://postgres.<ref>:<pw>@aws-N-<region>.pooler.supabase.com:5432/postgres');
  console.log('The direct db.<ref>.supabase.co host is IPv6-only on the free tier.\n');

  const srcUrl = await ask('Paste SOURCE (current / pxxl) connection URL:\n> ');
  const dstUrl = await ask('\nPaste DESTINATION (new / Supabase) connection URL:\n> ');

  if (!srcUrl.startsWith('postgres') || !dstUrl.startsWith('postgres')) {
    console.error('\nERROR: both URLs must start with postgres:// or postgresql://');
    process.exit(1);
  }
  if (srcUrl === dstUrl) {
    console.error('\nERROR: source and destination are the same URL. Aborting.');
    process.exit(1);
  }

  // Try with SSL first, fall back to no-SSL when the server rejects it.
  // Managed hosts (Supabase/Neon/Railway) require SSL; pxxl's internal
  // Postgres refuses it.
  //
  // The fallback triggers on ECONNRESET as well as the polite "does not support
  // SSL" message, because a server that refuses TLS often just kills the socket
  // during negotiation instead of answering. Matching only the message meant a
  // reset was reported as a hard failure with no second attempt.
  async function connectFlexible(label, url) {
    const attempt = async (ssl) => {
      const c = new Client({
        connectionString: url,
        ssl,
        connectionTimeoutMillis: 15000,
        // Fail loudly rather than hanging if the host accepts the TCP
        // connection but never completes the Postgres handshake.
        query_timeout: 60000,
      });
      await c.connect();
      return c;
    };
    try {
      const c = await attempt({ rejectUnauthorized: false });
      console.log(`  ${label} connected (SSL).`);
      return c;
    } catch (err) {
      const m = String(err && err.message || '');
      const retryable = /does not support SSL|ECONNRESET|socket hang up|Connection terminated/i.test(m);
      if (!retryable) {
        throw new Error(`${label} connection failed: ${m}`);
      }
      console.log(`  ${label}: SSL attempt failed (${m}) — retrying without SSL...`);
      try {
        const c2 = await attempt(false);
        console.log(`  ${label} connected (plain).`);
        return c2;
      } catch (err2) {
        throw new Error(
          `${label} connection failed on BOTH SSL and plain.\n` +
          `  SSL   : ${m}\n` +
          `  plain : ${err2 && err2.message}\n` +
          (label === 'source'
            ? `  → If this is pxxl's internal Postgres, it may only be reachable from\n` +
              `    inside pxxl's network, not from your laptop. See the fallback in CLAUDE.md.`
            : `  → For Supabase, check you used the SESSION POOLER host\n` +
              `    (…pooler.supabase.com:5432), not db.<ref>.supabase.co (IPv6-only on free).`)
        );
      }
    }
  }

  console.log('\n→ connecting to source...');
  const src = await connectFlexible('source', srcUrl);

  console.log('→ connecting to destination...');
  const dst = await connectFlexible('destination', dstUrl);

  // Show what's about to move, and require an explicit yes. The TRUNCATE in
  // copyTable is destructive at the destination, so a mistyped URL must not be
  // able to wipe a live database on a keystroke.
  console.log('\n→ source row counts:');
  let srcTotal = 0;
  for (const table of TABLES) {
    if (!(await tableExists(src, table))) { console.log(`  ${table.padEnd(20)} (absent)`); continue; }
    const { rows: [{ n }] } = await src.query(`SELECT COUNT(*)::int n FROM ${table}`);
    srcTotal += n;
    const warn = (table === 'user_wallets' && n > 0) ? '  ← ENCRYPTED CUSTODIAL KEYS' : '';
    console.log(`  ${table.padEnd(20)} ${String(n).padStart(6)}${warn}`);
  }
  console.log(`  ${'TOTAL'.padEnd(20)} ${String(srcTotal).padStart(6)} rows`);

  const dstHost = (() => { try { return new URL(dstUrl).host; } catch { return dstUrl.slice(0, 40); } })();
  console.log(`\n⚠️  Every table listed above will be TRUNCATED at ${dstHost} and refilled.`);
  const go = await ask('Type "migrate" to proceed: ');
  if (go !== 'migrate') {
    console.log('Aborted — nothing was written.');
    await src.end(); await dst.end();
    process.exit(0);
  }

  const schemaSql = fs.readFileSync(SCHEMA_FILE, 'utf8');
  console.log('\n→ applying schema to destination...');
  await dst.query(schemaSql);
  console.log('  schema applied.');

  console.log('\n→ syncing drifted columns...');
  for (const table of TABLES) {
    if (!(await tableExists(src, table))) continue;
    if (!(await tableExists(dst, table))) continue;
    await ensureColumns(src, dst, table);
  }

  console.log('\n→ copying tables (FK-safe order)...');
  for (const table of TABLES) {
    await copyTable(src, dst, table);
  }

  console.log('\n→ verifying row counts match...');
  let bad = 0;
  for (const table of TABLES) {
    if (!(await tableExists(src, table))) continue;
    const { rows: [{ n: a }] } = await src.query(`SELECT COUNT(*)::int n FROM ${table}`);
    const { rows: [{ n: b }] } = await dst.query(`SELECT COUNT(*)::int n FROM ${table}`);
    if (a !== b) bad++;
    console.log(`  ${table.padEnd(20)} src=${String(a).padStart(5)}  dst=${String(b).padStart(5)}  [${a === b ? 'OK' : 'MISMATCH'}]`);
  }

  // Spot-check the one table whose loss is unrecoverable: confirm the
  // ciphertext survived byte-for-byte, not just that the row count matches.
  if (await tableExists(src, 'user_wallets')) {
    const { rows: sw } = await src.query(
      `SELECT user_id, public_key, encrypted_privkey FROM user_wallets ORDER BY user_id`);
    if (sw.length) {
      const { rows: dw } = await dst.query(
        `SELECT user_id, public_key, encrypted_privkey FROM user_wallets ORDER BY user_id`);
      const same = sw.length === dw.length && sw.every((r, i) =>
        r.user_id === dw[i].user_id &&
        r.public_key === dw[i].public_key &&
        r.encrypted_privkey === dw[i].encrypted_privkey);
      console.log(`\n→ custodial key integrity: ${same ? 'OK — ciphertext identical' : 'MISMATCH — DO NOT SWITCH OVER'}`);
      if (!same) bad++;
    }
  }

  await src.end();
  await dst.end();

  if (bad) {
    console.error(`\n✗ ${bad} problem(s) found. Do NOT change DATABASE_URL yet.\n`);
    process.exit(1);
  }
  console.log('\n✔ All counts match.');
  console.log('Next: set DATABASE_URL to the destination URL in your host env, redeploy,');
  console.log('then check /api/debug/db (needs x-internal-secret) to confirm the live app');
  console.log('sees the same counts. Keep the OLD database until you have.\n');
})().catch(err => {
  console.error('\nMIGRATION FAILED:', err.message);
  console.error('Nothing was left half-copied — each table copies in a transaction.');
  process.exit(1);
});


