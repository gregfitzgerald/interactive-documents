/**
 * Questions API (educator only)
 *
 * POST   /api/documents/:id/questions   create a question on a document
 * PUT    /api/questions/:id             update a question (any subset of fields)
 * DELETE /api/questions/:id             delete a question
 *
 * Two routers because the create route hangs off a document and the other two
 * are addressed by question id.
 */

const express = require('express');
const db = require('../db');
const { requireAuth } = require('../auth');
const { serializeQuestion } = require('../serialize');

const documentRouter = express.Router({ mergeParams: true });
const questionRouter = express.Router();

const QUESTION_TYPES = ['multiple_choice', 'open_text'];
const MAX_QUESTION_LENGTH = 2000;
const MAX_OPTION_LENGTH = 500;
const MAX_OPTIONS = 10;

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

// ─── Helpers ───────────────────────────────────────────────────────────────────

function getOwnedQuestion(questionId, educatorId) {
  return db.prepare(
    `SELECT q.*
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

// ─── POST /api/documents/:id/questions ────────────────────────────────────────

documentRouter.post('/', requireAuth, (req, res) => {
  const documentId = Number(req.params.id);
  if (!Number.isInteger(documentId)) return res.status(400).json({ error: 'Invalid document id' });

  const doc = db.prepare('SELECT id FROM documents WHERE id = ? AND educator_id = ?')
    .get(documentId, req.educator.id);
  if (!doc) return res.status(404).json({ error: 'Document not found' });

  const { data, error } = validateQuestion(req.body);
  if (error) return res.status(400).json({ error });

  const result = db.prepare(
    `INSERT INTO questions
       (document_id, page_number, question_type, question_text, options, correct_answer, is_required, position)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    documentId,
    data.page_number,
    data.question_type,
    data.question_text,
    data.options,
    data.correct_answer,
    data.is_required,
    data.position ?? nextPosition(documentId, data.page_number)
  );

  res.status(201).json(getQuestionForEducator(result.lastInsertRowid));
});

// ─── PUT /api/questions/:id ────────────────────────────────────────────────────

questionRouter.put('/:id', requireAuth, (req, res) => {
  const questionId = Number(req.params.id);
  if (!Number.isInteger(questionId)) return res.status(400).json({ error: 'Invalid question id' });

  const existing = getOwnedQuestion(questionId, req.educator.id);
  if (!existing) return res.status(404).json({ error: 'Question not found' });

  // Validate the question as it would be after the update, so partial bodies
  // cannot leave it in a contradictory state.
  const merged = {
    ...existing,
    options: existing.options ? JSON.parse(existing.options) : null,
    ...req.body,
  };
  const switchedType = merged.question_type !== existing.question_type;
  if (switchedType && req.body.correct_answer === undefined) merged.correct_answer = null;

  const { data, error } = validateQuestion(merged);
  if (error) return res.status(400).json({ error });

  db.transaction(() => {
    db.prepare(
      `UPDATE questions
       SET page_number = ?, question_type = ?, question_text = ?, options = ?,
           correct_answer = ?, is_required = ?, position = ?
       WHERE id = ?`
    ).run(
      data.page_number, data.question_type, data.question_text, data.options,
      data.correct_answer, data.is_required, data.position, questionId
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
});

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
