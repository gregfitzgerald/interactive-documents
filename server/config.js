// Central configuration. Everything is resolved from the project root, never
// from the current working directory, so the server behaves the same no matter
// where it is launched from.

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');

require('dotenv').config({ path: path.join(ROOT, '.env') });

const PLACEHOLDER_SECRET = 'change-me-to-a-long-random-secret';

const dbPath = path.resolve(ROOT, process.env.DB_PATH || './data/interactive-documents.db');
const dataDir = path.dirname(dbPath);
const uploadDir = path.resolve(ROOT, process.env.UPLOAD_DIR || './data/uploads');

fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(uploadDir, { recursive: true });

// A JWT secret from the environment always wins. Without one (or with the
// .env.example placeholder still in place) a random secret is generated once
// and kept next to the database, so `npm install && npm start` works on a
// fresh machine without signing tokens with a publicly known value.
function resolveJwtSecret() {
  const fromEnv = (process.env.JWT_SECRET || '').trim();
  if (fromEnv && fromEnv !== PLACEHOLDER_SECRET) return fromEnv;

  const secretFile = path.join(dataDir, '.jwt-secret');
  try {
    const stored = fs.readFileSync(secretFile, 'utf8').trim();
    if (stored) return stored;
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }

  const generated = crypto.randomBytes(48).toString('hex');
  fs.writeFileSync(secretFile, generated + '\n', { mode: 0o600 });
  console.log(`[config] JWT_SECRET not set -- generated one at ${secretFile}`);
  return generated;
}

function parseTrustProxy(value) {
  if (value === undefined || value === '') return false;
  if (value === 'true') return true;
  if (value === 'false') return false;
  const n = Number(value);
  return Number.isInteger(n) ? n : value;
}

module.exports = {
  root: ROOT,
  port: parseInt(process.env.PORT, 10) || 3000,
  dbPath,
  uploadDir,
  jwtSecret: resolveJwtSecret(),
  trustProxy: parseTrustProxy(process.env.TRUST_PROXY),
  maxUploadBytes: 50 * 1024 * 1024,
  // Sign-in/registration attempts allowed per IP per 15 minutes.
  authRateLimit: parseInt(process.env.AUTH_RATE_LIMIT, 10) || 30,
};
