// Student viewer. A student reads one page at a time; the questions attached to
// a page sit under it, and its required questions must be answered before the
// next page opens. A required question anchored to a spot on the page also
// holds back the rest of that page until it is answered.

import { loadPdf, createPageRenderer, onResizeEnd } from '/shared/pdf.js';
import { anchorBottom, drawAnchors, setActiveAnchor, flash, excerpt } from '/shared/anchors.js';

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
};

const state = {
  shareToken: null,
  sessionToken: null,
  questions: [],        // in reading order, as the server sends them
  layouts: {},          // page number -> { split, top, bottom } for two-column pages
  answered: new Map(),  // question id -> { answer, is_correct, correct_answer }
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

const questionsOn = page => state.questions.filter(q => q.page_number === page);
const blockingOn = page => questionsOn(page).filter(q => q.is_required && !state.answered.has(q.id));
const requiredQuestions = () => state.questions.filter(q => q.is_required);

/**
 * What the student may see on a page right now. While a required question
 * anchored on the page is unanswered (the `blocker`), the page is held back
 * after its anchor and the questions that come later in reading order wait.
 */
function pageView(page) {
  const all = questionsOn(page);
  const at = all.findIndex(q => q.anchor && q.is_required && !state.answered.has(q.id));
  if (at === -1) return { questions: all, blocker: null };
  return { questions: all.slice(0, at + 1), blocker: all[at] };
}

/** The furthest page the student may open: the first one still holding them. */
function furthestPage() {
  const blocked = state.questions.find(q => q.is_required && !state.answered.has(q.id));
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
  const saved = parseInt(storage.get('page'), 10) || 1;
  goTo(saved);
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
  if (e.target.closest('input, textarea, select, button')) return;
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
    el.gateHint.textContent = onLastPage
      ? `Answer ${what} above to finish.`
      : `Answer ${what} above to unlock the next page.`;
  }

  // Progress counts required questions; with none, it tracks pages read.
  const required = requiredQuestions();
  const done = required.filter(q => state.answered.has(q.id)).length;
  const fraction = required.length ? done / required.length : state.page / state.totalPages;
  el.progressText.textContent = required.length
    ? `${done} of ${plural(required.length, 'required question')} answered`
    : `Page ${state.page} of ${state.totalPages}`;
  el.progressBar.style.width = `${Math.round(fraction * 100)}%`;
  el.progressBar.parentElement.setAttribute('aria-valuenow', String(Math.round(fraction * 100)));

  const finished = onLastPage && done === required.length;
  el.complete.classList.toggle('hidden', !finished);
  if (finished) el.completeSummary.textContent = completionSummary();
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
      className: state.answered.has(q.id) ? 'is-done' : '',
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
  const card = node('article', 'card q-card');
  card.dataset.questionId = q.id;

  const head = node('header', 'q-head');
  const number = state.questions.indexOf(q) + 1;
  head.append(
    node('span', 'tag tag-accent', `Question ${number} of ${state.questions.length}`),
    node('span', q.is_required ? 'tag tag-warn' : 'tag', q.is_required ? 'Required' : 'Optional'),
  );
  if (result) head.append(node('span', 'tag tag-good', 'Answered'));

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
      label.append(input, node('span', 'option-text', option));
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
      revealAfterAnswer();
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
    return result.is_correct
      ? node('p', 'q-feedback good', 'Correct.')
      : node('p', 'q-feedback bad', 'Not quite. The correct answer is marked above.');
  }
  const wrap = node('div', 'q-feedback neutral');
  wrap.append(node('p', null, 'Answer submitted.'));
  if (result.correct_answer) {
    wrap.append(node('p', 'field-label', 'Sample answer'), node('p', 'q-given', result.correct_answer));
  }
  return wrap;
}

init();
