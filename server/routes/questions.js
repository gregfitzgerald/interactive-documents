/**
 * Questions API (educator only)
 *
 * POST   /api/documents/:id/questions          create a question on a document
 * POST   /api/documents/:id/questions/import   create many at once, all or nothing
 * PUT    /api/questions/:id                    update a question (any subset of fields)
 * DELETE /api/questions/:id                    delete a question
 *
 * Two routers because the create routes hang off a document and the other two
 * are addressed by question id.
 */

const path = require('path');
const express = require('express');
const db = require('../db');
const { uploadDir } = require('../config');
const { requireAuth } = require('../auth');
const { serializeQuestion } = require('../serialize');
const { getPages, findQuote } = require('../pdftext');

const documentRouter = express.Router({ mergeParams: true });
const questionRouter = express.Router();

const QUESTION_TYPES = ['multiple_choice', 'open_text'];
const MAX_QUESTION_LENGTH = 2000;
const MAX_OPTION_LENGTH = 500;
const MAX_OPTIONS = 10;
const MAX_ANCHOR_RECTS = 50;
const MAX_QUOTE_LENGTH = 1000;
const MAX_IMPORT = 200;

// ─── Validation ────────────────────────────────────────────────────────────────

/**
 * Validates a complete question (for updates, the stored row merged with the
 * request body) and returns the column values to store.
 * Returns { data } or { error }.
 */
function validateQuestion(input) {
  const errors = [];
  const data = {};

  if (!QUESTION_TYPES.includes(input.question_type)) {
    return { error: 'question_type must be "multiple_choice" or "open_text"' };
  }
  data.question_type = input.question_type;

  const text = typeof input.question_text === 'string' ? input.question_text.trim() : '';
  if (!text) errors.push('question_text is required');
  else if (text.length > MAX_QUESTION_LENGTH) errors.push(`question_text must be at most ${MAX_QUESTION_LENGTH} characters`);
  data.question_text = text;

  const page = Number(input.page_number);
  if (!Number.isInteger(page) || page < 1) errors.push('page_number must be a positive integer');
  data.page_number = page;

  if (input.position !== undefined && input.position !== null) {
    const position = Number(input.position);
    if (!Number.isInteger(position) || position < 0) errors.push('position must be a non-negative integer');
    data.position = position;
  }

  data.is_required = input.is_required === undefined ? 1 : (input.is_required ? 1 : 0);
  data.ai_check = data.question_type === 'open_text' && input.ai_check ? 1 : 0;

  if (data.question_type === 'multiple_choice') {
    const options = Array.isArray(input.options)
      ? input.options.map(o => (typeof o === 'string' ? o.trim() : ''))
      : null;

    if (!options || options.length < 2) {
      errors.push('options must be an array of at least 2 choices');
    } else if (options.length > MAX_OPTIONS) {
      errors.push(`options can have at most ${MAX_OPTIONS} choices`);
    } else if (options.some(o => !o)) {
      errors.push('options cannot be blank');
    } else if (options.some(o => o.length > MAX_OPTION_LENGTH)) {
      errors.push(`each option must be at most ${MAX_OPTION_LENGTH} characters`);
    } else {
      data.options = JSON.stringify(options);

      const correct = Number(input.correct_answer);
      const provided = input.correct_answer !== undefined && input.correct_answer !== null && input.correct_answer !== '';
      if (!provided || !Number.isInteger(correct) || correct < 0 || correct >= options.length) {
        errors.push('correct_answer must be the index of one of the options');
      } else {
        data.correct_answer = String(correct);
      }
    }
  } else {
    // open_text: correct_answer is an optional model answer shown after submitting
    data.options = null;
    const model = typeof input.correct_answer === 'string' ? input.correct_answer.trim() : '';
    if (model.length > MAX_QUESTION_LENGTH) errors.push(`model answer must be at most ${MAX_QUESTION_LENGTH} characters`);
    data.correct_answer = model || null;
  }

  if (errors.length) return { error: errors.join('; ') };
  return { data };
}

// ─── Anchors ───────────────────────────────────────────────────────────────────

const round = n => Math.round(n * 10000) / 10000;

/**
 * An anchor places a question on its page: `rects` in page fractions (0..1,
 * origin top left) and, when it marks a passage, the quoted text. A caller may
 * send only `quote`; the rects are then found by searching the page's text.
 * Returns { anchor } (a JSON string or null) or { error }.
 */
async function resolveAnchor(input, pages, pageNumber) {
  if (input === undefined || input === null) return { anchor: null };
  if (typeof input !== 'object' || Array.isArray(input)) return { error: 'anchor must be an object or null' };

  let quote = null;
  if (input.quote !== undefined && input.quote !== null) {
    if (typeof input.quote !== 'string' || !input.quote.trim()) return { error: 'anchor.quote must be non-empty text' };
    quote = input.quote.trim().replace(/\s+/g, ' ').slice(0, MAX_QUOTE_LENGTH);
  }

  let rects = input.rects;
  if (rects === undefined) {
    if (!quote) return { error: 'anchor needs rects or a quote' };
    const loaded = await pages();
    if (!loaded) return { error: 'the text of this PDF could not be read, so a quote cannot be located; send anchor.rects instead' };
    const page = loaded[pageNumber - 1];
    const occurrence = input.occurrence === undefined ? 0 : Number(input.occurrence);
    if (!Number.isInteger(occurrence) || occurrence < 0) return { error: 'anchor.occurrence must be a non-negative integer' };
    rects = page && findQuote(page, quote, occurrence);
    if (!rects) {
      return { error: `anchor.quote was not found on page ${pageNumber}${occurrence ? ` (occurrence ${occurrence})` : ''}; quote the page text exactly` };
    }
  }

  if (!Array.isArray(rects) || rects.length === 0 || rects.length > MAX_ANCHOR_RECTS) {
    return { error: `anchor.rects must be an array of 1 to ${MAX_ANCHOR_RECTS} rectangles` };
  }
  const clean = [];
  for (const r of rects) {
    const ok = r && [r.x, r.y, r.w, r.h].every(n => typeof n === 'number' && Number.isFinite(n))
      && r.x >= 0 && r.y >= 0 && r.w > 0 && r.h > 0 && r.x + r.w <= 1.0001 && r.y + r.h <= 1.0001;
    if (!ok) return { error: 'each anchor rect needs x, y, w, h as fractions of the page between 0 and 1' };
    clean.push({ x: round(r.x), y: round(r.y), w: round(r.w), h: round(r.h) });
  }
  return { anchor: JSON.stringify(quote ? { rects: clean, quote } : { rects: clean }) };
}

/** Lazily loads a document's page text once per request; null when unreadable. */
function pageLoader(filename) {
  let loaded;
  return () => (loaded ??= getPages(path.join(uploadDir, filename)).catch(() => null));
}

/** Validates a whole question including its anchor. Returns { data } or { error }. */
async function prepareQuestion(input, pages, pageCount) {
  const { data, error } = validateQuestion(input);
  if (error) return { error };
  if (pageCount && data.page_number > pageCount) {
    return { error: `page_number ${data.page_number} is past the last page (${pageCount})` };
  }
  const resolved = await resolveAnchor(input.anchor, pages, data.page_number);
  if (resolved.error) return { error: resolved.error };
  data.anchor = resolved.anchor;
  return { data };
}

// ─── Helpers ───────────────────────────────────────────────────────────────────

function getOwnedQuestion(questionId, educatorId) {
  return db.prepare(
    `SELECT q.*, d.filename
     FROM questions q
     JOIN documents d ON d.id = q.document_id
     WHERE q.id = ? AND d.educator_id = ?`
  ).get(questionId, educatorId);
}

function getQuestionForEducator(questionId) {
  return serializeQuestion(db.prepare(
    `SELECT q.*, (SELECT COUNT(*) FROM responses r WHERE r.question_id = q.id) AS response_count
     FROM questions q WHERE q.id = ?`
  ).get(questionId));
}

function nextPosition(documentId, pageNumber) {
  const row = db.prepare(
    'SELECT MAX(position) AS max FROM questions WHERE document_id = ? AND page_number = ?'
  ).get(documentId, pageNumber);
  return row.max === null ? 1 : row.max + 1;
}

const insertQuestion = db.prepare(
  `INSERT INTO questions
     (document_id, page_number, question_type, question_text, options, correct_answer, is_required, position, anchor, ai_check)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
);

function getOwnedDocument(req, res) {
  const documentId = Number(req.params.id);
  if (!Number.isInteger(documentId)) {
    res.status(400).json({ error: 'Invalid document id' });
    return null;
  }
  const doc = db.prepare('SELECT id, filename FROM documents WHERE id = ? AND educator_id = ?')
    .get(documentId, req.educator.id);
  if (!doc) res.status(404).json({ error: 'Document not found' });
  return doc || null;
}

/** Express 4 does not catch rejections from async handlers. */
const wrap = handler => (req, res, next) => handler(req, res).catch(next);

// ─── POST /api/documents/:id/questions ────────────────────────────────────────

documentRouter.post('/', requireAuth, wrap(async (req, res) => {
  const doc = getOwnedDocument(req, res);
  if (!doc) return;

  const { data, error } = await prepareQuestion(req.body, pageLoader(doc.filename));
  if (error) return res.status(400).json({ error });

  const result = insertQuestion.run(
    doc.id, data.page_number, data.question_type, data.question_text, data.options,
    data.correct_answer, data.is_required,
    data.position ?? nextPosition(doc.id, data.page_number), data.anchor, data.ai_check
  );

  res.status(201).json(getQuestionForEducator(result.lastInsertRowid));
}));

// ─── POST /api/documents/:id/questions/import ─────────────────────────────────
// Body: { questions: [...], replace?: boolean, dry_run?: boolean }
// Every question is checked first; nothing is stored unless all of them pass.

documentRouter.post('/import', requireAuth, wrap(async (req, res) => {
  const doc = getOwnedDocument(req, res);
  if (!doc) return;

  const { questions, replace = false, dry_run: dryRun = false } = req.body;
  if (!Array.isArray(questions) || questions.length === 0 || questions.length > MAX_IMPORT) {
    return res.status(400).json({ error: `questions must be an array of 1 to ${MAX_IMPORT} questions` });
  }

  const pages = pageLoader(doc.filename);
  const pageCount = (await pages())?.length;

  const prepared = [];
  const errors = [];
  for (const [index, input] of questions.entries()) {
    const { data, error } = input && typeof input === 'object'
      ? await prepareQuestion(input, pages, pageCount)
      : { error: 'each question must be an object' };
    if (error) errors.push({ index, error });
    else prepared.push(data);
  }
  if (errors.length) {
    return res.status(400).json({
      error: `${errors.length} of ${questions.length} questions are invalid; nothing was imported`,
      errors,
    });
  }
  if (dryRun) return res.json({ valid: true, count: prepared.length });

  const ids = db.transaction(() => {
    if (replace) db.prepare('DELETE FROM questions WHERE document_id = ?').run(doc.id);
    const next = new Map(); // page -> next free position
    return prepared.map(data => {
      const position = next.get(data.page_number) ?? nextPosition(doc.id, data.page_number);
      next.set(data.page_number, position + 1);
      return insertQuestion.run(
        doc.id, data.page_number, data.question_type, data.question_text, data.options,
        data.correct_answer, data.is_required, position, data.anchor, data.ai_check
      ).lastInsertRowid;
    });
  })();

  res.status(201).json({ created: ids.length, questions: ids.map(getQuestionForEducator) });
}));

// ─── PUT /api/questions/:id ────────────────────────────────────────────────────

questionRouter.put('/:id', requireAuth, wrap(async (req, res) => {
  const questionId = Number(req.params.id);
  if (!Number.isInteger(questionId)) return res.status(400).json({ error: 'Invalid question id' });

  const existing = getOwnedQuestion(questionId, req.educator.id);
  if (!existing) return res.status(404).json({ error: 'Question not found' });

  // Validate the question as it would be after the update, so partial bodies
  // cannot leave it in a contradictory state.
  const merged = {
    ...existing,
    options: existing.options ? JSON.parse(existing.options) : null,
    anchor: existing.anchor ? JSON.parse(existing.anchor) : null,
    ...req.body,
  };
  const switchedType = merged.question_type !== existing.question_type;
  if (switchedType && req.body.correct_answer === undefined) merged.correct_answer = null;
  // An anchor belongs to one page; moving the question without a new anchor drops it.
  if (req.body.anchor === undefined && Number(merged.page_number) !== existing.page_number) merged.anchor = null;

  const { data, error } = await prepareQuestion(merged, pageLoader(existing.filename));
  if (error) return res.status(400).json({ error });

  db.transaction(() => {
    db.prepare(
      `UPDATE questions
       SET page_number = ?, question_type = ?, question_text = ?, options = ?,
           correct_answer = ?, is_required = ?, position = ?, anchor = ?, ai_check = ?
       WHERE id = ?`
    ).run(
      data.page_number, data.question_type, data.question_text, data.options,
      data.correct_answer, data.is_required, data.position, data.anchor, data.ai_check, questionId
    );

    if (switchedType) {
      // Answers to the old type cannot be read as answers to the new one.
      db.prepare('DELETE FROM responses WHERE question_id = ?').run(questionId);
    } else if (data.question_type === 'multiple_choice' && data.correct_answer !== existing.correct_answer) {
      // The answer key changed: regrade what students already submitted.
      db.prepare(
        'UPDATE responses SET is_correct = CASE WHEN answer = ? THEN 1 ELSE 0 END WHERE question_id = ?'
      ).run(data.correct_answer, questionId);
    }
  })();

  res.json(getQuestionForEducator(questionId));
}));

// ─── DELETE /api/questions/:id ─────────────────────────────────────────────────

questionRouter.delete('/:id', requireAuth, (req, res) => {
  const questionId = Number(req.params.id);
  if (!Number.isInteger(questionId)) return res.status(400).json({ error: 'Invalid question id' });

  const existing = getOwnedQuestion(questionId, req.educator.id);
  if (!existing) return res.status(404).json({ error: 'Question not found' });

  db.prepare('DELETE FROM questions WHERE id = ?').run(questionId);
  res.json({ deleted: true, id: questionId });
});

module.exports = { documentRouter, questionRouter };
