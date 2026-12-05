/**
 * GET /api/documents/:id/analytics             (educator only)
 * GET /api/documents/:id/analytics/export.csv  the per-student table as a spreadsheet
 *
 * Returns document-level totals, per-question statistics, and one row per
 * student session.
 */

const express = require('express');
const db = require('../db');
const { requireAuth } = require('../auth');
const { isoTime, parseCorrectAnswer, parseAnswer } = require('../serialize');
const { layoutsFor, inReadingOrder } = require('../layout');
const { scoreFor } = require('../score');

const router = express.Router({ mergeParams: true });

const pct = (part, whole) => (whole > 0 ? Math.round((part / whole) * 1000) / 10 : 0);

function loadOwnedDocument(req, res, next) {
  const docId = Number(req.params.id);
  if (!Number.isInteger(docId)) return res.status(400).json({ error: 'Invalid document id' });

  const doc = db.prepare('SELECT id, title, filename, columns FROM documents WHERE id = ? AND educator_id = ?')
    .get(docId, req.educator.id);
  if (!doc) return res.status(404).json({ error: 'Document not found' });
  req.doc = doc;
  next();
}

router.get('/', requireAuth, loadOwnedDocument, (req, res, next) => {
  buildAnalytics(req.doc).then(data => res.json(data), next);
});

// One row per student, one column per question. Multiple-choice cells hold the chosen option's text.
router.get('/export.csv', requireAuth, loadOwnedDocument, (req, res, next) => {
  buildAnalytics(req.doc).then((data) => {
    // Quote every cell, and keep a spreadsheet from running a cell that starts like a formula.
    const cell = (value) => {
      let text = value === null || value === undefined ? '' : String(value);
      if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
      return `"${text.replace(/"/g, '""')}"`;
    };
    const header = ['Student', 'Started', 'Last active', 'Completed', 'Points', 'Multiple choice correct', 'Multiple choice answered',
      ...data.questions.map((q, i) => `Q${i + 1} (p. ${q.page_number}): ${q.question_text}`)];
    const rows = data.students.map(s => [
      s.label, s.started_at, s.last_active, s.completed ? 'yes' : 'no', s.points, s.mc_correct, s.mc_answered,
      ...data.questions.map((q) => {
        const given = s.answers[q.question_id];
        if (!given) return '';
        return q.question_type === 'multiple_choice' ? q.answer_distribution[given.answer]?.label ?? '' : given.answer;
      }),
    ]);
    const csv = [header, ...rows].map(row => row.map(cell).join(',')).join('\r\n') + '\r\n';
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="results.csv"');
    res.send('\uFEFF' + csv); // the byte order mark makes Excel read it as UTF-8
  }, next);
});

async function buildAnalytics(doc) {
  const docId = doc.id;

  // Same order the students meet them in.
  const questions = inReadingOrder(db.prepare(
    'SELECT * FROM questions WHERE document_id = ? ORDER BY page_number, position, id'
  ).all(docId), await layoutsFor(doc));

  const sessions = db.prepare(
    'SELECT * FROM student_sessions WHERE document_id = ? ORDER BY started_at, id'
  ).all(docId);

  const responses = db.prepare(
    `SELECT r.session_id, r.question_id, r.answer, r.is_correct, r.submitted_at, r.check_status, r.check_note
     FROM responses r
     JOIN student_sessions s ON s.id = r.session_id
     WHERE s.document_id = ?
     ORDER BY r.submitted_at, r.id`
  ).all(docId);

  const questionById = new Map(questions.map(q => [q.id, q]));
  const requiredIds = questions.filter(q => q.is_required).map(q => q.id);

  // Students without a name are labeled by the order they started in.
  const labelBySession = new Map(
    sessions.map((s, i) => [s.id, s.student_name || `Student ${i + 1}`])
  );

  const responsesBySession = new Map(sessions.map(s => [s.id, []]));
  const responsesByQuestion = new Map(questions.map(q => [q.id, []]));
  for (const r of responses) {
    responsesBySession.get(r.session_id).push(r);
    responsesByQuestion.get(r.question_id).push(r);
  }

  // ── Per student ────────────────────────────────────────────────────────────
  const students = sessions.map(s => {
    const mine = responsesBySession.get(s.id);
    const answeredIds = new Set(mine.map(r => r.question_id));
    const mc = mine.filter(r => r.is_correct !== null);
    const answeredRequired = requiredIds.filter(id => answeredIds.has(id)).length;

    return {
      session_id: s.id,
      label: labelBySession.get(s.id),
      started_at: isoTime(s.started_at),
      last_active: isoTime(s.last_active),
      answered: mine.length,
      answered_required: answeredRequired,
      // With no required questions there is nothing to finish, so a session
      // only counts as complete once it has answered something.
      completed: requiredIds.length > 0
        ? answeredRequired === requiredIds.length
        : mine.length > 0 && mine.length === questions.length,
      mc_answered: mc.length,
      mc_correct: mc.filter(r => r.is_correct === 1).length,
      points: scoreFor(s).points,
      answers: Object.fromEntries(mine.map(r => [r.question_id, {
        answer: parseAnswer(questionById.get(r.question_id).question_type, r.answer),
        is_correct: r.is_correct === null ? null : r.is_correct === 1,
        ...(r.check_status && { check_status: r.check_status, check_note: r.check_note }),
      }])),
    };
  });

  // ── Per question ───────────────────────────────────────────────────────────
  const questionStats = questions.map(q => {
    const mine = responsesByQuestion.get(q.id);
    const base = {
      question_id: q.id,
      page_number: q.page_number,
      position: q.position,
      question_type: q.question_type,
      question_text: q.question_text,
      is_required: q.is_required === 1,
      total_responses: mine.length,
    };

    if (q.question_type === 'multiple_choice') {
      const options = JSON.parse(q.options);
      const correct = parseCorrectAnswer(q);
      const counts = options.map(() => 0);
      for (const r of mine) {
        const index = parseInt(r.answer, 10);
        if (index >= 0 && index < counts.length) counts[index]++;
      }
      const correctCount = mine.filter(r => r.is_correct === 1).length;

      return {
        ...base,
        correct_answer: correct,
        correct_count: correctCount,
        correct_pct: pct(correctCount, mine.length),
        answer_distribution: options.map((label, index) => ({
          index,
          label,
          count: counts[index],
          pct: pct(counts[index], mine.length),
          is_correct: index === correct,
        })),
      };
    }

    return {
      ...base,
      model_answer: q.correct_answer,
      ai_check: q.ai_check === 1,
      answers: mine.map(r => ({
        session_id: r.session_id,
        student: labelBySession.get(r.session_id),
        answer: r.answer,
        submitted_at: isoTime(r.submitted_at),
        ...(r.check_status && { check_status: r.check_status, check_note: r.check_note }),
      })),
    };
  });

  const completed = students.filter(s => s.completed).length;

  return {
    document_id: docId,
    document_title: doc.title,
    total_sessions: sessions.length,
    completed_sessions: completed,
    completion_rate: pct(completed, sessions.length),
    total_questions: questions.length,
    required_questions: requiredIds.length,
    questions: questionStats,
    students,
  };
}

module.exports = router;
module.exports.buildAnalytics = buildAnalytics;
