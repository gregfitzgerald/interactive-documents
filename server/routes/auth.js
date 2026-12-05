const express = require('express');
const bcrypt = require('bcryptjs');
const db = require('../db');
const { issueToken } = require('../auth');

const router = express.Router();

// ─── Helpers ───────────────────────────────────────────────────────────────────

// Compared against when the email is unknown, so a failed sign-in costs the
// same bcrypt work whether or not the account exists.
const DUMMY_HASH = bcrypt.hashSync('no-such-account', 12);

function validateCredentials(email, password) {
  if (!email || typeof email !== 'string') return 'Email is required';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return 'Invalid email format';
  if (!password || typeof password !== 'string') return 'Password is required';
  if (password.length < 8) return 'Password must be at least 8 characters';
  if (password.length > 200) return 'Password must be at most 200 characters';
  if (email.length > 254) return 'Email is too long';
  return null;
}

// ─── POST /api/auth/register ───────────────────────────────────────────────────

router.post('/register', async (req, res) => {
  try {
    const { email, password } = req.body;

    const validationError = validateCredentials(email, password);
    if (validationError) {
      return res.status(400).json({ error: validationError });
    }

    const normalizedEmail = email.trim().toLowerCase();

    // Check for duplicate email
    const existing = db.prepare('SELECT id FROM educators WHERE email = ?').get(normalizedEmail);
    if (existing) {
      return res.status(409).json({ error: 'An account with that email already exists' });
    }

    // Hash password (cost factor 12)
    const password_hash = await bcrypt.hash(password, 12);

    // Insert educator
    const result = db.prepare(
      'INSERT INTO educators (email, password_hash) VALUES (?, ?)'
    ).run(normalizedEmail, password_hash);

    const educator = { id: Number(result.lastInsertRowid), email: normalizedEmail };
    const token = issueToken(educator);

    res.status(201).json({
      token,
      educator: { id: educator.id, email: educator.email }
    });
  } catch (err) {
    console.error('[auth/register]', err);
    res.status(500).json({ error: 'Registration failed' });
  }
});

// ─── POST /api/auth/login ──────────────────────────────────────────────────────

router.post('/login', async (req, res) => {
  try {
    const { email, password } = req.body;

    if (typeof email !== 'string' || typeof password !== 'string' || !email || !password) {
      return res.status(400).json({ error: 'Email and password are required' });
    }

    const normalizedEmail = email.trim().toLowerCase();

    const educator = db.prepare(
      'SELECT id, email, password_hash FROM educators WHERE email = ?'
    ).get(normalizedEmail);

    const hashToCheck = educator ? educator.password_hash : DUMMY_HASH;
    const valid = await bcrypt.compare(password, hashToCheck);

    if (!educator || !valid) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    const token = issueToken(educator);

    res.json({
      token,
      educator: { id: educator.id, email: educator.email }
    });
  } catch (err) {
    console.error('[auth/login]', err);
    res.status(500).json({ error: 'Login failed' });
  }
});

module.exports = router;
