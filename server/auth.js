const jwt = require('jsonwebtoken');
const { jwtSecret } = require('./config');

function issueToken(educator) {
  return jwt.sign({ id: educator.id, email: educator.email }, jwtSecret, { expiresIn: '7d' });
}

/**
 * JWT middleware -- attaches the educator payload to req.educator.
 */
function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;

  if (!token) {
    return res.status(401).json({ error: 'Authentication required' });
  }

  try {
    req.educator = jwt.verify(token, jwtSecret);
    next();
  } catch {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

module.exports = { requireAuth, issueToken };
