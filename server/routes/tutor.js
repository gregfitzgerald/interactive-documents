/**
 * The tutor: a conversation between one student session and the model, about
 * the document the student is reading.
 *
 * GET  /api/tutor/:token                 the conversation so far
 * POST /api/tutor/:token/messages        say something, or start an understanding check
 * POST /api/tutor/:token/quizzes/:id     answer a quick-check question the tutor asked
 *
 * The tutor is told what the student has answered so far and how, so it can
 * pitch its help. For an open question marked "tutor check", the reading stays
 * held until the tutor is satisfied the student understands, or the student
 * has had MAX_CHECK_REPLIES tries; either way the student is never left stuck.
 */

const express = require('express');
const path = require('path');
const db = require('../db');
const ai = require('../ai');
const { uploadDir } = require('../config');
const { getPages } = require('../pdftext');
const { layoutsFor, inReadingOrder } = require('../layout');
const { answerFeedback } = require('../serialize');
const { scoreFor } = require('../score');

const router = express.Router();

const MAX_MESSAGE_LENGTH = 2000;
const MAX_SELECTION_LENGTH = 1500;
const MAX_STUDENT_MESSAGES = 80;   // per session, a ceiling on cost
const MAX_CHECK_REPLIES = 3;       // follow-ups before a check lets the student move on
const HISTORY_LIMIT = 30;
const MAX_DOCUMENT_CHARS = 400000; // above this only the pages around the student are sent
const NEARBY_PAGES = 4;

const wrap = handler => (req, res, next) => handler(req, res).catch(next);

// ─── What the model is told ────────────────────────────────────────────────────

const INSTRUCTIONS = `You are the reading tutor inside an interactive document. An instructor has assigned a PDF to their students and attached questions to it; the student reads it one page at a time, and the page is held back at each required question until they answer. You sit beside the reading as a chat panel.

Your purpose is that the student actually understands what they are reading, not that they get through it. You know the document, and each message tells you where the student is and how they have answered so far, so use that: if they have been getting questions wrong, slow down and check the basics; if they are doing well, push them a step further.

How to help:
- Keep replies short, usually two to four sentences, in plain language. This is a side panel, not an essay. No headings, and no markdown beyond simple emphasis.
- Ground what you say in the document. When a passage settles the matter, point to it by page.
- Prefer a question or a hint that gets the student to the idea over handing them the idea. If they are plainly stuck after trying, explain it directly.
- Do not give away the answer to a question in the document that the student has not answered yet (they are listed for you as unanswered). Help them reason toward it instead. Once they have answered, discuss it freely.
- If they ask about something outside the reading, answer briefly if it helps them understand the reading, and otherwise steer back.

Quick checks: you can attach one small multiple-choice question to a reply (the "quiz" field) and the student will answer it with a click. Use one when it would tell you something: after explaining an idea, to see whether it landed, or when the student asks to be quizzed. Two to four options, exactly one correct, the wrong ones plausible, and an explanation of one or two sentences shown after they answer. Do not repeat a question already attached to the document. Leave quiz null otherwise; most replies should not have one.

Understanding checks: sometimes the student has just answered an open question that the instructor marked for you to check, and the reading is held until you are satisfied. The state will say so and give you the question, the passage, the instructor's sample answer if there is one, and the student's answer. Judge whether the student understands the idea, not whether they matched the wording. If their answer already shows it, say what they got right in a sentence and set understood to true straight away; do not make a student who understands jump through hoops. If it is thin, vague, or wrong, say what is missing without giving the answer and ask one focused follow-up (a quick check is fine too). Set understood to true as soon as a reply shows they have it. The state tells you how many replies they have left; on the last one, if they still have not got it, explain the idea plainly so they leave with it, and leave understood false.

The "note" field is one sentence for the instructor, written when an understanding check is in progress: what the student understood or what they were missing. Leave it empty otherwise. Outside an understanding check, understood is always false.`;

const TURN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['reply', 'quiz', 'understood', 'note'],
  properties: {
    reply: { type: 'string' },
    quiz: {
      anyOf: [
        { type: 'null' },
        {
          type: 'object',
          additionalProperties: false,
          required: ['question', 'options', 'correct_index', 'explanation'],
          properties: {
            question: { type: 'string' },
            options: { type: 'array', items: { type: 'string' } },
            correct_index: { type: 'integer' },
            explanation: { type: 'string' },
          },
        },
      ],
    },
    understood: { type: 'boolean' },
    note: { type: 'string' },
  },
};

/** The document as the model reads it. The same for every student, so it caches. */
async function documentText(doc, currentPage) {
  let pages;
  try {
    pages = await getPages(path.join(uploadDir, doc.filename));
  } catch {
    return 'The text of this document could not be read (it may be a scan). Say so if the student asks about its content, and help from what they tell you.';
  }
  const total = pages.reduce((sum, p) => sum + p.text.length, 0);
  let shown = pages;
  let note = '';
  if (total > MAX_DOCUMENT_CHARS) {
    shown = pages.filter(p => Math.abs(p.page_number - currentPage) <= NEARBY_PAGES);
    note = `\nThe document is long (${pages.length} pages); only the pages near the student are included.`;
  }
  return `Title: ${doc.title}${note}\n\n` + shown
    .map(p => `<page number="${p.page_number}">\n${p.text.trim() || '(no text on this page)'}\n</page>`)
    .join('\n\n');
}

function describeAnswer(q, response) {
  if (q.question_type === 'multiple_choice') {
    const options = JSON.parse(q.options);
    const chosen = options[parseInt(response.answer, 10)];
    return response.is_correct
      ? `chose "${chosen}" (correct)`
      : `chose "${chosen}" (incorrect; the answer is "${options[parseInt(q.correct_answer, 10)]}")`;
  }
  const status = { understood: ' (you confirmed they understood)', moved_on: ' (understanding check ended without confirmation)', pending: ' (understanding check in progress)' };
  return `wrote: "${response.answer}"${status[response.check_status] || ''}`;
}

/** Where the student is and how they have done, for the latest message. */
function readingState({ questions, responses, page, check, repliesLeft, selection }) {
  const lines = [`The student is on page ${page}.`];

  const answered = questions.filter(q => responses.has(q.id));
  if (answered.length) {
    lines.push('', 'Answered so far:');
    for (const q of answered) {
      lines.push(`- Q${questions.indexOf(q) + 1} (page ${q.page_number}) "${q.question_text}" -- ${describeAnswer(q, responses.get(q.id))}`);
    }
    const mc = answered.filter(q => q.question_type === 'multiple_choice');
    if (mc.length) {
      lines.push(`Multiple choice: ${mc.filter(q => responses.get(q.id).is_correct).length} of ${mc.length} correct.`);
    }
  } else {
    lines.push('They have not answered any questions yet.');
  }

  const waiting = questions.filter(q => !responses.has(q.id) && q.page_number === page);
  if (waiting.length) {
    lines.push('', 'Unanswered on this page (do not give these away):');
    for (const q of waiting) {
      const options = q.options ? ` Options: ${JSON.parse(q.options).map(o => `"${o}"`).join(', ')}.` : '';
      lines.push(`- Q${questions.indexOf(q) + 1} "${q.question_text}"${options}`);
    }
  }

  if (check) {
    const anchor = check.anchor ? JSON.parse(check.anchor) : null;
    lines.push(
      '',
      `UNDERSTANDING CHECK in progress on Q${questions.indexOf(check) + 1} (page ${check.page_number}): "${check.question_text}"`,
      anchor?.quote ? `Passage it is attached to: "${anchor.quote}"` : 'It is about the page as a whole.',
      check.correct_answer ? `Instructor's sample answer (for you; do not quote it to the student): "${check.correct_answer}"` : 'The instructor gave no sample answer; judge against the document.',
      `The student's answer: "${responses.get(check.id).answer}"`,
      repliesLeft > 0
        ? `They can reply ${repliesLeft} more time${repliesLeft === 1 ? '' : 's'} before the reading continues regardless.`
        : 'This is their last reply: if they still do not have it, explain the idea plainly.',
    );
  }

  if (selection) lines.push('', `They have selected this text on the page: "${selection}"`);

  return `<reading_state>\n${lines.join('\n')}\n</reading_state>`;
}

// ─── Loading ───────────────────────────────────────────────────────────────────

function loadSession(req, res, next) {
  const session = db.prepare('SELECT * FROM student_sessions WHERE session_token = ?').get(req.params.token);
  if (!session) return res.status(404).json({ error: 'Session not found' });
  req.session = session;
  req.doc = db.prepare('SELECT * FROM documents WHERE id = ?').get(session.document_id);
  req.tutorOn = Boolean(req.doc.tutor) && ai.enabled();
  next();
}

function publicQuiz(quiz) {
  if (!quiz) return null;
  const answered = quiz.answer !== null;
  return {
    id: quiz.id,
    question: quiz.question,
    options: JSON.parse(quiz.options),
    answer: quiz.answer,
    // The key stays on the server until the student has answered.
    ...(answered && { correct_index: quiz.correct_index, explanation: quiz.explanation }),
  };
}

function publicMessage(row) {
  return {
    id: row.id,
    role: row.role,
    kind: row.kind,
    text: row.content.replace(/\n\n\[Quick check asked: [\s\S]*\]$/, ''),
    question_id: row.question_id,
    quiz: row.quiz_id ? publicQuiz(db.prepare('SELECT * FROM tutor_quizzes WHERE id = ?').get(row.quiz_id)) : null,
  };
}

const addMessage = db.prepare(
  'INSERT INTO tutor_messages (session_id, role, kind, content, question_id, quiz_id) VALUES (?, ?, ?, ?, ?, ?)'
);

/** Ends an understanding check and returns what the student now sees for that question. */
function settleCheck(session, question, status, note) {
  db.prepare('UPDATE responses SET check_status = ?, check_note = ? WHERE session_id = ? AND question_id = ?')
    .run(status, note || null, session.id, question.id);
  const response = db.prepare('SELECT * FROM responses WHERE session_id = ? AND question_id = ?')
    .get(session.id, question.id);
  return answerFeedback(question, response);
}

// ─── GET /api/tutor/:token ────────────────────────────────────────────────────

router.get('/:token', loadSession, (req, res) => {
  const rows = db.prepare('SELECT * FROM tutor_messages WHERE session_id = ? ORDER BY id').all(req.session.id);
  res.json({ enabled: req.tutorOn, messages: rows.map(publicMessage) });
});

// ─── POST /api/tutor/:token/messages ──────────────────────────────────────────
// Body: { message?, page_number, question_id?, selection? }
// With question_id naming an open answer whose understanding check is pending,
// the turn is part of that check; with no message it starts the check.

router.post('/:token/messages', loadSession, wrap(async (req, res) => {
  const { session, doc } = req;
  if (!req.tutorOn) return res.status(403).json({ error: 'The tutor is not available for this document' });

  const text = typeof req.body.message === 'string' ? req.body.message.trim() : '';
  if (text.length > MAX_MESSAGE_LENGTH) {
    return res.status(400).json({ error: `A message can be at most ${MAX_MESSAGE_LENGTH} characters` });
  }
  const selection = typeof req.body.selection === 'string'
    ? req.body.selection.trim().slice(0, MAX_SELECTION_LENGTH)
    : '';

  const questions = inReadingOrder(
    db.prepare('SELECT * FROM questions WHERE document_id = ? ORDER BY page_number, position, id').all(doc.id),
    await layoutsFor(doc),
  );
  const responses = new Map(
    db.prepare('SELECT * FROM responses WHERE session_id = ?').all(session.id).map(r => [r.question_id, r])
  );

  const check = questions.find(q => q.id === Number(req.body.question_id)
    && responses.get(q.id)?.check_status === 'pending') || null;
  if (!text && !check) return res.status(400).json({ error: 'message is required' });

  const sent = db.prepare(
    "SELECT COUNT(*) AS n FROM tutor_messages WHERE session_id = ? AND role = 'user' AND kind = 'chat'"
  ).get(session.id).n;
  if (sent >= MAX_STUDENT_MESSAGES) {
    if (check) {
      const answer = settleCheck(session, check, 'moved_on', 'The message limit for this session was reached.');
      return res.json({ message: null, check: { question_id: check.id, status: 'moved_on', answer }, score: scoreFor(session) });
    }
    return res.status(429).json({ error: 'You have reached the limit of tutor messages for this reading.' });
  }

  const page = Math.max(1, Number.isInteger(Number(req.body.page_number)) ? Number(req.body.page_number) : 1);

  // Record the student's side of the turn.
  const repliesBefore = check
    ? db.prepare(
      "SELECT COUNT(*) AS n FROM tutor_messages WHERE session_id = ? AND question_id = ? AND role = 'user' AND kind = 'chat'"
    ).get(session.id, check.id).n
    : 0;
  if (check && repliesBefore === 0 && !text) {
    const started = db.prepare(
      "SELECT COUNT(*) AS n FROM tutor_messages WHERE session_id = ? AND question_id = ? AND kind = 'event'"
    ).get(session.id, check.id).n;
    if (!started) {
      addMessage.run(session.id, 'user', 'event',
        `I answered question ${questions.indexOf(check) + 1}. Please check my understanding.`, check.id, null);
    }
  }
  if (text) addMessage.run(session.id, 'user', 'chat', text, check ? check.id : null, null);
  const replies = repliesBefore + (text && check ? 1 : 0);

  const history = db.prepare(
    'SELECT role, content FROM (SELECT * FROM tutor_messages WHERE session_id = ? ORDER BY id DESC LIMIT ?) ORDER BY id'
  ).all(session.id, HISTORY_LIMIT);
  while (history.length && history[0].role !== 'user') history.shift();
  let last = history.pop();
  if (last.role !== 'user') {
    // A check restarted after the tutor already spoke: nothing new from the student.
    history.push(last);
    last = { content: '(The student is waiting for you to continue.)' };
  }
  const state = readingState({
    questions, responses, page, check, selection,
    repliesLeft: MAX_CHECK_REPLIES - replies,
  });

  let turn;
  try {
    turn = await ai.generate({
      system: [
        { type: 'text', text: INSTRUCTIONS },
        { type: 'text', text: `<document>\n${await documentText(doc, page)}\n</document>`, cache_control: { type: 'ephemeral' } },
      ],
      messages: [
        ...history.map(m => ({ role: m.role, content: m.content })),
        { role: 'user', content: `${state}\n\n${last.content}` },
      ],
      schema: TURN_SCHEMA,
    });
    if (!turn || typeof turn.reply !== 'string' || !turn.reply.trim()) throw new ai.AiError('Empty reply');
  } catch (err) {
    if (process.env.NODE_ENV !== 'test') console.error('[tutor]', err.message);
    if (!check) return res.status(502).json({ error: 'The tutor could not reply just now. Try again in a moment.' });
    // A check must never trap the student behind an outage.
    const note = 'The tutor was unavailable, so understanding was not checked.';
    const answer = settleCheck(session, check, 'moved_on', note);
    const id = addMessage.run(session.id, 'assistant', 'chat',
      'I could not check your answer just now, so you can keep reading. Your answer is saved for your instructor.', check.id, null).lastInsertRowid;
    return res.json({
      message: publicMessage(db.prepare('SELECT * FROM tutor_messages WHERE id = ?').get(id)),
      check: { question_id: check.id, status: 'moved_on', answer },
      score: scoreFor(session),
    });
  }

  // A quick check is kept only if it is well formed.
  let quizId = null;
  const quiz = turn.quiz;
  if (quiz && typeof quiz.question === 'string' && quiz.question.trim()
    && Array.isArray(quiz.options) && quiz.options.length >= 2 && quiz.options.length <= 5
    && quiz.options.every(o => typeof o === 'string' && o.trim())
    && Number.isInteger(quiz.correct_index) && quiz.correct_index >= 0 && quiz.correct_index < quiz.options.length) {
    quizId = db.prepare(
      'INSERT INTO tutor_quizzes (session_id, question, options, correct_index, explanation) VALUES (?, ?, ?, ?, ?)'
    ).run(session.id, quiz.question.trim(), JSON.stringify(quiz.options.map(o => o.trim())), quiz.correct_index,
      typeof quiz.explanation === 'string' ? quiz.explanation.trim() : '').lastInsertRowid;
  }

  const stored = quizId ? `${turn.reply.trim()}\n\n[Quick check asked: ${quiz.question.trim()}]` : turn.reply.trim();
  const id = addMessage.run(session.id, 'assistant', 'chat', stored, check ? check.id : null, quizId).lastInsertRowid;
  const message = publicMessage(db.prepare('SELECT * FROM tutor_messages WHERE id = ?').get(id));

  let outcome = null;
  if (check) {
    const note = typeof turn.note === 'string' ? turn.note.trim().slice(0, 500) : '';
    if (turn.understood === true) {
      outcome = { question_id: check.id, status: 'understood', answer: settleCheck(session, check, 'understood', note) };
    } else if (replies >= MAX_CHECK_REPLIES) {
      outcome = { question_id: check.id, status: 'moved_on', answer: settleCheck(session, check, 'moved_on', note) };
    } else {
      if (note) db.prepare('UPDATE responses SET check_note = ? WHERE session_id = ? AND question_id = ?').run(note, session.id, check.id);
      outcome = { question_id: check.id, status: 'pending', replies_left: MAX_CHECK_REPLIES - replies };
    }
  }

  db.prepare('UPDATE student_sessions SET last_active = CURRENT_TIMESTAMP WHERE id = ?').run(session.id);
  res.json({ message, check: outcome, score: scoreFor(session) });
}));

// ─── POST /api/tutor/:token/quizzes/:id ───────────────────────────────────────
// Body: { answer } -- the index of the chosen option. The first answer is final.

router.post('/:token/quizzes/:id', loadSession, (req, res) => {
  const quiz = db.prepare('SELECT * FROM tutor_quizzes WHERE id = ? AND session_id = ?')
    .get(Number(req.params.id) || 0, req.session.id);
  if (!quiz) return res.status(404).json({ error: 'Quick check not found' });

  const options = JSON.parse(quiz.options);
  if (quiz.answer === null) {
    const answer = req.body.answer;
    if (!Number.isInteger(answer) || answer < 0 || answer >= options.length) {
      return res.status(400).json({ error: 'answer must be the index of one of the options' });
    }
    db.prepare('UPDATE tutor_quizzes SET answer = ? WHERE id = ?').run(answer, quiz.id);
    quiz.answer = answer;
    // The tutor hears how it went on the student's next message.
    const correct = answer === quiz.correct_index;
    addMessage.run(req.session.id, 'user', 'event',
      `Quick check "${quiz.question}": I chose "${options[answer]}" (${correct ? 'correct' : `incorrect; the answer was "${options[quiz.correct_index]}"`}).`,
      null, null);
  }

  res.json({ quiz: publicQuiz(quiz), is_correct: quiz.answer === quiz.correct_index, score: scoreFor(req.session) });
});

module.exports = router;
