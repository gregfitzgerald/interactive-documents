// The Express app, without a listener, so tests can mount it on any port.

const express = require('express');
const path = require('path');
const { rateLimit } = require('express-rate-limit');
const config = require('./config');

const clientDir = path.join(config.root, 'client');
const pdfjsDir = path.dirname(require.resolve('pdfjs-dist/package.json'));

const app = express();

app.disable('x-powered-by');
app.set('trust proxy', config.trustProxy);

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // Share links carry the access token in the URL; never leak it to other sites.
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

app.use(express.json({ limit: '100kb' }));

// ─── Static files ─────────────────────────────────────────────────────────────
app.use(express.static(clientDir));
// PDF.js is served from the installed package: no CDN, works offline.
app.use('/vendor/pdfjs', express.static(pdfjsDir, { maxAge: '7d' }));
app.use('/vendor/inter', express.static(
  path.join(path.dirname(require.resolve('@fontsource-variable/inter/package.json')), 'files'),
  { maxAge: '30d' },
));

// ─── API ──────────────────────────────────────────────────────────────────────
const questionsRoutes = require('./routes/questions');
const aiRoutes = require('./routes/ai');

app.use('/api/auth', rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: config.authRateLimit,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many attempts. Please try again in a few minutes.' },
}), require('./routes/auth'));
app.use('/api/documents/:id/questions', questionsRoutes.documentRouter);
app.use('/api/documents/:id/analytics', require('./routes/analytics'));
app.use('/api/documents/:id/ai', aiRoutes.documentRouter);
app.use('/api/ai', aiRoutes.statusRouter);
app.use('/api/tutor', require('./routes/tutor'));
app.use('/api/documents', require('./routes/documents'));
app.use('/api/questions', questionsRoutes.questionRouter);
app.use('/api', require('./routes/responses'));

// ─── Pages ────────────────────────────────────────────────────────────────────
app.get('/view/:shareToken', (req, res) => {
  res.sendFile(path.join(clientDir, 'viewer', 'index.html'));
});

app.get('/', (req, res) => res.redirect('/editor/'));

// ─── 404 and errors ───────────────────────────────────────────────────────────
app.use((req, res) => {
  res.status(404).json({ error: 'Not found' });
});

app.use((err, req, res, _next) => {
  const status = err.status || err.statusCode || 500;
  if (status >= 500) {
    console.error(err);
    return res.status(500).json({ error: 'Internal server error' });
  }
  res.status(status).json({
    error: err.type === 'entity.parse.failed' ? 'Request body is not valid JSON' : err.message,
  });
});

module.exports = app;
