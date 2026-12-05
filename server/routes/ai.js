/**
 * AI help for the educator.
 *
 * GET  /api/ai/status                        whether AI features are available
 * POST /api/documents/:id/ai/questions       draft questions for a page (nothing is saved)
 * POST /api/documents/:id/ai/insights        a reading of how the class is doing
 */

const express = require('express');
const path = require('path');
const db = require('../db');
const ai = require('../ai');
const { uploadDir } = require('../config');
const { requireAuth } = require('../auth');
const { getPages, findQuote } = require('../pdftext');
const { buildAnalytics } = require('./analytics');

const statusRouter = express.Router();
const documentRouter = express.Router({ mergeParams: true });

const MAX_DRAFTS = 6;
const wrap = handler => (req, res, next) => handler(req, res).catch(next);

statusRouter.get('/status', (req, res) => {
  res.json({ enabled: ai.enabled(), model: ai.enabled() ? ai.MODEL : null });
});

function loadOwnedDocument(req, res, next) {
  const doc = db.prepare('SELECT * FROM documents WHERE id = ? AND educator_id = ?')
    .get(Number(req.params.id) || 0, req.educator.id);
  if (!doc) return res.status(404).json({ error: 'Document not found' });
  if (!ai.enabled()) {
    return res.status(503).json({ error: 'AI features are off: the server has no Anthropic credentials. See the README.' });
  }
  req.doc = doc;
  next();
}

function failed(res, err) {
  if (process.env.NODE_ENV !== 'test') console.error('[ai]', err.message);
  res.status(502).json({ error: 'The AI request did not succeed. Try again in a moment.' });
}

// ─── Draft questions ──────────────────────────────────────────────────────────

const DRAFT_INSTRUCTIONS = `You write reading-comprehension questions for an interactive document. An instructor has uploaded a reading; students read it a page at a time, and each question is attached to a passage, where it holds the rest of the page back until the student answers. The instructor will review your drafts and keep the ones they like.

Write questions that can only be answered by someone who read and understood the passage: what a claim means, why something follows, how two ideas differ, what a result implies. Avoid questions answerable from general knowledge, questions about trivia (dates, names) unless they matter to the argument, and "which of these is mentioned" recall.

For each question:
- quote: copy, character for character, one sentence or clause from the page that the question is about. It is used to find the passage on the page and highlight it, so it must appear verbatim and should be 6 to 30 words. Put the question after the student has read what they need: quote the sentence that completes the idea, not the one that introduces it.
- Multiple choice: three or four options, exactly one correct, wrong options that a student who misread the passage would pick. Keep options similar in length and do not use "all of the above". correct_index is zero-based. Leave sample_answer empty.
- Open response: a question that asks the student to explain in their own words. Give a sample_answer of one to three sentences. Leave options empty and correct_index 0.

Prefer multiple choice unless told otherwise. Spread the questions across the page in reading order, and do not duplicate the questions the page already has.`;

const DRAFT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['questions'],
  properties: {
    questions: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['question_type', 'question_text', 'options', 'correct_index', 'sample_answer', 'quote'],
        properties: {
          question_type: { type: 'string', enum: ['multiple_choice', 'open_text'] },
          question_text: { type: 'string' },
          options: { type: 'array', items: { type: 'string' } },
          correct_index: { type: 'integer' },
          sample_answer: { type: 'string' },
          quote: { type: 'string' },
        },
      },
    },
  },
};

// Body: { page_number, count? (1-6, default 3), kind? ('multiple_choice' | 'open_text' | 'mixed') }
documentRouter.post('/questions', requireAuth, loadOwnedDocument, wrap(async (req, res) => {
  let pages;
  try {
    pages = await getPages(path.join(uploadDir, req.doc.filename));
  } catch {
    return res.status(422).json({ error: 'The text of this PDF could not be read, so questions cannot be drafted from it' });
  }
  const page = pages[Number(req.body.page_number) - 1];
  if (!page) return res.status(400).json({ error: `page_number must be between 1 and ${pages.length}` });
  if (page.text.trim().length < 200) {
    return res.status(422).json({ error: 'This page has too little text to write questions about' });
  }
  const count = Math.min(MAX_DRAFTS, Math.max(1, Number.isInteger(req.body.count) ? req.body.count : 3));
  const kind = ['multiple_choice', 'open_text', 'mixed'].includes(req.body.kind) ? req.body.kind : 'multiple_choice';

  const existing = db.prepare('SELECT question_text FROM questions WHERE document_id = ? AND page_number = ?')
    .all(req.doc.id, page.page_number).map(q => `- ${q.question_text}`);
  const wanted = { multiple_choice: 'multiple-choice questions', open_text: 'open-response questions', mixed: 'questions, mostly multiple choice with one open response' }[kind];

  let drafted;
  try {
    drafted = await ai.generate({
      system: DRAFT_INSTRUCTIONS,
      messages: [{
        role: 'user',
        content: `Reading: ${req.doc.title}\n\n<page number="${page.page_number}">\n${page.text}\n</page>\n\n`
          + (existing.length ? `Questions already on this page:\n${existing.join('\n')}\n\n` : '')
          + `Write ${count} ${wanted} for this page.`,
      }],
      schema: DRAFT_SCHEMA,
      effort: 'medium',
      maxTokens: 16000,
    });
  } catch (err) {
    return failed(res, err);
  }

  // Shape each draft like a question the import route accepts, and drop any that are not usable.
  const drafts = [];
  for (const d of Array.isArray(drafted?.questions) ? drafted.questions : []) {
    if (typeof d.question_text !== 'string' || !d.question_text.trim()) continue;
    const draft = { page_number: page.page_number, question_type: d.question_type, question_text: d.question_text.trim(), is_required: true };
    if (d.question_type === 'multiple_choice') {
      const options = Array.isArray(d.options) ? d.options.filter(o => typeof o === 'string' && o.trim()).map(o => o.trim()) : [];
      if (options.length < 2 || !Number.isInteger(d.correct_index) || d.correct_index < 0 || d.correct_index >= options.length) continue;
      Object.assign(draft, { options, correct_answer: d.correct_index });
    } else if (d.question_type === 'open_text') {
      draft.correct_answer = typeof d.sample_answer === 'string' ? d.sample_answer.trim() : '';
    } else {
      continue;
    }
    // Keep the passage only when it really is on the page; otherwise the draft is a whole-page question.
    const quote = typeof d.quote === 'string' ? d.quote.trim() : '';
    draft.anchor = quote && findQuote(page, quote) ? { quote } : null;
    drafts.push(draft);
    if (drafts.length === count) break;
  }
  if (!drafts.length) return res.status(502).json({ error: 'No usable questions came back. Try again.' });

  res.json({ page_number: page.page_number, drafts });
}));

// ─── Class insights ───────────────────────────────────────────────────────────

const INSIGHT_INSTRUCTIONS = `You are helping an instructor read the results of an interactive reading assignment. You get every question, how the class answered it, the open responses, and the tutor's notes from understanding checks. Tell the instructor what they would want to know before the next class: which ideas landed, which did not and what the wrong answers suggest students believed instead, and anything notable in the open responses. Be specific, name questions by number, and base every claim on the data; with only a handful of students, say so and do not over-read it. Do not name individual students.

summary: two or three sentences. findings: up to five, each a short title and one or two sentences of detail. suggestions: up to three concrete things to do in class or change in the assignment.`;

const INSIGHT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'findings', 'suggestions'],
  properties: {
    summary: { type: 'string' },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'detail'],
        properties: { title: { type: 'string' }, detail: { type: 'string' } },
      },
    },
    suggestions: { type: 'array', items: { type: 'string' } },
  },
};

documentRouter.post('/insights', requireAuth, loadOwnedDocument, wrap(async (req, res) => {
  const data = await buildAnalytics(req.doc);
  const answered = data.questions.reduce((sum, q) => sum + q.total_responses, 0);
  if (!answered) return res.status(422).json({ error: 'There are no answers to summarize yet' });

  const lines = [
    `Reading: ${data.document_title}`,
    `${data.total_sessions} students started; ${data.completed_sessions} finished every required question.`,
    '',
  ];
  data.questions.forEach((q, i) => {
    lines.push(`Q${i + 1} (page ${q.page_number}, ${q.question_type === 'multiple_choice' ? 'multiple choice' : 'open response'}${q.is_required ? '' : ', optional'}): ${q.question_text}`);
    if (q.question_type === 'multiple_choice') {
      for (const o of q.answer_distribution) lines.push(`  ${o.is_correct ? '[correct] ' : ''}"${o.label}": ${o.count}`);
    } else {
      if (q.model_answer) lines.push(`  Sample answer: ${q.model_answer}`);
      for (const a of q.answers.slice(0, 60)) {
        lines.push(`  - "${a.answer}"${a.check_note ? ` (tutor: ${a.check_note})` : ''}`);
      }
    }
    lines.push('');
  });

  try {
    const out = await ai.generate({
      system: INSIGHT_INSTRUCTIONS,
      messages: [{ role: 'user', content: lines.join('\n') }],
      schema: INSIGHT_SCHEMA,
      effort: 'medium',
      maxTokens: 16000,
    });
    res.json({
      summary: String(out.summary || ''),
      findings: (Array.isArray(out.findings) ? out.findings : []).slice(0, 5),
      suggestions: (Array.isArray(out.suggestions) ? out.suggestions : []).slice(0, 3),
    });
  } catch (err) {
    failed(res, err);
  }
}));

module.exports = { statusRouter, documentRouter };
