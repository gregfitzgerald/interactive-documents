// Student viewer. A student reads one page at a time; the questions attached to
// a page sit under it, and its required questions must be answered before the
// next page opens. A required question anchored to a spot on the page also
// holds back the rest of that page until it is answered. Around the reading
// sit the points and badges, and a tutor the student can talk to.

import { loadPdf, createPageRenderer, onResizeEnd } from '/shared/pdf.js';
import { anchorBottom, drawAnchors, setActiveAnchor, selectionAnchor, flash, excerpt } from '/shared/anchors.js';
import { icon, hydrateIcons } from '/shared/icons.js';

const $ = id => document.getElementById(id);

const el = {
  loading: $('loading'),
  errorScreen: $('error-screen'),
  errorMsg: $('error-msg'),
  startScreen: $('start-screen'),
  startForm: $('start-form'),
  startTitle: $('start-title'),
  startSummary: $('start-summary'),
  startError: $('start-error'),
  startBtn: $('start-btn'),
  studentName: $('student-name'),
  app: $('app'),
  docTitle: $('doc-title'),
  progressText: $('progress-text'),
  progressBar: $('progress-bar'),
  pageIndicator: $('page-indicator'),
  prevButtons: [$('btn-prev'), $('btn-prev-bottom')],
  nextButtons: [$('btn-next'), $('btn-next-bottom')],
  canvas: $('pdf-canvas'),
  frame: $('page-frame'),
  stage: $('page-stage'),
  anchorLayer: $('anchor-layer'),
  cutHint: $('cut-hint'),
  veil: $('page-veil'),
  questions: $('questions'),
  gateHint: $('gate-hint'),
  complete: $('complete'),
  completeSummary: $('complete-summary'),
  completeStats: $('complete-stats'),
  completeBadges: $('complete-badges'),
  startTutor: $('start-tutor'),
  toast: $('toast'),
  confetti: $('confetti'),
  // points
  scoreChip: $('score-chip'),
  points: $('points-count'),
  gain: $('points-gain'),
  streakChip: $('streak-chip'),
  streak: $('streak-count'),
  scoreModal: $('score-modal'),
  scoreClose: $('score-close'),
  scoreStats: $('score-stats'),
  scoreBadges: $('score-badges'),
  leaderboardWrap: $('leaderboard-wrap'),
  leaderboard: $('leaderboard'),
  // tutor
  tutorBtn: $('btn-tutor'),
  tutor: $('tutor'),
  tutorClose: $('tutor-close'),
  tutorCheck: $('tutor-check'),
  tutorLog: $('tutor-log'),
  tutorSuggest: $('tutor-suggest'),
  tutorForm: $('tutor-form'),
  tutorInput: $('tutor-input'),
  tutorSend: $('tutor-send'),
  tutorSelection: $('tutor-selection'),
  tutorSelectionText: $('tutor-selection-text'),
  tutorSelectionClear: $('tutor-selection-clear'),
  askPop: $('ask-pop'),
  askBtn: $('btn-ask'),
  listenBtn: $('btn-listen'),
};

const state = {
  shareToken: null,
  sessionToken: null,
  questions: [],        // in reading order, as the server sends them
  layouts: {},          // page number -> { split, top, bottom } for two-column pages
  answered: new Map(),  // question id -> { answer, is_correct, correct_answer, check_status }
  score: { points: 0, streak: 0, best_streak: 0, finished: false, badges: [] },
  features: { tutor: false, leaderboard: false },
  pdf: null,
  page: 1,
  totalPages: 0,
};

const renderStage = createPageRenderer(el.stage);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// ─── Storage ───────────────────────────────────────────────────────────────────
// localStorage can be unavailable (private modes, embedded frames); the viewer
// still works, it just cannot resume after a reload.

const storage = {
  get(key) {
    try { return localStorage.getItem(`idoc_${key}_${state.shareToken}`); } catch { return null; }
  },
  set(key, value) {
    try { localStorage.setItem(`idoc_${key}_${state.shareToken}`, value); } catch { /* ignore */ }
  },
  remove(key) {
    try { localStorage.removeItem(`idoc_${key}_${state.shareToken}`); } catch { /* ignore */ }
  },
};

// ─── API ───────────────────────────────────────────────────────────────────────

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

// ─── Gating ────────────────────────────────────────────────────────────────────

/** Answered, and not still waiting on the tutor's understanding check. */
const done = (q) => {
  const given = state.answered.get(q.id);
  return Boolean(given) && given.check_status !== 'pending';
};

const questionsOn = page => state.questions.filter(q => q.page_number === page);
const blockingOn = page => questionsOn(page).filter(q => q.is_required && !done(q));
const requiredQuestions = () => state.questions.filter(q => q.is_required);

/**
 * What the student may see on a page right now. While a required question
 * anchored on the page is unanswered (the `blocker`), the page is held back
 * after its anchor and the questions that come later in reading order wait.
 */
function pageView(page) {
  const all = questionsOn(page);
  const at = all.findIndex(q => q.anchor && q.is_required && !done(q));
  if (at === -1) return { questions: all, blocker: null };
  return { questions: all.slice(0, at + 1), blocker: all[at] };
}

/** The furthest page the student may open: the first one still holding them. */
function furthestPage() {
  const blocked = state.questions.find(q => q.is_required && !done(q));
  return blocked ? blocked.page_number : state.totalPages;
}

// ─── Startup ───────────────────────────────────────────────────────────────────

async function init() {
  state.shareToken = window.location.pathname.split('/').filter(Boolean).pop();

  let shared;
  try {
    shared = await api('GET', `/api/documents/share/${encodeURIComponent(state.shareToken)}`);
  } catch (err) {
    return showError(err.status === 404
      ? 'This link does not match a document. It may have been replaced or removed; ask your instructor for the current link.'
      : 'The document could not be loaded. Check your connection and reload the page.');
  }

  try {
    state.pdf = await loadPdf(`/api/documents/share/${encodeURIComponent(state.shareToken)}/pdf`);
  } catch (err) {
    console.error(err);
    return showError('The PDF could not be opened. Reload the page to try again.');
  }
  state.totalPages = state.pdf.numPages;
  // A question placed past the last page could never be reached; leave it out
  // rather than block the student forever.
  state.questions = shared.questions.filter(q => q.page_number <= state.totalPages);
  state.layouts = shared.layouts || {};
  state.features = { tutor: Boolean(shared.document.tutor), leaderboard: Boolean(shared.document.leaderboard) };
  el.startTutor.classList.toggle('hidden', !state.features.tutor);

  document.title = shared.document.title;
  el.docTitle.textContent = shared.document.title;

  let resumed;
  try {
    resumed = await resumeSession();
  } catch {
    // Starting over here would silently abandon the student's saved answers.
    return showError('Your saved progress could not be loaded. Check your connection and reload the page.');
  }

  if (resumed) {
    enterReader();
  } else {
    el.startTitle.textContent = shared.document.title;
    el.startSummary.textContent = [
      plural(state.totalPages, 'page'),
      plural(state.questions.length, 'question'),
    ].join(' · ');
    show(el.startScreen);
    el.studentName.focus();
  }
}

async function resumeSession() {
  const stored = storage.get('session');
  if (!stored) return false;
  try {
    const progress = await api('GET', `/api/sessions/${encodeURIComponent(stored)}/progress`);
    state.sessionToken = stored;
    for (const a of progress.answers) state.answered.set(a.question_id, a);
    setScore(progress.score);
    return true;
  } catch (err) {
    if (err.status !== 404) throw err;
    storage.remove('session');
    return false;
  }
}

el.startForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  el.startError.classList.add('hidden');
  el.startBtn.disabled = true;
  try {
    const session = await api('POST', '/api/sessions', {
      share_token: state.shareToken,
      student_name: el.studentName.value,
    });
    state.sessionToken = session.session_token;
    storage.set('session', session.session_token);
    enterReader();
  } catch (err) {
    el.startError.textContent = err.message;
    el.startError.classList.remove('hidden');
    el.startBtn.disabled = false;
  }
});

function enterReader() {
  show(el.app);
  initTutor();
  initListen();
  const saved = parseInt(storage.get('page'), 10) || 1;
  goTo(saved);
  runPendingCheck(); // an understanding check left open before a reload
}

function show(screen) {
  for (const s of [el.loading, el.errorScreen, el.startScreen, el.app]) {
    s.classList.toggle('hidden', s !== screen);
  }
}

function showError(message) {
  el.errorMsg.textContent = message;
  show(el.errorScreen);
}

// ─── Pages ─────────────────────────────────────────────────────────────────────

function goTo(page) {
  state.page = Math.max(1, Math.min(page, furthestPage()));
  storage.set('page', String(state.page));
  el.canvas.setAttribute('aria-label', `Page ${state.page} of the document`);
  stopListening();
  el.askPop.classList.add('hidden');
  renderQuestions();
  updateChrome();
  drawPage();
  window.scrollTo(0, 0);
}

async function drawPage() {
  try {
    await renderStage(state.pdf, state.page);
  } catch (err) {
    console.error(err);
  }
  applyCut(); // the stage may have a new height
}

/**
 * Hides what comes after an unanswered required anchored question.
 *
 * On a single-column page that is everything below the anchor. On a
 * two-column page it follows the reading order: a question in the left column
 * hides the rest of that column and all of the right one; a question in the
 * right column leaves the left column readable and hides the right column
 * from the anchor down.
 */
function applyCut() {
  const { blocker } = pageView(state.page);
  const layout = state.layouts[state.page];
  const height = el.stage.offsetHeight;
  const pct = n => `${(n * 100).toFixed(3)}%`;

  let cutAt = null;  // fraction of the page height where the page ends, or null for the whole page
  let veilTop = null; // fraction where the cover over the right column starts, or null for none
  if (blocker) {
    // Leave a little room under the anchor so its last line is not shaved.
    const below = anchorBottom(blocker.anchor) + 0.012;
    const zone = layout ? blocker.zone : 'full';
    if (zone === 'left') {
      cutAt = below;
      veilTop = layout.top;
    } else if (zone === 'right') {
      cutAt = layout.bottom + 0.004; // whatever follows the columns waits too
      veilTop = below;
    } else {
      cutAt = below;
    }
  }

  const visible = cutAt === null ? height : Math.ceil(cutAt * height);
  const isCut = visible < height;
  el.frame.style.maxHeight = isCut ? `${visible}px` : '';
  el.frame.classList.toggle('is-cut', isCut);

  el.veil.classList.toggle('hidden', veilTop === null);
  if (veilTop !== null) Object.assign(el.veil.style, { left: pct(layout.split), top: pct(veilTop) });

  const held = isCut || veilTop !== null;
  el.cutHint.classList.toggle('hidden', !held);
  if (held) {
    const number = state.questions.indexOf(blocker) + 1;
    el.cutHint.textContent = `The page continues after you answer question ${number}.`;
    el.veil.textContent = `Continues after question ${number}`;
  }
}

el.prevButtons.forEach(b => b.addEventListener('click', () => goTo(state.page - 1)));
el.nextButtons.forEach(b => b.addEventListener('click', () => goTo(state.page + 1)));

document.addEventListener('keydown', (e) => {
  if (el.app.classList.contains('hidden')) return;
  if (e.target.closest('input, textarea, select, button') || !el.scoreModal.classList.contains('hidden')) return;
  if (e.key === 'ArrowLeft') goTo(state.page - 1);
  if (e.key === 'ArrowRight') goTo(state.page + 1);
});

onResizeEnd(() => {
  if (state.pdf && !el.app.classList.contains('hidden')) {
    drawPage();
  }
});

function updateChrome() {
  const blocking = blockingOn(state.page);
  const onLastPage = state.page >= state.totalPages;

  el.pageIndicator.textContent = `Page ${state.page} of ${state.totalPages}`;
  el.prevButtons.forEach(b => { b.disabled = state.page <= 1; });
  el.nextButtons.forEach(b => { b.disabled = onLastPage || blocking.length > 0; });

  // While part of the page is held back, the note under the page says what to do.
  const allShown = pageView(state.page).questions.length === questionsOn(state.page).length;
  el.gateHint.classList.toggle('hidden', blocking.length === 0 || !allShown);
  if (blocking.length > 0) {
    const what = blocking.length === 1 ? 'the required question' : `the ${blocking.length} required questions`;
    const checking = blocking.every(q => state.answered.has(q.id));
    el.gateHint.replaceChildren(icon('lock', 15), checking
      ? 'Finish the check with the tutor to continue.'
      : onLastPage ? `Answer ${what} above to finish.` : `Answer ${what} above to unlock the next page.`);
  }

  // Progress counts required questions; with none, it tracks pages read.
  const required = requiredQuestions();
  const finishedCount = required.filter(done).length;
  const fraction = required.length ? finishedCount / required.length : state.page / state.totalPages;
  el.progressText.textContent = required.length
    ? `${finishedCount} of ${plural(required.length, 'required question')} answered`
    : `Page ${state.page} of ${state.totalPages}`;
  el.progressBar.style.width = `${Math.round(fraction * 100)}%`;
  el.progressBar.parentElement.setAttribute('aria-valuenow', String(Math.round(fraction * 100)));

  const finished = onLastPage && finishedCount === required.length;
  el.complete.classList.toggle('hidden', !finished);
  if (finished) {
    el.completeSummary.textContent = completionSummary();
    el.completeStats.replaceChildren(...scoreStats());
    el.completeBadges.replaceChildren(...(state.score.badges.length ? badgeNodes(state.score.badges) : []));
  }
}

function completionSummary() {
  const graded = state.questions.filter(q => state.answered.get(q.id)?.is_correct != null);
  const correct = graded.filter(q => state.answered.get(q.id).is_correct).length;
  const skipped = state.questions.filter(q => !state.answered.has(q.id)).length;

  const parts = [];
  if (graded.length) {
    parts.push(`You answered ${correct} of ${plural(graded.length, 'multiple-choice question')} correctly.`);
  }
  if (skipped) {
    parts.push(`${plural(skipped, 'optional question')} left unanswered; you can go back to ${skipped === 1 ? 'it' : 'them'}.`);
  }
  parts.push('Your answers are saved. You can close this page.');
  return parts.join(' ');
}

// ─── Questions ─────────────────────────────────────────────────────────────────

function node(tag, className, text) {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (text !== undefined) n.textContent = text;
  return n;
}

function renderQuestions() {
  const { questions } = pageView(state.page);
  el.questions.replaceChildren(...questions.map(buildQuestionCard));

  drawAnchors(
    el.anchorLayer,
    questions.filter(q => q.anchor).map(q => ({
      id: q.id,
      label: String(state.questions.indexOf(q) + 1),
      anchor: q.anchor,
      className: done(q) ? 'is-done' : '',
    })),
    id => {
      const card = el.questions.querySelector(`[data-question-id="${id}"]`);
      if (card) flash(card);
    },
  );
  applyCut();
}

/** After an answer: show what it unlocked and bring the new part of the page into view. */
function revealAfterAnswer() {
  const before = el.frame.classList.contains('is-cut') ? el.frame.offsetHeight : null;
  renderQuestions();
  updateChrome();
  if (before !== null && el.frame.offsetHeight > before) {
    const top = el.frame.getBoundingClientRect().top + window.scrollY + before - 120;
    window.scrollTo({ top, behavior: 'smooth' });
  }
}

function buildQuestionCard(q) {
  const result = state.answered.get(q.id);
  const checking = result?.check_status === 'pending';
  const card = node('article', `card q-card${checking ? ' is-checking' : result ? ' is-answered' : ''}`);
  card.dataset.questionId = q.id;

  const head = node('header', 'q-head');
  const number = state.questions.indexOf(q) + 1;
  head.append(
    node('span', 'tag tag-accent', `Question ${number} of ${state.questions.length}`),
    node('span', q.is_required ? 'tag tag-warn' : 'tag', q.is_required ? 'Required' : 'Optional'),
  );
  if (q.ai_check && state.features.tutor) head.append(node('span', 'tag tag-ai', 'Tutor check'));
  if (checking) head.append(node('span', 'tag tag-ai', 'Checking'));
  else if (result) head.append(node('span', 'tag tag-good', 'Answered'));

  const text = node('p', 'q-text', q.question_text);
  text.id = `q-text-${q.id}`;
  card.append(head);
  if (q.anchor) {
    if (q.anchor.quote) card.append(node('p', 'q-quote', excerpt(q.anchor.quote, 160)));
    card.addEventListener('pointerenter', () => setActiveAnchor(el.anchorLayer, q.id));
    card.addEventListener('pointerleave', () => setActiveAnchor(el.anchorLayer, null));
    card.addEventListener('focusin', () => setActiveAnchor(el.anchorLayer, q.id));
  }
  card.append(text);

  const form = node('form', 'q-form');
  form.noValidate = true;
  card.append(form);

  if (q.question_type === 'multiple_choice') {
    const group = node('div', 'options');
    group.setAttribute('role', 'radiogroup');
    group.setAttribute('aria-labelledby', text.id);
    q.options.forEach((option, index) => {
      const label = node('label', 'option');
      const input = node('input');
      input.type = 'radio';
      input.name = `q-${q.id}`;
      input.value = String(index);
      if (result) {
        input.disabled = true;
        input.checked = result.answer === index;
        if (index === result.correct_answer) label.classList.add('is-correct');
        else if (result.answer === index) label.classList.add('is-wrong');
      }
      label.append(input, node('span', 'option-letter', String.fromCharCode(65 + index)), node('span', 'option-text', option));
      if (result && index === result.correct_answer) label.append(node('span', 'option-mark', 'Correct answer'));
      else if (result && result.answer === index) label.append(node('span', 'option-mark', 'Your answer'));
      group.append(label);
    });
    form.append(group);
  } else if (result) {
    form.append(node('p', 'field-label', 'Your answer'), node('p', 'q-given', result.answer));
  } else {
    const textarea = node('textarea');
    textarea.rows = 4;
    textarea.maxLength = 5000;
    textarea.placeholder = 'Write your answer';
    textarea.setAttribute('aria-labelledby', text.id);
    form.append(textarea);
  }

  if (checking) {
    const note = node('div', 'q-checking');
    const resume = node('button', 'btn btn-ai btn-sm', 'Continue with the tutor');
    resume.type = 'button';
    resume.prepend(icon('sparkles', 14));
    resume.addEventListener('click', runPendingCheck);
    note.append(node('span', null, 'The tutor is checking that you understand this before the reading continues.'), resume);
    form.append(note);
    return card;
  }
  if (result) {
    form.append(buildFeedback(q, result));
    return card;
  }

  const actions = node('div', 'q-actions');
  const submit = node('button', 'btn btn-primary', 'Submit answer');
  submit.type = 'submit';
  const error = node('span', 'q-error');
  error.setAttribute('role', 'alert');
  actions.append(submit, error);
  form.append(actions);

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    error.textContent = '';

    let answer;
    if (q.question_type === 'multiple_choice') {
      const chosen = form.querySelector('input:checked');
      if (!chosen) { error.textContent = 'Choose an answer first.'; return; }
      answer = Number(chosen.value);
    } else {
      answer = form.querySelector('textarea').value.trim();
      if (!answer) { error.textContent = 'Write an answer first.'; return; }
    }

    submit.disabled = true;
    try {
      const recorded = await api('POST', '/api/responses', {
        session_token: state.sessionToken,
        question_id: q.id,
        answer,
      });
      state.answered.set(q.id, recorded);
      setScore(recorded.score, true);
      revealAfterAnswer();
      if (recorded.check_status === 'pending') runPendingCheck();
    } catch (err) {
      submit.disabled = false;
      error.textContent = err.status === 404
        ? 'This question is no longer part of the document. Reload the page.'
        : 'Your answer was not saved. Check your connection and try again.';
    }
  });

  return card;
}

function buildFeedback(q, result) {
  if (q.question_type === 'multiple_choice') {
    const line = result.is_correct
      ? node('p', 'q-feedback good', 'Correct.')
      : node('p', 'q-feedback bad', 'Not quite. The correct answer is marked above.');
    line.prepend(icon(result.is_correct ? 'check' : 'x', 17));
    return line;
  }
  const wrap = node('div', 'q-feedback neutral');
  wrap.append(node('p', null, {
    understood: 'Answer submitted. The tutor confirmed you understood this.',
    moved_on: 'Answer submitted.',
  }[result.check_status] || 'Answer submitted.'));
  if (result.correct_answer) {
    wrap.append(node('p', 'field-label', 'Sample answer'), node('p', 'q-given', result.correct_answer));
  }
  return wrap;
}

// ─── Points, streaks, badges ───────────────────────────────────────────────────

let toastTimer;
function toast(message) {
  el.toast.textContent = message;
  el.toast.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.toast.classList.add('hidden'), 3200);
}

function replay(element, className) {
  element.classList.remove(className);
  void element.offsetWidth; // restart the animation
  element.classList.add(className);
}

/** Takes the score the server sent. With `announce`, what changed is celebrated. */
function setScore(score, announce = false) {
  if (!score) return;
  const before = state.score;
  state.score = score;

  el.points.textContent = String(score.points);
  el.streakChip.classList.toggle('hidden', score.streak < 2);
  el.streak.textContent = String(score.streak);

  if (!announce || !before) return;
  const gained = score.points - before.points;
  if (gained > 0) {
    el.gain.textContent = `+${gained}`;
    replay(el.gain, 'show');
    replay(el.scoreChip, 'bump');
  }
  if (score.streak > before.streak && score.streak >= 2) replay(el.streakChip, 'bump');
  const had = new Set(before.badges.map(b => b.id));
  const fresh = score.badges.filter(b => !had.has(b.id));
  if (fresh.length) toast(`Badge earned: ${fresh.map(b => b.name).join(', ')}`);
  if (score.finished && !before.finished) celebrate();
}

const miniStat = (value, label) => {
  const box = node('div', 'mini-stat');
  box.append(node('b', null, String(value)), node('span', null, label));
  return box;
};

function badgeNodes(badges) {
  if (!badges.length) return [node('p', 'badge-none', 'No badges yet. Your first answer earns one.')];
  return badges.map((b) => {
    const badge = node('span', 'badge');
    badge.title = b.description;
    const dot = node('span', 'badge-dot');
    dot.append(icon('award', 13));
    badge.append(dot, b.name);
    return badge;
  });
}

function scoreStats() {
  const graded = state.questions.filter(q => state.answered.get(q.id)?.is_correct != null);
  const correct = graded.filter(q => state.answered.get(q.id).is_correct).length;
  return [
    miniStat(state.score.points, 'points'),
    miniStat(graded.length ? `${correct}/${graded.length}` : '–', 'correct'),
    miniStat(state.score.best_streak, 'best streak'),
  ];
}

async function openScore() {
  el.scoreStats.replaceChildren(...scoreStats());
  el.scoreBadges.replaceChildren(...badgeNodes(state.score.badges));
  el.leaderboardWrap.classList.add('hidden');
  el.scoreModal.classList.remove('hidden');
  el.scoreClose.focus();
  if (!state.features.leaderboard) return;
  try {
    const board = await api('GET', `/api/sessions/${encodeURIComponent(state.sessionToken)}/leaderboard`);
    if (!board.enabled) return;
    el.leaderboard.replaceChildren(...board.rows.map((row) => {
      const li = node('li', row.you ? 'you' : null);
      li.append(node('span', 'rank', String(row.rank)), node('span', 'who', row.you ? `${row.name} (you)` : row.name), node('span', 'pts', String(row.points)));
      return li;
    }));
    el.leaderboardWrap.classList.remove('hidden');
  } catch { /* the rest of the panel still stands */ }
}

el.scoreChip.addEventListener('click', openScore);
el.scoreClose.addEventListener('click', () => el.scoreModal.classList.add('hidden'));
el.scoreModal.addEventListener('mousedown', (e) => { if (e.target === el.scoreModal) el.scoreModal.classList.add('hidden'); });

/** A short burst of confetti, once, when the last required question is done. */
function celebrate() {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const canvas = el.confetti;
  const ctx = canvas.getContext('2d');
  canvas.width = window.innerWidth;
  canvas.height = window.innerHeight;
  canvas.classList.remove('hidden');
  const colors = ['#4f46e5', '#7c3aed', '#f59e0b', '#10b981', '#ef4444', '#0ea5e9'];
  const bits = Array.from({ length: 140 }, () => ({
    x: canvas.width / 2 + (Math.random() - 0.5) * 200,
    y: canvas.height * 0.35,
    vx: (Math.random() - 0.5) * 16,
    vy: -Math.random() * 14 - 4,
    size: 5 + Math.random() * 6,
    spin: Math.random() * Math.PI,
    color: colors[Math.floor(Math.random() * colors.length)],
  }));
  const started = performance.now();
  const frame = (now) => {
    const age = now - started;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    for (const b of bits) {
      b.vy += 0.35;
      b.vx *= 0.99;
      b.x += b.vx;
      b.y += b.vy;
      b.spin += 0.2;
      ctx.save();
      ctx.globalAlpha = Math.max(0, 1 - age / 2600);
      ctx.translate(b.x, b.y);
      ctx.rotate(b.spin);
      ctx.fillStyle = b.color;
      ctx.fillRect(-b.size / 2, -b.size / 3, b.size, b.size * 0.66);
      ctx.restore();
    }
    if (age < 2600) requestAnimationFrame(frame);
    else canvas.classList.add('hidden');
  };
  requestAnimationFrame(frame);
}

// ─── Tutor ─────────────────────────────────────────────────────────────────────
// A chat panel beside the reading. It also runs understanding checks: after an
// open answer the instructor marked for checking, the reading stays held until
// the tutor is satisfied or the student has had a few tries.

const tutor = {
  loaded: false,
  busy: false,
  selection: '',   // passage the next message is about
  checkId: null,   // question whose understanding check is in progress
};

const tutorPath = suffix => `/api/tutor/${encodeURIComponent(state.sessionToken)}${suffix}`;
const pendingCheck = () => state.questions.find(q => state.answered.get(q.id)?.check_status === 'pending') || null;

/** Text with *emphasis* and **strong** turned into elements; everything else stays text. */
function richText(text) {
  return text.split(/(\*\*[^*\n]+\*\*|\*[^*\n]+\*)/).filter(Boolean).map((part) => {
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) return node('strong', null, part.slice(2, -2));
    if (part.startsWith('*') && part.endsWith('*') && part.length > 2) return node('em', null, part.slice(1, -1));
    return part;
  });
}

function scrollLog() {
  el.tutorLog.scrollTop = el.tutorLog.scrollHeight;
}

function buildQuiz(quiz) {
  const card = node('div', 'quiz');
  const label = node('div', 'quiz-label');
  label.append(icon('help', 13), 'Quick check');
  const options = node('div', 'quiz-options');
  const explain = node('p', 'quiz-explain hidden');

  const show = (q) => {
    [...options.children].forEach((button, index) => {
      button.disabled = true;
      if (index === q.correct_index) button.classList.add('is-correct');
      else if (index === q.answer) button.classList.add('is-wrong');
    });
    const right = q.answer === q.correct_index;
    explain.replaceChildren(node('b', right ? null : 'bad', right ? 'Correct. ' : 'Not quite. '), q.explanation || '');
    explain.classList.remove('hidden');
  };

  quiz.options.forEach((option, index) => {
    const button = node('button', 'quiz-option');
    button.type = 'button';
    button.append(node('span', 'option-letter', String.fromCharCode(65 + index)), node('span', null, option));
    button.addEventListener('click', async () => {
      [...options.children].forEach((b) => { b.disabled = true; });
      try {
        const out = await api('POST', tutorPath(`/quizzes/${quiz.id}`), { answer: index });
        show(out.quiz);
        setScore(out.score, true);
      } catch {
        [...options.children].forEach((b) => { b.disabled = false; });
        toast('That answer was not saved. Try again.');
      }
      scrollLog();
    });
    options.append(button);
  });

  card.append(label, node('p', 'quiz-question', quiz.question), options, explain);
  if (quiz.answer !== null && quiz.answer !== undefined) show(quiz);
  return card;
}

function appendMessage(m) {
  el.tutorLog.querySelector('.tutor-empty')?.remove();
  if (m.kind === 'event') {
    // Quick-check results are already shown on their card.
    if (!m.question_id) return;
    el.tutorLog.append(node('div', 'msg msg-event', 'You handed in your answer'));
  } else {
    const bubble = node('div', `msg msg-${m.role}`);
    bubble.append(...richText(m.text));
    el.tutorLog.append(bubble);
  }
  if (m.quiz) el.tutorLog.append(buildQuiz(m.quiz));
}

function renderTutorCheck() {
  const q = state.questions.find(x => x.id === tutor.checkId);
  el.tutorCheck.classList.toggle('hidden', !q);
  if (q) el.tutorCheck.textContent = `Checking your answer to question ${state.questions.indexOf(q) + 1}. The reading continues once this is settled.`;
  el.tutorInput.placeholder = q ? 'Reply to the tutor' : 'Ask about the reading';
  el.tutorSuggest.classList.toggle('hidden', Boolean(q));
}

async function loadTutor() {
  if (tutor.loaded) return;
  tutor.loaded = true;
  const empty = node('div', 'tutor-empty');
  const avatar = node('span', 'tutor-avatar');
  avatar.append(icon('sparkles', 24));
  empty.append(avatar, node('p', null, 'Ask me anything about this reading, select a passage on the page to ask about it, or have me quiz you.'));
  el.tutorLog.replaceChildren(empty);
  try {
    const thread = await api('GET', tutorPath(''));
    thread.messages.forEach(appendMessage);
    scrollLog();
    return thread;
  } catch {
    tutor.loaded = false;
    return null;
  }
}

async function openTutor() {
  if (!state.features.tutor) return;
  const wasHidden = el.tutor.classList.contains('hidden');
  el.tutor.classList.remove('hidden');
  document.body.classList.add('tutor-open');
  el.tutorBtn.setAttribute('aria-expanded', 'true');
  renderTutorCheck();
  const thread = await loadTutor();
  if (wasHidden) {
    drawPage(); // the reading column may have changed width
    el.tutorInput.focus({ preventScroll: true });
  }
  return thread;
}

function closeTutor() {
  el.tutor.classList.add('hidden');
  document.body.classList.remove('tutor-open');
  el.tutorBtn.setAttribute('aria-expanded', 'false');
  drawPage();
}

function setSelection(text) {
  tutor.selection = text;
  el.tutorSelection.classList.toggle('hidden', !text);
  el.tutorSelectionText.textContent = text;
}

/** Sends a turn to the tutor. With no text it starts the pending understanding check. */
async function sendTutor(text) {
  if (tutor.busy) return;
  tutor.busy = true;
  el.tutorSend.disabled = true;

  if (text) appendMessage({ role: 'user', kind: 'chat', text });
  else appendMessage({ role: 'user', kind: 'event', question_id: tutor.checkId });
  const waiting = node('div', 'msg msg-assistant');
  const dots = node('span', 'typing');
  dots.append(node('i'), node('i'), node('i'));
  waiting.append(dots);
  el.tutorLog.append(waiting);
  scrollLog();

  const selection = tutor.selection;
  setSelection('');
  try {
    const out = await api('POST', tutorPath('/messages'), {
      message: text,
      page_number: state.page,
      question_id: tutor.checkId,
      selection,
    });
    waiting.remove();
    if (out.message) appendMessage(out.message);
    setScore(out.score, true);
    if (out.check && out.check.status !== 'pending') settleCheck(out.check);
  } catch (err) {
    waiting.remove();
    el.tutorLog.append(node('div', 'msg msg-error', err.status === 429 || err.status === 403 ? err.message : 'The tutor could not reply just now. Try again in a moment.'));
  }
  tutor.busy = false;
  el.tutorSend.disabled = false;
  scrollLog();
}

/** An understanding check ended: record it, and let the reading continue. */
function settleCheck(check) {
  state.answered.set(check.question_id, check.answer);
  tutor.checkId = null;
  renderTutorCheck();
  el.tutorLog.append(node('div', 'msg msg-event',
    check.status === 'understood' ? 'Understanding confirmed. The reading continues.' : 'You can keep reading. Your answer is saved for your instructor.'));
  toast(check.status === 'understood' ? 'Understanding confirmed.' : 'You can keep reading.');
  revealAfterAnswer();
}

/** Opens the tutor on the understanding check that is waiting, starting it if it has not begun. */
async function runPendingCheck() {
  const q = pendingCheck();
  if (!q) return;
  if (!state.features.tutor) {
    // The tutor was switched off: the server lets the answer through on the next load.
    const progress = await api('GET', `/api/sessions/${encodeURIComponent(state.sessionToken)}/progress`);
    for (const a of progress.answers) state.answered.set(a.question_id, a);
    return revealAfterAnswer();
  }
  tutor.checkId = q.id;
  const firstLoad = !tutor.loaded;
  const thread = await openTutor();
  const begun = firstLoad && thread?.messages.some(m => m.question_id === q.id && m.role === 'assistant');
  if (!begun) sendTutor('');
}

function initTutor() {
  el.tutorBtn.classList.toggle('hidden', !state.features.tutor);
  el.tutorBtn.addEventListener('click', () => (el.tutor.classList.contains('hidden') ? openTutor() : closeTutor()));
  el.tutorClose.addEventListener('click', closeTutor);

  el.tutorForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const text = el.tutorInput.value.trim();
    if (!text || tutor.busy) return;
    el.tutorInput.value = '';
    el.tutorInput.style.height = '';
    sendTutor(text);
  });
  el.tutorInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      el.tutorForm.requestSubmit();
    }
  });
  el.tutorInput.addEventListener('input', () => {
    el.tutorInput.style.height = 'auto';
    el.tutorInput.style.height = `${Math.min(el.tutorInput.scrollHeight + 2, 128)}px`;
  });
  el.tutorSuggest.addEventListener('click', (e) => {
    const say = e.target.closest('.suggest')?.dataset.say;
    if (say) sendTutor(say);
  });
  el.tutorSelectionClear.addEventListener('click', () => setSelection(''));

  // Selecting text on the page offers to ask the tutor about it.
  if (!state.features.tutor) return;
  let settle;
  const offer = () => {
    const picked = el.app.classList.contains('hidden') ? null : selectionAnchor(el.stage);
    if (!picked?.quote) return el.askPop.classList.add('hidden');
    const last = picked.rects[picked.rects.length - 1];
    el.askPop.style.left = `${Math.min(85, Math.max(15, (last.x + last.w / 2) * 100))}%`;
    el.askPop.style.top = `${(last.y + last.h) * 100}%`;
    el.askPop.dataset.quote = picked.quote;
    el.askPop.classList.remove('hidden');
  };
  document.addEventListener('selectionchange', () => {
    clearTimeout(settle);
    settle = setTimeout(offer, 300);
  });
  el.askPop.addEventListener('mousedown', e => e.preventDefault()); // keep the text selected
  el.askBtn.addEventListener('click', async () => {
    const quote = el.askPop.dataset.quote || '';
    el.askPop.classList.add('hidden');
    window.getSelection()?.removeAllRanges();
    await openTutor();
    setSelection(quote.slice(0, 1500));
    el.tutorInput.focus();
  });
}

// ─── Listen ────────────────────────────────────────────────────────────────────
// Reads the part of the page the student can see, with the browser's own voice.

function stopListening() {
  if (!('speechSynthesis' in window)) return;
  window.speechSynthesis.cancel();
  el.listenBtn.setAttribute('aria-pressed', 'false');
  el.listenBtn.querySelector('span').textContent = 'Listen';
}

function initListen() {
  if (!('speechSynthesis' in window)) return;
  el.listenBtn.classList.remove('hidden');
  el.listenBtn.addEventListener('click', () => {
    if (el.listenBtn.getAttribute('aria-pressed') === 'true') return stopListening();

    const frame = el.frame.getBoundingClientRect();
    const veil = el.veil.classList.contains('hidden') ? null : el.veil.getBoundingClientRect();
    const text = [...el.stage.querySelectorAll('.textLayer span')].filter((span) => {
      const r = span.getBoundingClientRect();
      const x = r.left + r.width / 2;
      const y = r.top + r.height / 2;
      if (y > frame.bottom) return false; // held back
      return !(veil && x > veil.left && y > veil.top);
    }).map(span => span.textContent).join(' ').replace(/\s+/g, ' ').trim();
    if (!text) return toast('There is no text to read on this page.');

    const speech = new SpeechSynthesisUtterance(text);
    speech.lang = document.documentElement.lang || 'en';
    speech.onend = speech.onerror = stopListening;
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(speech);
    el.listenBtn.setAttribute('aria-pressed', 'true');
    el.listenBtn.querySelector('span').textContent = 'Stop';
  });
  window.addEventListener('pagehide', stopListening);
}

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!el.scoreModal.classList.contains('hidden')) el.scoreModal.classList.add('hidden');
});

hydrateIcons();
init();
