const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const db = require('../db');
const config = require('../config');
const { requireAuth } = require('../auth');
const { serializeDocument, serializeQuestion, serializeStudentQuestion } = require('../serialize');
const { getPages } = require('../pdftext');
const { layoutsFor, inReadingOrder } = require('../layout');
const ai = require('../ai');

const router = express.Router();

const MAX_TITLE_LENGTH = 200;

// ─── Upload handling ───────────────────────────────────────────────────────────

const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, config.uploadDir),
    // Stored names are random and never derived from the client's filename.
    filename: (req, file, cb) => cb(null, `${crypto.randomBytes(16).toString('hex')}.pdf`),
  }),
  limits: { fileSize: config.maxUploadBytes, files: 1 },
});

/** A PDF starts with "%PDF-" within its first kilobyte. */
function looksLikePdf(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(1024);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, bytesRead).includes('%PDF-');
  } finally {
    fs.closeSync(fd);
  }
}

function removeFile(filename) {
  fs.rmSync(path.join(config.uploadDir, filename), { force: true });
}

// ─── Helpers ───────────────────────────────────────────────────────────────────

function generateShareToken() {
  return crypto.randomBytes(16).toString('hex');
}

function validateTitle(title) {
  if (typeof title !== 'string' || !title.trim()) return { error: 'Document title is required' };
  const trimmed = title.trim();
  if (trimmed.length > MAX_TITLE_LENGTH) {
    return { error: `Document title must be at most ${MAX_TITLE_LENGTH} characters` };
  }
  return { title: trimmed };
}

/** Loads the document named by :id if the signed-in educator owns it. */
/** Express 4 does not catch rejections from async handlers. */
const wrap = handler => (req, res, next) => handler(req, res).catch(next);

function loadOwnedDocument(req, res, next) {
  const docId = Number(req.params.id);
  if (!Number.isInteger(docId)) return res.status(400).json({ error: 'Invalid document id' });

  const doc = db.prepare('SELECT * FROM documents WHERE id = ? AND educator_id = ?')
    .get(docId, req.educator.id);
  if (!doc) return res.status(404).json({ error: 'Document not found' });

  req.doc = doc;
  next();
}

function sendPdf(res, doc) {
  res.sendFile(doc.filename, {
    root: config.uploadDir,
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': 'inline',
      'Cache-Control': 'private, max-age=3600',
    },
  }, (err) => {
    if (err && !res.headersSent) res.status(404).json({ error: 'PDF file is missing' });
  });
}

// ─── POST /api/documents -- upload a new document ─────────────────────────────

router.post('/', requireAuth, upload.single('pdf'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'A PDF file is required' });
  }

  const { title, error } = validateTitle(req.body.title);
  if (error) {
    removeFile(req.file.filename);
    return res.status(400).json({ error });
  }
  if (!looksLikePdf(req.file.path)) {
    removeFile(req.file.filename);
    return res.status(400).json({ error: 'That file is not a PDF' });
  }

  const result = db.prepare(
    'INSERT INTO documents (educator_id, title, filename, share_token) VALUES (?, ?, ?, ?)'
  ).run(req.educator.id, title, req.file.filename, generateShareToken());

  const doc = db.prepare('SELECT * FROM documents WHERE id = ?').get(result.lastInsertRowid);
  res.status(201).json(serializeDocument({ ...doc, question_count: 0, session_count: 0 }));
});

// ─── GET /api/documents -- list the educator's documents ──────────────────────

router.get('/', requireAuth, (req, res) => {
  const docs = db.prepare(
    `SELECT d.*,
            (SELECT COUNT(*) FROM questions q WHERE q.document_id = d.id)        AS question_count,
            (SELECT COUNT(*) FROM student_sessions s WHERE s.document_id = d.id) AS session_count
     FROM documents d
     WHERE d.educator_id = ?
     ORDER BY d.created_at DESC, d.id DESC`
  ).all(req.educator.id);

  res.json(docs.map(serializeDocument));
});

// ─── Public routes, addressed by share token (student viewer) ─────────────────
// Defined before /:id so "share" is never read as a document id.

function loadSharedDocument(req, res, next) {
  const doc = db.prepare('SELECT * FROM documents WHERE share_token = ?').get(req.params.token);
  if (!doc) return res.status(404).json({ error: 'Document not found' });
  req.doc = doc;
  next();
}

router.get('/share/:token', loadSharedDocument, wrap(async (req, res) => {
  const questions = db.prepare(
    'SELECT * FROM questions WHERE document_id = ? ORDER BY page_number, position, id'
  ).all(req.doc.id);
  const layouts = await layoutsFor(req.doc);

  res.json({
    document: {
      title: req.doc.title,
      share_token: req.doc.share_token,
      tutor: Boolean(req.doc.tutor) && ai.enabled(),
      leaderboard: Boolean(req.doc.leaderboard),
    },
    questions: inReadingOrder(questions, layouts).map(serializeStudentQuestion),
    layouts: Object.fromEntries(layouts),
  });
}));

router.get('/share/:token/pdf', loadSharedDocument, (req, res) => sendPdf(res, req.doc));

// ─── Educator routes, addressed by document id ────────────────────────────────

router.get('/:id', requireAuth, loadOwnedDocument, wrap(async (req, res) => {
  const questions = db.prepare(
    `SELECT q.*, (SELECT COUNT(*) FROM responses r WHERE r.question_id = q.id) AS response_count
     FROM questions q
     WHERE q.document_id = ?
     ORDER BY q.page_number, q.position, q.id`
  ).all(req.doc.id);
  const layouts = await layoutsFor(req.doc);

  res.json({
    document: serializeDocument(req.doc),
    questions: inReadingOrder(questions, layouts).map(serializeQuestion),
    layouts: Object.fromEntries(layouts), // two-column pages, by page number
  });
}));

router.get('/:id/pdf', requireAuth, loadOwnedDocument, (req, res) => sendPdf(res, req.doc));

// The text of each page, for scripts and AI agents writing questions. ?page=N for one page.
router.get('/:id/text', requireAuth, loadOwnedDocument, async (req, res, next) => {
  try {
    let pages;
    try {
      pages = await getPages(path.join(config.uploadDir, req.doc.filename));
    } catch {
      return res.status(422).json({ error: 'The text of this PDF could not be read' });
    }

    let selected = pages;
    if (req.query.page !== undefined) {
      const page = pages[Number(req.query.page) - 1];
      if (!page) return res.status(400).json({ error: `page must be between 1 and ${pages.length}` });
      selected = [page];
    }
    res.json({
      document_id: req.doc.id,
      page_count: pages.length,
      pages: selected.map(p => ({ page_number: p.page_number, text: p.text })),
    });
  } catch (err) {
    next(err);
  }
});

// Body: any of title, columns ('auto', 'one', 'two'), tutor, leaderboard.
router.put('/:id', requireAuth, loadOwnedDocument, (req, res) => {
  let { title, columns, tutor, leaderboard } = req.doc;
  const settings = ['columns', 'tutor', 'leaderboard'].some(key => req.body[key] !== undefined);

  for (const key of ['tutor', 'leaderboard']) {
    if (req.body[key] !== undefined && typeof req.body[key] !== 'boolean') {
      return res.status(400).json({ error: `${key} must be true or false` });
    }
  }
  if (req.body.tutor !== undefined) tutor = req.body.tutor ? 1 : 0;
  if (req.body.leaderboard !== undefined) leaderboard = req.body.leaderboard ? 1 : 0;

  if (req.body.title !== undefined || !settings) {
    const checked = validateTitle(req.body.title);
    if (checked.error) return res.status(400).json({ error: checked.error });
    title = checked.title;
  }
  if (req.body.columns !== undefined) {
    if (!['auto', 'one', 'two'].includes(req.body.columns)) {
      return res.status(400).json({ error: 'columns must be "auto", "one", or "two"' });
    }
    columns = req.body.columns;
  }

  db.prepare('UPDATE documents SET title = ?, columns = ?, tutor = ?, leaderboard = ? WHERE id = ?')
    .run(title, columns, tutor, leaderboard, req.doc.id);
  res.json(serializeDocument({ ...req.doc, title, columns, tutor, leaderboard }));
});

router.delete('/:id', requireAuth, loadOwnedDocument, (req, res) => {
  // Questions, sessions, and responses go with it (ON DELETE CASCADE).
  db.prepare('DELETE FROM documents WHERE id = ?').run(req.doc.id);
  removeFile(req.doc.filename);
  res.json({ deleted: true, id: req.doc.id });
});

// ─── Share link ───────────────────────────────────────────────────────────────

router.get('/:id/share', requireAuth, loadOwnedDocument, (req, res) => {
  res.json({ share_token: req.doc.share_token, path: `/view/${req.doc.share_token}` });
});

// Issues a new token. The old link stops working; recorded responses are kept.
router.post('/:id/share', requireAuth, loadOwnedDocument, (req, res) => {
  const share_token = generateShareToken();
  db.prepare('UPDATE documents SET share_token = ? WHERE id = ?').run(share_token, req.doc.id);
  res.json({ share_token, path: `/view/${share_token}` });
});

// ─── Upload errors ────────────────────────────────────────────────────────────

router.use((err, req, res, next) => {
  if (!(err instanceof multer.MulterError)) return next(err);
  if (err.code === 'LIMIT_FILE_SIZE') {
    const mb = Math.round(config.maxUploadBytes / (1024 * 1024));
    return res.status(413).json({ error: `PDF is too large (max ${mb} MB)` });
  }
  res.status(400).json({ error: 'Upload one PDF in the "pdf" field' });
});

module.exports = router;
