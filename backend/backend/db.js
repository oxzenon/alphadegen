const { Pool } = require('pg');
// SSL is needed by external managed Postgres (Railway/Neon/Supabase/etc.) but
// rejected by pxxl's internal db.pxxl.pro. Auto-detect from the URL so the
// same code works for both. Override with DATABASE_SSL=true|false if needed.
const url = process.env.DATABASE_URL || '';
const forceSsl = process.env.DATABASE_SSL === 'true';
const forceNoSsl = process.env.DATABASE_SSL === 'false';
const autoSsl = /sslmode=require|rlwy\.net|supabase|neon\.tech|render\.com|herokuapp/.test(url);
const useSsl = forceSsl || (autoSsl && !forceNoSsl);
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: useSsl ? { rejectUnauthorized: false } : false,
});
module.exports = pool;
