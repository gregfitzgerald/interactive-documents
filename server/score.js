// Points, streaks, and badges. Everything is derived from what a session has
// already recorded, so there is nothing to keep in sync and nothing a browser
// can set for itself.

const db = require('./db');

const POINTS = {
  mc_correct: 10,
  mc_incorrect: 2,
  open_answer: 5,
  understood: 10,      // on top of open_answer, when the tutor confirms understanding
  quiz_correct: 5,
  quiz_incorrect: 1,
};

const BADGES = [
  { id: 'first_step', name: 'First step', description: 'Answered your first question' },
  { id: 'on_a_roll', name: 'On a roll', description: 'Three correct answers in a row' },
  { id: 'unstoppable', name: 'Unstoppable', description: 'Five correct answers in a row' },
  { id: 'deep_thinker', name: 'Deep thinker', description: 'Showed the tutor you understood a passage' },
  { id: 'curious', name: 'Curious', description: 'Asked the tutor a question of your own' },
  { id: 'quick_study', name: 'Quick study', description: 'Got three quick checks right' },
  { id: 'finisher', name: 'Finisher', description: 'Completed every required question' },
  { id: 'flawless', name: 'Flawless', description: 'Finished with every multiple-choice answer correct' },
];

const responsesOf = db.prepare(
  `SELECT r.is_correct, r.check_status, q.question_type, q.is_required
   FROM responses r JOIN questions q ON q.id = r.question_id
   WHERE r.session_id = ?
   ORDER BY r.submitted_at, r.id`
);
const quizzesOf = db.prepare(
  'SELECT answer, correct_index FROM tutor_quizzes WHERE session_id = ? AND answer IS NOT NULL'
);
const askedOf = db.prepare(
  `SELECT COUNT(*) AS n FROM tutor_messages
   WHERE session_id = ? AND role = 'user' AND kind = 'chat' AND question_id IS NULL`
);
const requiredOf = db.prepare(
  'SELECT COUNT(*) AS n FROM questions WHERE document_id = ? AND is_required = 1'
);

/** { points, streak, best_streak, finished, badges: [{ id, name, description }] } for one session row. */
function scoreFor(session) {
  const responses = responsesOf.all(session.id);
  const quizzes = quizzesOf.all(session.id);

  let points = 0;
  let streak = 0;
  let best = 0;
  let understood = 0;
  let requiredDone = 0;
  const mc = { answered: 0, correct: 0 };

  for (const r of responses) {
    if (r.question_type === 'multiple_choice') {
      mc.answered++;
      if (r.is_correct === 1) {
        mc.correct++;
        points += POINTS.mc_correct;
        streak++;
        best = Math.max(best, streak);
      } else {
        points += POINTS.mc_incorrect;
        streak = 0;
      }
    } else {
      points += POINTS.open_answer;
      if (r.check_status === 'understood') {
        points += POINTS.understood;
        understood++;
      }
    }
    if (r.is_required && r.check_status !== 'pending') requiredDone++;
  }

  const quizCorrect = quizzes.filter(q => q.answer === q.correct_index).length;
  points += quizCorrect * POINTS.quiz_correct + (quizzes.length - quizCorrect) * POINTS.quiz_incorrect;

  const required = requiredOf.get(session.document_id).n;
  const finished = required > 0 && requiredDone === required;

  const earned = new Set();
  if (responses.length) earned.add('first_step');
  if (best >= 3) earned.add('on_a_roll');
  if (best >= 5) earned.add('unstoppable');
  if (understood) earned.add('deep_thinker');
  if (askedOf.get(session.id).n) earned.add('curious');
  if (quizCorrect >= 3) earned.add('quick_study');
  if (finished) earned.add('finisher');
  if (finished && mc.answered >= 3 && mc.correct === mc.answered) earned.add('flawless');

  return {
    points,
    streak,
    best_streak: best,
    finished,
    badges: BADGES.filter(b => earned.has(b.id)),
  };
}

module.exports = { scoreFor, POINTS, BADGES };
