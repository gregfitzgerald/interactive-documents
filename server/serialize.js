// Helpers that turn database rows into API payloads.

/**
 * SQLite's CURRENT_TIMESTAMP is UTC but carries no zone ("2026-03-04 12:00:00"),
 * which browsers would read as local time. Emit unambiguous ISO 8601 instead.
 */
function isoTime(value) {
  if (!value) return null;
  return value.includes('T') ? value : value.replace(' ', 'T') + 'Z';
}

function serializeDocument(doc) {
  return {
    id: doc.id,
    title: doc.title,
    share_token: doc.share_token,
    columns: doc.columns,
    tutor: Boolean(doc.tutor),
    leaderboard: Boolean(doc.leaderboard),
    created_at: isoTime(doc.created_at),
    ...(doc.question_count !== undefined && { question_count: doc.question_count }),
    ...(doc.session_count !== undefined && { session_count: doc.session_count }),
  };
}

/**
 * The stored correct_answer is a string: an option index for multiple choice,
 * an optional model answer for open text.
 */
function parseCorrectAnswer(q) {
  if (q.correct_answer === null || q.correct_answer === undefined) return null;
  return q.question_type === 'multiple_choice' ? parseInt(q.correct_answer, 10) : q.correct_answer;
}

/** Full question, for the educator who owns it. */
function serializeQuestion(q) {
  return {
    id: q.id,
    document_id: q.document_id,
    page_number: q.page_number,
    position: q.position,
    question_type: q.question_type,
    question_text: q.question_text,
    options: q.options ? JSON.parse(q.options) : null,
    correct_answer: parseCorrectAnswer(q),
    is_required: Boolean(q.is_required),
    ai_check: Boolean(q.ai_check),
    anchor: q.anchor ? JSON.parse(q.anchor) : null,
    // Set by layout.inReadingOrder: which column an anchored question sits in.
    ...(q.zone && { zone: q.zone }),
    ...(q.response_count !== undefined && { response_count: q.response_count }),
  };
}

/** Question as a student sees it before answering: no answer key. */
function serializeStudentQuestion(q) {
  const { correct_answer, response_count, document_id, ...rest } = serializeQuestion(q);
  return rest;
}

/** A stored answer in the type the client sent it: option index or text. */
function parseAnswer(question_type, answer) {
  return question_type === 'multiple_choice' ? parseInt(answer, 10) : answer;
}

/**
 * What a student gets back for a question they have answered. The answer key
 * is only ever revealed here, after the answer is recorded -- and, when the
 * tutor is still checking their understanding, after that is settled.
 */
function answerFeedback(question, response) {
  const pending = response.check_status === 'pending';
  return {
    question_id: question.id,
    answer: parseAnswer(question.question_type, response.answer),
    is_correct: response.is_correct === null ? null : response.is_correct === 1,
    correct_answer: pending ? null : parseCorrectAnswer(question),
    check_status: response.check_status || null,
    submitted_at: isoTime(response.submitted_at),
  };
}

module.exports = {
  answerFeedback,
  isoTime,
  serializeDocument,
  serializeQuestion,
  serializeStudentQuestion,
  parseCorrectAnswer,
  parseAnswer,
};
