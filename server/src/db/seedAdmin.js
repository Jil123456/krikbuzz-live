const bcrypt = require('bcrypt');
const { pool } = require('./index');

/**
 * Protected admin seed script.
 * Reads ADMIN_EMAIL and ADMIN_PASSWORD from server/.env (never hardcoded).
 */
async function seedAdmin() {
  const email = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD || '';
  const name = (process.env.ADMIN_NAME || 'Match Admin').trim();

  if (!email || !password) {
    throw new Error('Set ADMIN_EMAIL and ADMIN_PASSWORD in server/.env before running seed:admin.');
  }
  if (password.length < 8) {
    throw new Error('ADMIN_PASSWORD must be at least 8 characters.');
  }

  const hash = await bcrypt.hash(password, 10);
  await pool.query(
    `INSERT INTO users (email, password_hash, name, role)
     VALUES ($1, $2, $3, 'admin')
     ON CONFLICT ((lower(email))) DO UPDATE
     SET password_hash = EXCLUDED.password_hash, role = 'admin', name = EXCLUDED.name`,
    [email, hash, name]
  );
  console.log(`Admin user seeded for ${email}`);
}

seedAdmin()
  .catch((err) => {
    console.error('Admin seed failed:', err.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
