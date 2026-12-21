const express = require('express');
const bcrypt = require('bcrypt');
const { query } = require('../db');
const { signToken, requireAuth } = require('../middleware/auth');
const { createRateLimiter } = require('../services/rateLimit');

const router = express.Router();

const BCRYPT_ROUNDS = 10;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Brute-force / abuse protection for auth endpoints
const signupRateLimiter = createRateLimiter({ maxRequests: 10, windowMs: 60_000 });
const loginRateLimiter = createRateLimiter({ maxRequests: 15, windowMs: 60_000 });

function checkAuthRateLimit(limiter, req, res, label) {
  const key = `ip:${req.ip || req.socket.remoteAddress || 'unknown'}`;
  const status = limiter.check(key);
  if (!status.allowed) {
    res.set('Retry-After', String(Math.ceil(status.retryAfterMs / 1000)));
    res.status(429).json({
      error: `Too many ${label} attempts. Please try again shortly.`,
      retryAfterMs: status.retryAfterMs,
    });
    return false;
  }
  return true;
}

function normalizeEmail(email) {
  return typeof email === 'string' ? email.trim().toLowerCase() : '';
}

function resolveRole(normalizedEmail) {
  const adminEmail = normalizeEmail(process.env.ADMIN_EMAIL);
  return adminEmail && normalizedEmail === adminEmail ? 'admin' : 'fan';
}

// POST /api/auth/signup { email, password, name }
router.post('/signup', async (req, res) => {
  if (!checkAuthRateLimit(signupRateLimiter, req, res, 'signup')) return;
  const email = normalizeEmail(req.body?.email);
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';

  if (!EMAIL_RE.test(email)) {
    return res.status(400).json({ error: 'A valid email is required' });
  }
  if (password.length < 8) {
    return res.status(400).json({ error: 'Password must be at least 8 characters' });
  }
  if (name.length < 1 || name.length > 100) {
    return res.status(400).json({ error: 'Name must be between 1 and 100 characters' });
  }

  const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
  // Role is always assigned on the server; client-supplied role is ignored.
  const role = resolveRole(email);

  try {
    const result = await query(
      `INSERT INTO users (email, password_hash, name, role)
       VALUES ($1, $2, $3, $4)
       RETURNING id, email, name, role, created_at`,
      [email, passwordHash, name, role]
    );
    const user = result.rows[0];
    const token = signToken(user);
    return res.status(201).json({ token, user });
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({ error: 'An account with this email already exists' });
    }
    throw err;
  }
});

// POST /api/auth/login { email, password }
router.post('/login', async (req, res) => {
  if (!checkAuthRateLimit(loginRateLimiter, req, res, 'login')) return;
  const email = normalizeEmail(req.body?.email);
  const password = typeof req.body?.password === 'string' ? req.body.password : '';

  if (!email || !password) {
    return res.status(400).json({ error: 'Email and password are required' });
  }

  const result = await query(
    `SELECT id, email, name, role, password_hash, created_at
     FROM users
     WHERE lower(email) = $1`,
    [email]
  );

  const row = result.rows[0];
  if (!row) {
    return res.status(401).json({ error: 'Invalid email or password' });
  }

  const matches = await bcrypt.compare(password, row.password_hash);
  if (!matches) {
    return res.status(401).json({ error: 'Invalid email or password' });
  }

  const user = {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role,
    created_at: row.created_at,
  };
  const token = signToken(user);
  return res.json({ token, user });
});

// GET /api/auth/me (requires Bearer token)
router.get('/me', requireAuth, async (req, res) => {
  const result = await query(
    `SELECT id, email, name, role, created_at
     FROM users
     WHERE id = $1`,
    [req.user.id]
  );

  const user = result.rows[0];
  if (!user) {
    return res.status(401).json({ error: 'User no longer exists' });
  }

  return res.json({ user });
});

module.exports = router;
module.exports.signupRateLimiter = signupRateLimiter;
module.exports.loginRateLimiter = loginRateLimiter;
