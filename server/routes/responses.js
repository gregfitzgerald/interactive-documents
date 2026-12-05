/**
 * Student-facing API. No accounts: a student is a session token, created from
 * a document's share token and kept in the browser's localStorage.
 *
 * POST /api/sessions                   start a session
 * GET  /api/sessions/:token/progress   answers so far (to restore after reload)
 * POST /api/responses                  submit an answer
 * GET  /api/sessions/:token/leaderboard points of everyone reading the document, when the educator turned that on
 */

const express = require('express');
const crypto = require('crypto');
const db = require('../db');
const { answerFeedback } = require('../serialize');
const { scoreFor } = require('../score');
const ai = require('../ai');

const router = express.Router();

const MAX_NAME_LENGTH = 80;
const MAX_ANSWER_LENGTH = 5000;

function findSession(token) {
  if (typeof token !== 'string' || !token) return null;
  return db.prepare('SELECT * FROM student_sessions WHERE session_token = ?').get(token);
}

const tutorOn = documentId => {
  const doc = db.prepare('SELECT tutor FROM documents WHERE id = ?').get(documentId);
  return Boolean(doc.tutor) && ai.enabled();
};

// ─── POST /api/sessions ────────────────────────────────────────────────────────
// Body: { share_token, student_name? }

router.post('/sessions', (req, res) => {
  const { share_token, student_name } = req.body;

  if (typeof share_token !== 'string' || !share_token) {
    return res.status(400).json({ error: 'share_token is required' });
  }
  if (student_name !== undefined && student_name !== null && typeof student_name !== 'string') {
    return res.status(400).json({ error: 'student_name must be text' });
  }
  const name = (student_name || '').trim();
  if (name.length > MAX_NAME_LENGTH) {
    return res.status(400).json({ error: `Name must be at most ${MAX_NAME_LENGTH} characters` });
  }

  const doc = db.prepare('SELECT id FROM documents WHERE share_token = ?').get(share_token);
  if (!doc) return res.status(404).json({ error: 'Document not found' });

  const session_token = crypto.randomBytes(32).toString('hex');
  db.prepare(
    'INSERT INTO student_sessions (document_id, session_token, student_name) VALUES (?, ?, ?)'
  ).run(doc.id, session_token, name || null);

  res.status(201).json({ session_token, student_name: name || null });
});

// ─── GET /api/sessions/:token/progress ────────────────────────────────────────

router.get('/sessions/:token/progress', (req, res) => {
  const session = findSession(req.params.token);
  if (!session) return res.status(404).json({ error: 'Session not found' });

  // An understanding check can only finish with the tutor; if the tutor has
  // been switched off since, let the student through.
  if (!tutorOn(session.document_id)) {
    db.prepare(
      "UPDATE responses SET check_status = 'moved_on', check_note = 'The tutor was switched off before the check finished.' WHERE session_id = ? AND check_status = 'pending'"
    ).run(session.id);
  }

  const rows = db.prepare(
    `SELECT r.answer, r.is_correct, r.submitted_at, r.check_status,
            q.id, q.question_type, q.correct_answer
     FROM responses r
     JOIN questions q ON q.id = r.question_id
     WHERE r.session_id = ?
     ORDER BY r.submitted_at, r.id`
  ).all(session.id);

  res.json({
    student_name: session.student_name,
    answers: rows.map(row => answerFeedback(row, row)),
    score: scoreFor(session),
  });
});

// ─── POST /api/responses ──────────────────────────────────────────────────────
// Body: { session_token, question_id, answer }
// answer is the chosen option index (multiple choice) or the text (open text).
// The first answer to a question is final; submitting again returns the
// recorded answer unchanged, which also makes retries after a dropped
// connection safe.

router.post('/responses', (req, res) => {
  const { session_token, question_id, answer } = req.body;

  const session = findSession(session_token);
  if (!session) return res.status(404).json({ error: 'Session not found' });

  const questionId = Number(question_id);
  if (!Number.isInteger(questionId)) {
    return res.status(400).json({ error: 'question_id must be an integer' });
  }

  // The question must belong to the document this session was started on.
  const question = db.prepare('SELECT * FROM questions WHERE id = ? AND document_id = ?')
    .get(questionId, session.document_id);
  if (!question) return res.status(404).json({ error: 'Question not found' });

  let stored;
  let is_correct = null;

  if (question.question_type === 'multiple_choice') {
    const index = typeof answer === 'number' ? answer : (typeof answer === 'string' && answer.trim() !== '' ? Number(answer) : NaN);
    const optionCount = JSON.parse(question.options).length;
    if (!Number.isInteger(index) || index < 0 || index >= optionCount) {
      return res.status(400).json({ error: 'answer must be the index of one of the options' });
    }
    stored = String(index);
    is_correct = stored === question.correct_answer ? 1 : 0;
  } else {
    stored = typeof answer === 'string' ? answer.trim() : '';
    if (!stored) return res.status(400).json({ error: 'answer is required' });
    if (stored.length > MAX_ANSWER_LENGTH) {
      return res.status(400).json({ error: `answer must be at most ${MAX_ANSWER_LENGTH} characters` });
    }
  }

  // An open answer marked for a tutor check holds the reading until the tutor settles it.
  const check = question.question_type === 'open_text' && question.ai_check && tutorOn(session.document_id)
    ? 'pending'
    : null;

  const insert = db.prepare(
    `INSERT INTO responses (session_id, question_id, answer, is_correct, check_status)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(session_id, question_id) DO NOTHING`
  ).run(session.id, questionId, stored, is_correct, check);

  db.prepare('UPDATE student_sessions SET last_active = CURRENT_TIMESTAMP WHERE id = ?').run(session.id);

  const response = db.prepare('SELECT * FROM responses WHERE session_id = ? AND question_id = ?')
    .get(session.id, questionId);

  res.status(insert.changes ? 201 : 200).json({
    ...answerFeedback(question, response),
    already_answered: insert.changes === 0,
    score: scoreFor(session),
  });
});

// ─── GET /api/sessions/:token/leaderboard ─────────────────────────────────────

router.get('/sessions/:token/leaderboard', (req, res) => {
  const session = findSession(req.params.token);
  if (!session) return res.status(404).json({ error: 'Session not found' });

  const doc = db.prepare('SELECT leaderboard FROM documents WHERE id = ?').get(session.document_id);
  if (!doc.leaderboard) return res.json({ enabled: false, rows: [] });

  const sessions = db.prepare('SELECT * FROM student_sessions WHERE document_id = ? ORDER BY started_at, id')
    .all(session.document_id);
  const ranked = sessions
    .map((s, i) => ({ name: s.student_name || `Reader ${i + 1}`, points: scoreFor(s).points, you: s.id === session.id }))
    .filter(row => row.points > 0 || row.you)
    .sort((a, b) => b.points - a.points)
    .map((row, i) => ({ rank: i + 1, ...row }));

  // The top ten, plus the student's own row if it is further down.
  res.json({ enabled: true, total: ranked.length, rows: ranked.filter(row => row.rank <= 10 || row.you) });
});

module.exports = router;
