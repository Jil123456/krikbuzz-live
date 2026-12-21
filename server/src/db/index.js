const path = require('path');
const { Pool } = require('pg');

require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });

const connectionString = process.env.DATABASE_URL;

function shouldUseSsl(url) {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return !['localhost', '127.0.0.1'].includes(parsed.hostname);
  } catch {
    return false;
  }
}

const pool = new Pool({
  connectionString: connectionString || undefined,
  ssl: shouldUseSsl(connectionString) ? { rejectUnauthorized: false } : false,
  max: Number(process.env.PG_POOL_MAX) || 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
});

function query(text, params) {
  if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL is not set in server/.env');
  }
  return pool.query(text, params);
}

module.exports = {
  pool,
  query,
};
