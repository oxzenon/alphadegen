// One-shot migration: copy all rows from Railway Postgres → pxxl Postgres.
// Run from project root:   node migrate-db.js
// It will prompt for both connection URLs interactively so nothing gets
// committed and nothing ends up in shell history.
//
// Tables migrated (matches backend/backend/schema.sql):
//   users, subscriptions, credits, credit_txns
// IDs are preserved, then sequences are reset to MAX(id)+1.

const { Client } = require('pg');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const SCHEMA_FILE = path.join(__dirname, 'backend', 'backend', 'schema.sql');
const TABLES = ['users', 'subscriptions', 'credits', 'credit_txns'];
// Columns to drop on the way over (legacy / unused).
// Privy is gone — Google Auth handles login now, so we don't migrate those.
const SKIP_COLUMNS = new Set(['privy_user_id']);

function ask(question, { mask = false } = {}) {
  return new Promise(resolve => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    if (mask) {
      const stdin = process.openStdin();
      process.stdin.on('data', () => {}); // keep node alive
      rl.question(question, ans => { rl.close(); resolve(ans.trim()); });
    } else {
      rl.question(question, ans => { rl.close(); resolve(ans.trim()); });
    }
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
  if (col.character_maximum_length) return `${u}(${col.character_maximum_length})`;
  return u;
}

// Sync drifted columns from source → destination. We add any missing column
// as nullable with no default; row data carries the actual values.
async function ensureColumns(src, dst, table) {
  const { rows: srcCols } = await src.query(`
    SELECT column_name, udt_name, character_maximum_length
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

async function copyTable(src, dst, table) {
  const { rows } = await src.query(`SELECT * FROM ${table} ORDER BY id`);
  if (rows.length === 0) {
    console.log(`  [${table}] 0 rows — skipping`);
    return;
  }
  // Wipe destination table for idempotency (so you can re-run safely).
  await dst.query(`TRUNCATE TABLE ${table} RESTART IDENTITY CASCADE`);
  const cols = Object.keys(rows[0]).filter(c => !SKIP_COLUMNS.has(c));
  const colList = cols.map(c => `"${c}"`).join(', ');
  for (const row of rows) {
    const placeholders = cols.map((_, i) => `$${i + 1}`).join(', ');
    const values = cols.map(c => row[c]);
    await dst.query(
      `INSERT INTO ${table} (${colList}) VALUES (${placeholders})`,
      values
    );
  }
  // Reset SERIAL sequence so new inserts don't collide with copied IDs.
  await dst.query(
    `SELECT setval(pg_get_serial_sequence('${table}', 'id'),
                   COALESCE((SELECT MAX(id) FROM ${table}), 1), true)`
  );
  console.log(`  [${table}] copied ${rows.length} rows`);
}

(async () => {
  console.log('\n=== AlphaDegen DB migration ===\n');
  console.log('You will paste two connection URLs.');
  console.log('They look like: postgresql://user:pass@host:port/dbname\n');

  const srcUrl = await ask('Paste RAILWAY (source) connection URL:\n> ');
  const dstUrl = await ask('\nPaste PXXL (destination) connection URL:\n> ');

  if (!srcUrl.startsWith('postgres') || !dstUrl.startsWith('postgres')) {
    console.error('\nERROR: both URLs must start with postgres:// or postgresql://');
    process.exit(1);
  }

  // Try with SSL first, fall back to no-SSL when the server rejects it.
  // Railway requires SSL; pxxl internal Postgres typically doesn't.
  async function connectFlexible(label, url) {
    try {
      const c = new Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
      await c.connect();
      console.log(`  ${label} connected (SSL).`);
      return c;
    } catch (err) {
      if (!/does not support SSL/i.test(err.message)) throw err;
      const c2 = new Client({ connectionString: url, ssl: false });
      await c2.connect();
      console.log(`  ${label} connected (plain).`);
      return c2;
    }
  }

  console.log('\n→ connecting to Railway...');
  const src = await connectFlexible('railway', srcUrl);

  console.log('→ connecting to pxxl...');
  const dst = await connectFlexible('pxxl', dstUrl);

  const schemaSql = fs.readFileSync(SCHEMA_FILE, 'utf8');
  console.log('\n→ applying schema to pxxl...');
  await dst.query(schemaSql);
  console.log('  schema applied.');

  console.log('\n→ syncing drifted columns...');
  for (const table of TABLES) {
    await ensureColumns(src, dst, table);
  }

  console.log('\n→ copying tables...');
  for (const table of TABLES) {
    await copyTable(src, dst, table);
  }

  console.log('\n→ verifying row counts match...');
  for (const table of TABLES) {
    const { rows: [{ n: a }] } = await src.query(`SELECT COUNT(*)::int n FROM ${table}`);
    const { rows: [{ n: b }] } = await dst.query(`SELECT COUNT(*)::int n FROM ${table}`);
    const flag = a === b ? 'OK' : 'MISMATCH';
    console.log(`  [${table}] railway=${a}  pxxl=${b}  [${flag}]`);
  }

  await src.end();
  await dst.end();
  console.log('\nDone. If all counts show OK, swap DATABASE_URL in pxxl env vars to the pxxl URL.\n');
})().catch(err => {
  console.error('\nMIGRATION FAILED:', err.message);
  process.exit(1);
});
