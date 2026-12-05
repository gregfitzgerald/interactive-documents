// Educator app: sign in, manage documents, place questions on pages, share,
// and read the analytics.
//
// Screens are addressed by the URL hash so reload and the back button work:
//   #/                       document list
//   #/doc/:id                editor
//   #/doc/:id/analytics      analytics

import { loadPdf, createPageRenderer, onResizeEnd } from '/shared/pdf.js';
import { drawAnchors, setActiveAnchor, selectionAnchor, clampRect, flash, excerpt } from '/shared/anchors.js';
import { icon, hydrateIcons } from '/shared/icons.js';

const LS_TOKEN = 'idoc_educator_jwt';
const LS_EMAIL = 'idoc_educator_email';
const MAX_OPTIONS = 10;

const $ = id => document.getElementById(id);

const state = {
  token: localStorage.getItem(LS_TOKEN),
  email: localStorage.getItem(LS_EMAIL),
  doc: null,         // document open in the editor
  questions: [],     // its questions, in reading order, as the server sends them
  layouts: {},       // page number -> { split, top, bottom } for two-column pages
  pdf: null,
  page: 1,
  totalPages: 0,
  editingId: null,   // question open in the dialog, or null for a new one
  dialogAnchor: null, // anchor of the question in the dialog
  tool: 'text',      // what dragging on the page does: 'text' selects, 'box' draws
  pending: null,     // anchor just selected or drawn, not yet attached to a question
  reanchorId: null,  // question waiting to be placed by the next selection or box
  analyticsId: null,
  ai: { enabled: false }, // whether the server can reach the model
};

const stage = $('editor-stage');
const renderCanvas = createPageRenderer(stage);

// ─── Small helpers ─────────────────────────────────────────────────────────────

/** Builds a DOM node. Text is always inserted as text, never as HTML. */
function h(tag, props = {}, ...children) {
  const n = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (key === 'class') n.className = value;
    else if (key.startsWith('on')) n.addEventListener(key.slice(2), value);
    else n.setAttribute(key, value === true ? '' : value);
  }
  n.append(...children.flat().filter(c => c != null && c !== false));
  return n;
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const formatDate = iso => new Date(iso).toLocaleDateString(undefined, { dateStyle: 'medium' });
const formatDateTime = iso => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const typeLabel = type => (type === 'multiple_choice' ? 'Multiple choice' : 'Open response');
const shareUrl = token => `${location.origin}/view/${token}`;

function setError(el, message) {
  el.textContent = message || '';
  el.classList.toggle('hidden', !message);
}

let toastTimer;
function toast(message) {
  const el = $('toast');
  el.textContent = message;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 3000);
}

/** Disables a button and swaps its label while an async action runs. */
async function busy(button, label, action) {
  const original = [...button.childNodes]; // label and icon
  button.disabled = true;
  button.textContent = label;
  try {
    return await action();
  } finally {
    button.disabled = false;
    button.replaceChildren(...original);
  }
}

// ─── API ───────────────────────────────────────────────────────────────────────

async function api(method, path, body) {
  const isForm = body instanceof FormData;
  const headers = {};
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  if (body && !isForm) headers['Content-Type'] = 'application/json';

  const res = await fetch(path, {
    method,
    headers,
    body: body ? (isForm ? body : JSON.stringify(body)) : undefined,
  });
  const data = await res.json().catch(() => ({}));

  if (res.status === 401 && state.token) {
    signOut();
    throw new Error('Your session has expired. Please sign in again.');
  }
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

// ─── Dialogs ───────────────────────────────────────────────────────────────────

/**
 * In-page replacement for confirm() and prompt().
 * Resolves to null when cancelled; otherwise true, or the entered text when
 * `input` is given.
 */
function dialog({ title, message, confirmLabel, danger = false, input = null }) {
  const modal = $('dialog-modal');
  const field = $('dialog-input');
  const confirm = $('dialog-confirm');

  $('dialog-title').textContent = title;
  $('dialog-message').textContent = message || '';
  $('dialog-message').classList.toggle('hidden', !message);
  $('dialog-field').classList.toggle('hidden', !input);
  confirm.textContent = confirmLabel;
  confirm.className = danger ? 'btn btn-danger' : 'btn btn-primary';
  if (input) {
    $('dialog-input-label').textContent = input.label;
    field.value = input.value || '';
  }
  modal.classList.remove('hidden');
  (input ? field : confirm).focus();
  if (input) field.select();

  return new Promise(resolve => {
    const finish = (value) => {
      modal.classList.add('hidden');
      $('dialog-form').removeEventListener('submit', onSubmit);
      $('dialog-cancel').removeEventListener('click', onCancel);
      modal.removeEventListener('mousedown', onBackdrop);
      document.removeEventListener('keydown', onKey);
      resolve(value);
    };
    const onSubmit = (e) => {
      e.preventDefault();
      if (!input) return finish(true);
      const value = field.value.trim();
      if (value) finish(value);
    };
    const onCancel = () => finish(null);
    const onBackdrop = (e) => { if (e.target === modal) finish(null); };
    const onKey = (e) => { if (e.key === 'Escape') finish(null); };

    $('dialog-form').addEventListener('submit', onSubmit);
    $('dialog-cancel').addEventListener('click', onCancel);
    modal.addEventListener('mousedown', onBackdrop);
    document.addEventListener('keydown', onKey);
  });
}

// ─── Routing ───────────────────────────────────────────────────────────────────

function showView(name) {
  $('view-auth').classList.toggle('hidden', name !== 'auth');
  $('view-app').classList.toggle('hidden', name === 'auth');
  for (const view of ['docs', 'editor', 'analytics']) {
    $(`view-${view}`).classList.toggle('hidden', view !== name);
  }
}

function route() {
  if (!state.token) return showView('auth');

  $('nav-email').textContent = state.email || '';
  const match = location.hash.match(/^#\/doc\/(\d+)(\/analytics)?$/);
  if (!match) return openDocumentList();

  const id = Number(match[1]);
  if (match[2]) openAnalytics(id);
  else openEditor(id);
}

window.addEventListener('hashchange', route);

// ─── Auth ──────────────────────────────────────────────────────────────────────

function signIn({ token, educator }) {
  state.token = token;
  state.email = educator.email;
  localStorage.setItem(LS_TOKEN, token);
  localStorage.setItem(LS_EMAIL, educator.email);
  route();
}

function signOut() {
  state.token = null;
  state.email = null;
  state.doc = null;
  state.pdf = null;
  localStorage.removeItem(LS_TOKEN);
  localStorage.removeItem(LS_EMAIL);
  $('question-modal').classList.add('hidden');
  if (location.hash && location.hash !== '#/') location.hash = '#/';
  showView('auth');
}

function initAuth() {
  const forms = { login: $('form-login'), register: $('form-register') };

  document.querySelectorAll('.tab-btn').forEach(tab => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.tab-btn').forEach(t => {
        const active = t === tab;
        t.classList.toggle('active', active);
        t.setAttribute('aria-selected', String(active));
      });
      for (const [name, form] of Object.entries(forms)) {
        form.classList.toggle('hidden', name !== tab.dataset.tab);
      }
    });
  });

  const wire = (form, path, emailId, passwordId, errorId, busyLabel) => {
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      setError($(errorId), '');
      try {
        const data = await busy(form.querySelector('[type=submit]'), busyLabel, () =>
          api('POST', path, { email: $(emailId).value.trim(), password: $(passwordId).value }));
        form.reset();
        signIn(data);
      } catch (err) {
        setError($(errorId), err.message);
      }
    });
  };
  wire(forms.login, '/api/auth/login', 'login-email', 'login-password', 'login-error', 'Signing in...');
  wire(forms.register, '/api/auth/register', 'reg-email', 'reg-password', 'reg-error', 'Creating account...');

  $('btn-logout').addEventListener('click', signOut);
}

// ─── Document list ─────────────────────────────────────────────────────────────

async function openDocumentList() {
  showView('docs');
  document.title = 'Interactive Documents';
  const list = $('doc-list');
  if (!list.children.length) list.replaceChildren(h('p', { class: 'empty' }, 'Loading...'));

  let documents;
  try {
    documents = await api('GET', '/api/documents');
  } catch (err) {
    return list.replaceChildren(h('p', { class: 'empty' }, err.message));
  }

  if (documents.length === 0) {
    return list.replaceChildren(h('div', { class: 'card empty-state' },
      h('span', { class: 'empty-icon' }, icon('file', 24)),
      h('h3', {}, 'No documents yet'),
      h('p', {}, 'Upload a PDF, add questions to its pages, then share the link with your students.'),
      h('button', { class: 'btn btn-primary', onclick: () => $('btn-show-upload').click() }, icon('upload'), 'Upload your first PDF'),
    ));
  }

  list.replaceChildren(...documents.map(doc =>
    h('article', { class: 'card doc-item' },
      h('div', { class: 'doc-top' },
        h('span', { class: 'doc-icon' }, icon('file', 20)),
        h('div', { class: 'doc-info' },
          h('a', { class: 'doc-title', href: `#/doc/${doc.id}` }, doc.title),
          h('p', { class: 'doc-meta' }, `Uploaded ${formatDate(doc.created_at)}`),
        ),
      ),
      h('div', { class: 'doc-stats' },
        h('div', { class: 'doc-stat' }, h('b', {}, String(doc.question_count)), h('span', {}, doc.question_count === 1 ? 'question' : 'questions')),
        h('div', { class: 'doc-stat' }, h('b', {}, String(doc.session_count)), h('span', {}, doc.session_count === 1 ? 'student' : 'students')),
        doc.tutor && h('div', { class: 'doc-stat' }, h('b', {}, icon('sparkles', 18)), h('span', {}, 'tutor on')),
      ),
      h('div', { class: 'doc-actions' },
        h('a', { class: 'btn btn-sm', href: `#/doc/${doc.id}` }, icon('pencil', 14), 'Edit'),
        h('a', { class: 'btn btn-sm', href: `#/doc/${doc.id}/analytics` }, icon('chart', 14), 'Analytics'),
        h('span', { class: 'spacer' }),
        h('button', { class: 'btn btn-sm btn-ghost btn-danger', 'aria-label': `Delete ${doc.title}`, title: 'Delete', onclick: () => deleteDocument(doc) }, icon('trash', 14)),
      ),
    )
  ));
}

async function deleteDocument(doc) {
  const responses = doc.session_count
    ? ` ${plural(doc.session_count, 'student')} started it; their answers will be deleted too.`
    : '';
  const ok = await dialog({
    title: `Delete "${doc.title}"?`,
    message: `The PDF and its questions will be removed and the share link will stop working.${responses} This cannot be undone.`,
    confirmLabel: 'Delete document',
    danger: true,
  });
  if (!ok) return;

  try {
    await api('DELETE', `/api/documents/${doc.id}`);
    if (state.doc?.id === doc.id) state.doc = null;
    toast('Document deleted.');
    openDocumentList();
  } catch (err) {
    toast(err.message);
  }
}

function initDocumentList() {
  const form = $('form-upload');
  const file = $('upload-file');
  const title = $('upload-title');

  const close = () => {
    form.classList.add('hidden');
    form.reset();
    setError($('upload-error'), '');
  };

  $('btn-show-upload').addEventListener('click', () => {
    form.classList.toggle('hidden');
    if (!form.classList.contains('hidden')) file.focus();
  });
  $('btn-upload-cancel').addEventListener('click', close);

  // Suggest a title from the file name.
  file.addEventListener('change', () => {
    if (!title.value.trim() && file.files[0]) {
      title.value = file.files[0].name.replace(/\.pdf$/i, '').replace(/[_-]+/g, ' ').trim().slice(0, 200);
    }
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    setError($('upload-error'), '');

    const body = new FormData();
    body.append('title', title.value.trim());
    body.append('pdf', file.files[0]);

    try {
      const doc = await busy($('btn-upload-submit'), 'Uploading...', () => api('POST', '/api/documents', body));
      close();
      location.hash = `#/doc/${doc.id}`;
    } catch (err) {
      setError($('upload-error'), err.message);
    }
  });
}

// ─── Editor ────────────────────────────────────────────────────────────────────

async function openEditor(id) {
  showView('editor');
  if (state.doc?.id === id && state.pdf) {
    // Returning from analytics: the document is already loaded.
    try {
      await refreshQuestions();
      renderCanvas(state.pdf, state.page).catch(console.error);
    } catch (err) {
      toast(err.message);
      location.hash = '#/';
    }
    return;
  }

  state.doc = null;
  state.pdf = null;
  $('editor-doc-title').textContent = 'Loading...';
  $('share-panel').classList.add('hidden');
  $('btn-share').setAttribute('aria-expanded', 'false');

  try {
    const data = await api('GET', `/api/documents/${id}`);
    const pdf = await loadPdf(`/api/documents/${id}/pdf`, { Authorization: `Bearer ${state.token}` });
    if (location.hash !== `#/doc/${id}`) return; // navigated away while loading

    state.doc = data.document;
    state.questions = data.questions;
    state.layouts = data.layouts;
    state.pdf = pdf;
    state.totalPages = pdf.numPages;
    state.page = 1;
  } catch (err) {
    toast(err.status === 404 ? 'That document no longer exists.' : `Could not open the document: ${err.message}`);
    location.hash = '#/';
    return;
  }

  renderDocumentHeader();
  goToPage(1);
}

function renderDocumentHeader() {
  document.title = `${state.doc.title} - Interactive Documents`;
  $('editor-doc-title').textContent = state.doc.title;
  $('link-preview').href = shareUrl(state.doc.share_token);
  $('link-analytics').href = `#/doc/${state.doc.id}/analytics`;
  $('share-url').value = shareUrl(state.doc.share_token);
  $('columns-mode').value = state.doc.columns;
  renderSettings();
}

async function refreshQuestions() {
  const data = await api('GET', `/api/documents/${state.doc.id}`);
  state.doc = data.document;
  state.questions = data.questions;
  state.layouts = data.layouts;
  renderDocumentHeader();
  renderQuestions();
}

function goToPage(page) {
  state.page = Math.max(1, Math.min(page, state.totalPages));
  $('page-indicator').textContent = `Page ${state.page} of ${state.totalPages}`;
  $('btn-prev').disabled = state.page <= 1;
  $('btn-next').disabled = state.page >= state.totalPages;
  window.getSelection()?.removeAllRanges();
  clearPending();
  renderCanvas(state.pdf, state.page).catch(console.error);
  renderQuestions();
}

const questionsOn = page => state.questions.filter(q => q.page_number === page);

function renderQuestions() {
  // Questions on the current page
  const here = questionsOn(state.page);
  $('page-questions-title').textContent = `Questions on page ${state.page}`;
  $('page-questions').replaceChildren(...(here.length
    ? here.map((q, index) => buildQuestionCard(q, index, here))
    : [h('p', { class: 'empty' }, 'No questions on this page.')]));

  drawAnchors(
    $('anchor-layer'),
    here.filter(q => q.anchor).map(q => ({ id: q.id, label: String(here.indexOf(q) + 1), anchor: q.anchor })),
    id => {
      const card = $('page-questions').querySelector(`[data-question-id="${id}"]`);
      if (card) flash(card);
    },
  );
  updateAnchorHint();

  // Show where a two-column page divides.
  const layout = state.layouts[state.page];
  const guide = $('column-guide');
  guide.classList.toggle('hidden', !layout);
  if (layout) {
    Object.assign(guide.style, { left: pct(layout.split), top: pct(layout.top), height: pct(layout.bottom - layout.top) });
  }

  // Outline of the whole document
  $('outline-title').textContent = `All questions (${state.questions.length})`;
  $('outline').replaceChildren(...(state.questions.length
    ? state.questions.map(q => {
      const missing = q.page_number > state.totalPages;
      return h('button', {
        class: `outline-item${q.page_number === state.page ? ' current' : ''}`,
        title: missing ? 'This page is not in the PDF. Edit the question to move it.' : null,
        onclick: () => (missing ? openQuestionDialog(q) : goToPage(q.page_number)),
      },
        h('span', { class: missing ? 'tag tag-warn' : 'tag' }, `p. ${q.page_number}`),
        h('span', { class: 'outline-text' }, q.question_text),
        !q.is_required && h('span', { class: 'outline-optional' }, 'optional'),
      );
    })
    : [h('p', { class: 'empty' }, 'Go to a page and choose "Add question" to place the first one.')]));
}

function buildQuestionCard(q, index, siblings) {
  const body = q.question_type === 'multiple_choice'
    ? h('ol', { class: 'q-options' }, q.options.map((option, i) =>
      h('li', { class: i === q.correct_answer ? 'correct' : null },
        option, i === q.correct_answer && h('span', { class: 'q-key' }, 'correct'))))
    : q.correct_answer && h('p', { class: 'q-model' }, h('span', { class: 'q-key' }, 'Sample answer'), ' ', q.correct_answer);

  // Anchored questions follow the page from top to bottom; only whole-page
  // questions, which come after them, have an order to arrange by hand.
  const loose = siblings.filter(x => !x.anchor);
  const looseIndex = loose.indexOf(q);

  return h('article', {
    class: 'q-card',
    'data-question-id': q.id,
    onpointerenter: () => setActiveAnchor($('anchor-layer'), q.id),
    onpointerleave: () => setActiveAnchor($('anchor-layer'), null),
  },
    h('div', { class: 'q-tags' },
      h('span', { class: q.anchor ? 'q-number' : 'q-number is-page', title: q.anchor ? 'Marked on the page with this number' : 'About the whole page' }, String(index + 1)),
      h('span', { class: 'tag tag-accent' }, typeLabel(q.question_type)),
      h('span', { class: q.is_required ? 'tag tag-warn' : 'tag' }, q.is_required ? 'Required' : 'Optional'),
      q.ai_check && h('span', { class: 'tag tag-ai', title: state.doc.tutor ? null : 'The AI tutor is off for this document, so this has no effect' }, 'Tutor check'),
      q.response_count > 0 && h('span', { class: 'tag tag-good' }, plural(q.response_count, 'response')),
    ),
    q.anchor?.quote && h('p', { class: 'q-quote' }, excerpt(q.anchor.quote)),
    h('p', { class: 'q-text' }, q.question_text),
    body,
    h('div', { class: 'q-actions' },
      !q.anchor && loose.length > 1 && h('button', { class: 'btn btn-sm', disabled: looseIndex === 0, 'aria-label': 'Move up', onclick: () => moveQuestion(loose, looseIndex, -1) }, 'Up'),
      !q.anchor && loose.length > 1 && h('button', { class: 'btn btn-sm', disabled: looseIndex === loose.length - 1, 'aria-label': 'Move down', onclick: () => moveQuestion(loose, looseIndex, 1) }, 'Down'),
      h('button', { class: 'btn btn-sm', onclick: () => startReanchor(q) }, q.anchor ? 'Move anchor' : 'Place on page'),
      h('span', { class: 'spacer' }),
      h('button', { class: 'btn btn-sm', onclick: () => openQuestionDialog(q) }, icon('pencil', 13), 'Edit'),
      h('button', { class: 'btn btn-sm btn-ghost btn-danger', 'aria-label': 'Delete question', title: 'Delete', onclick: () => deleteQuestion(q) }, icon('trash', 14)),
    ),
  );
}

/** Swaps a question with its neighbor, then renumbers the page 1..n. */
async function moveQuestion(siblings, index, direction) {
  const order = [...siblings];
  [order[index], order[index + direction]] = [order[index + direction], order[index]];

  try {
    await Promise.all(order.map((q, i) =>
      q.position === i + 1 ? null : api('PUT', `/api/questions/${q.id}`, { position: i + 1 })));
    await refreshQuestions();
  } catch (err) {
    toast(err.message);
  }
}

async function deleteQuestion(q) {
  const ok = await dialog({
    title: 'Delete this question?',
    message: q.response_count
      ? `${plural(q.response_count, 'student')} already answered it. Those answers will be deleted too.`
      : 'This cannot be undone.',
    confirmLabel: 'Delete question',
    danger: true,
  });
  if (!ok) return;

  try {
    await api('DELETE', `/api/questions/${q.id}`);
    await refreshQuestions();
    toast('Question deleted.');
  } catch (err) {
    toast(err.message);
  }
}

// ─── Placing questions on the page ─────────────────────────────────────────────
// Selecting text or drawing a box produces a pending anchor. It becomes a new
// question through the "Add question here" button, or the new place of an
// existing question when one is waiting to be placed.

const pct = n => `${(n * 100).toFixed(3)}%`;

function setTool(tool) {
  state.tool = tool;
  for (const name of ['text', 'box']) {
    $(`tool-${name}`).classList.toggle('active', name === tool);
    $(`tool-${name}`).setAttribute('aria-pressed', String(name === tool));
  }
  stage.classList.toggle('tool-box', tool === 'box');
  window.getSelection()?.removeAllRanges();
  clearPending();
  updateAnchorHint();
}

function updateAnchorHint() {
  const waiting = state.questions.find(q => q.id === state.reanchorId);
  const how = state.tool === 'text' ? 'Select a passage on the page' : 'Drag a box on the page';
  $('anchor-hint').textContent = waiting
    ? `${how} to place "${excerpt(waiting.question_text, 50)}".`
    : `${how}, then add a question about it.`;
  document.querySelector('.anchor-bar').classList.toggle('is-reanchor', Boolean(waiting));
  $('btn-cancel-reanchor').classList.toggle('hidden', !waiting);
}

function clearPending() {
  state.pending = null;
  $('anchor-pop').classList.add('hidden');
  $('draw-rect').classList.add('hidden');
}

function setPending(anchor) {
  state.pending = anchor;
  if (state.reanchorId) return placeWaitingQuestion(anchor);

  const last = anchor.rects[anchor.rects.length - 1];
  const pop = $('anchor-pop');
  pop.style.left = pct(Math.min(0.85, Math.max(0.15, last.x + last.w / 2)));
  pop.style.top = pct(last.y + last.h);
  pop.classList.remove('hidden');
}

function startReanchor(q) {
  state.reanchorId = q.id;
  window.getSelection()?.removeAllRanges();
  clearPending();
  updateAnchorHint();
  flash(document.querySelector('.anchor-bar'));
}

function cancelReanchor() {
  state.reanchorId = null;
  updateAnchorHint();
}

async function placeWaitingQuestion(anchor) {
  const id = state.reanchorId;
  state.reanchorId = null;
  try {
    await api('PUT', `/api/questions/${id}`, { anchor, page_number: state.page });
    toast('Question placed.');
  } catch (err) {
    toast(err.message);
  }
  window.getSelection()?.removeAllRanges();
  clearPending();
  await refreshQuestions().catch(err => toast(err.message));
}

function initAnchorTools() {
  $('tool-text').addEventListener('click', () => setTool('text'));
  $('tool-box').addEventListener('click', () => setTool('box'));
  $('btn-cancel-reanchor').addEventListener('click', cancelReanchor);
  $('columns-mode').addEventListener('change', async (e) => {
    try {
      await api('PUT', `/api/documents/${state.doc.id}`, { columns: e.target.value });
      await refreshQuestions();
    } catch (err) {
      toast(err.message);
      e.target.value = state.doc.columns;
    }
  });

  const pop = $('anchor-pop');
  pop.addEventListener('pointerdown', e => e.stopPropagation());
  pop.addEventListener('mousedown', e => e.preventDefault()); // keep the text selected
  $('btn-anchor-add').addEventListener('click', () => openQuestionDialog(null, state.pending));

  const editorActive = () => !$('view-editor').classList.contains('hidden')
    && $('question-modal').classList.contains('hidden')
    && $('dialog-modal').classList.contains('hidden');

  // Text: pick up the selection once the pointer is released (or, for touch
  // handles and the keyboard, once it has stopped changing).
  let pointerDown = false;
  let settle;
  const readSelection = () => {
    if (state.tool !== 'text' || pointerDown || !editorActive()) return;
    const anchor = selectionAnchor(stage);
    if (anchor) setPending(anchor);
    else if (state.pending?.quote) clearPending();
  };
  document.addEventListener('pointerdown', () => { pointerDown = true; });
  document.addEventListener('pointerup', () => { pointerDown = false; setTimeout(readSelection, 0); });
  document.addEventListener('selectionchange', () => {
    clearTimeout(settle);
    settle = setTimeout(readSelection, 350);
  });

  // Box: drag out a rectangle.
  const box = $('draw-rect');
  let origin = null;
  const pointAt = (e) => {
    const r = stage.getBoundingClientRect();
    return {
      x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)),
      y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)),
    };
  };
  const rectTo = (p) => ({
    x: Math.min(origin.x, p.x), y: Math.min(origin.y, p.y),
    w: Math.abs(p.x - origin.x), h: Math.abs(p.y - origin.y),
  });

  stage.addEventListener('pointerdown', (e) => {
    if (state.tool !== 'box' || e.button !== 0 || e.target.closest('.anchor-badge')) return;
    e.preventDefault();
    clearPending();
    origin = pointAt(e);
    stage.setPointerCapture(e.pointerId);
  });
  stage.addEventListener('pointermove', (e) => {
    if (!origin) return;
    const r = rectTo(pointAt(e));
    Object.assign(box.style, { left: pct(r.x), top: pct(r.y), width: pct(r.w), height: pct(r.h) });
    box.classList.remove('hidden');
  });
  const finish = (e) => {
    if (!origin) return;
    const r = clampRect(rectTo(pointAt(e)));
    origin = null;
    // A click or a sliver is not a region.
    if (r && r.w > 0.015 && r.h > 0.01) setPending({ rects: [r] });
    else clearPending();
  };
  stage.addEventListener('pointerup', finish);
  stage.addEventListener('pointercancel', () => { origin = null; clearPending(); });

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !editorActive()) return;
    if (state.reanchorId) cancelReanchor();
    window.getSelection()?.removeAllRanges();
    clearPending();
  });
}

function initEditor() {
  $('btn-prev').addEventListener('click', () => goToPage(state.page - 1));
  $('btn-next').addEventListener('click', () => goToPage(state.page + 1));
  $('btn-add-question').addEventListener('click', () => openQuestionDialog(null, state.pending));
  initAnchorTools();

  onResizeEnd(() => {
    if (state.pdf && !$('view-editor').classList.contains('hidden')) {
      renderCanvas(state.pdf, state.page).catch(console.error);
    }
  });

  $('btn-rename').addEventListener('click', async () => {
    const title = await dialog({
      title: 'Rename document',
      confirmLabel: 'Save',
      input: { label: 'Title', value: state.doc.title },
    });
    if (!title || title === state.doc.title) return;
    try {
      state.doc = await api('PUT', `/api/documents/${state.doc.id}`, { title });
      renderDocumentHeader();
    } catch (err) {
      toast(err.message);
    }
  });

  // Share panel
  $('btn-share').addEventListener('click', () => {
    const open = $('share-panel').classList.toggle('hidden') === false;
    $('btn-share').setAttribute('aria-expanded', String(open));
    if (open) $('share-url').select();
  });

  $('btn-copy-share').addEventListener('click', async () => {
    const input = $('share-url');
    try {
      await navigator.clipboard.writeText(input.value);
    } catch {
      input.select();
      document.execCommand('copy'); // clipboard API needs HTTPS or localhost
    }
    toast('Link copied.');
  });

  $('btn-new-share').addEventListener('click', async () => {
    const ok = await dialog({
      title: 'Replace the share link?',
      message: 'The current link stops working immediately. Answers already recorded are kept, but students need the new link to continue.',
      confirmLabel: 'Replace link',
      danger: true,
    });
    if (!ok) return;
    try {
      const { share_token } = await api('POST', `/api/documents/${state.doc.id}/share`);
      state.doc.share_token = share_token;
      renderDocumentHeader();
      toast('New link created.');
    } catch (err) {
      toast(err.message);
    }
  });
}

// ─── Question dialog ───────────────────────────────────────────────────────────

function addOptionRow(value = '', correct = false) {
  const list = $('options-list');
  if (list.children.length >= MAX_OPTIONS) return;

  const row = h('div', { class: 'option-row' },
    h('input', { type: 'radio', name: 'q-correct', checked: correct, 'aria-label': 'Correct answer' }),
    h('input', { type: 'text', class: 'option-input', maxlength: 500, placeholder: `Choice ${list.children.length + 1}`, value }),
    h('button', {
      type: 'button',
      class: 'btn btn-sm option-remove',
      'aria-label': 'Remove choice',
      onclick: () => { row.remove(); syncOptionControls(); },
    }, 'Remove'),
  );
  list.append(row);
  syncOptionControls();
  return row;
}

function syncOptionControls() {
  const rows = [...$('options-list').children];
  rows.forEach(row => { row.querySelector('.option-remove').disabled = rows.length <= 2; });
  $('btn-add-option').disabled = rows.length >= MAX_OPTIONS;
}

function syncQuestionType() {
  const mc = $('q-type').value === 'multiple_choice';
  $('mc-section').classList.toggle('hidden', !mc);
  $('open-section').classList.toggle('hidden', mc);
}

function renderDialogAnchor() {
  const anchor = state.dialogAnchor;
  $('q-anchor-text').textContent = !anchor
    ? 'Not placed on the page: this question is about the whole page.'
    : anchor.quote
      ? `About the passage: "${excerpt(anchor.quote, 140)}"`
      : 'About a boxed area of the page.';
  $('btn-q-anchor-remove').classList.toggle('hidden', !anchor);
  // A placed question lives on the page its anchor is on.
  $('q-page').disabled = Boolean(anchor);
}

/** @param q question to edit, or null for a new one placed at `anchor` (optional). */
function openQuestionDialog(q, anchor = null) {
  state.editingId = q ? q.id : null;
  state.dialogAnchor = q ? q.anchor : anchor;
  $('form-question').reset();
  $('options-list').replaceChildren();
  setError($('q-error'), '');

  $('question-modal-title').textContent = q ? 'Edit question' : 'Add question';
  $('q-page').max = state.totalPages;
  $('q-page').value = q ? q.page_number : state.page;
  $('q-type').value = q ? q.question_type : 'multiple_choice';
  $('q-text').value = q ? q.question_text : '';
  $('q-required').checked = q ? q.is_required : true;
  $('q-model').value = q && q.question_type === 'open_text' ? (q.correct_answer || '') : '';
  $('q-ai-check').checked = Boolean(q?.ai_check);

  if (q && q.question_type === 'multiple_choice') {
    q.options.forEach((option, i) => addOptionRow(option, i === q.correct_answer));
  } else {
    addOptionRow();
    addOptionRow();
  }
  syncQuestionType();
  renderDialogAnchor();

  const warning = $('q-warning');
  warning.classList.toggle('hidden', !(q && q.response_count > 0));
  if (q && q.response_count > 0) {
    warning.textContent = `${plural(q.response_count, 'student')} already answered this question. Changing which choice is correct regrades their answers. Reordering or removing choices makes their recorded answers point at the wrong choice, and changing the type discards them.`;
  }

  $('question-modal').classList.remove('hidden');
  $('q-text').focus();
}

function closeQuestionDialog() {
  $('question-modal').classList.add('hidden');
  state.editingId = null;
}

/** Reads the dialog into an API payload; throws with a message for the user. */
function readQuestionDialog() {
  const payload = {
    question_type: $('q-type').value,
    question_text: $('q-text').value.trim(),
    page_number: Number($('q-page').value),
    is_required: $('q-required').checked,
    anchor: state.dialogAnchor,
  };

  if (!payload.question_text) throw new Error('Write the question.');
  if (!Number.isInteger(payload.page_number) || payload.page_number < 1 || payload.page_number > state.totalPages) {
    throw new Error(`Page must be between 1 and ${state.totalPages}.`);
  }

  if (payload.question_type === 'multiple_choice') {
    // Blank rows are dropped, so the correct index is counted over kept rows.
    payload.options = [];
    payload.correct_answer = null;
    for (const row of $('options-list').children) {
      const text = row.querySelector('.option-input').value.trim();
      const correct = row.querySelector('input[type=radio]').checked;
      if (!text) {
        if (correct) throw new Error('The choice marked correct is blank.');
        continue;
      }
      if (correct) payload.correct_answer = payload.options.length;
      payload.options.push(text);
    }
    if (payload.options.length < 2) throw new Error('Add at least two choices.');
    if (new Set(payload.options).size !== payload.options.length) throw new Error('Two choices are identical.');
    if (payload.correct_answer === null) throw new Error('Select which choice is correct.');
  } else {
    payload.correct_answer = $('q-model').value.trim();
    payload.ai_check = $('q-ai-check').checked;
  }
  return payload;
}

function initQuestionDialog() {
  const modal = $('question-modal');

  $('q-type').addEventListener('change', syncQuestionType);
  $('btn-q-anchor-remove').addEventListener('click', () => {
    state.dialogAnchor = null;
    renderDialogAnchor();
  });
  $('btn-add-option').addEventListener('click', () => addOptionRow()?.querySelector('.option-input').focus());
  modal.querySelectorAll('[data-close]').forEach(b => b.addEventListener('click', closeQuestionDialog));
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !modal.classList.contains('hidden') && $('dialog-modal').classList.contains('hidden')) {
      closeQuestionDialog();
    }
  });

  $('form-question').addEventListener('submit', async (e) => {
    e.preventDefault();
    setError($('q-error'), '');

    let payload;
    try {
      payload = readQuestionDialog();
    } catch (err) {
      return setError($('q-error'), err.message);
    }

    try {
      const editing = state.editingId;
      await busy($('btn-q-save'), 'Saving...', () => (editing
        ? api('PUT', `/api/questions/${editing}`, payload)
        : api('POST', `/api/documents/${state.doc.id}/questions`, payload)));
      closeQuestionDialog();
      window.getSelection()?.removeAllRanges();
      clearPending();
      await refreshQuestions();
      if (payload.page_number !== state.page) goToPage(payload.page_number);
      toast(editing ? 'Question updated.' : 'Question added.');
    } catch (err) {
      setError($('q-error'), err.message);
    }
  });
}

// ─── Analytics ─────────────────────────────────────────────────────────────────

async function openAnalytics(id) {
  showView('analytics');
  state.analyticsId = id;
  $('link-back-editor').href = `#/doc/${id}`;
  const body = $('analytics-body');
  body.replaceChildren(h('p', { class: 'empty' }, 'Loading...'));
  $('analytics-doc-title').textContent = 'Analytics';

  let data;
  try {
    data = await api('GET', `/api/documents/${id}/analytics`);
  } catch (err) {
    if (err.status === 404) {
      toast('That document no longer exists.');
      location.hash = '#/';
      return;
    }
    return body.replaceChildren(h('p', { class: 'empty' }, err.message));
  }
  if (state.analyticsId !== id) return;

  document.title = `Analytics: ${data.document_title} - Interactive Documents`;
  $('analytics-doc-title').textContent = `Analytics: ${data.document_title}`;
  $('analytics-doc-title').dataset.title = data.document_title;
  $('btn-insights').classList.toggle('hidden', !state.ai.enabled);
  body.replaceChildren(...buildAnalytics(data));
}

function buildAnalytics(data) {
  const stat = (name, value, label) => h('div', { class: 'card stat-card' },
    h('span', { class: 'stat-icon' }, icon(name, 20)),
    h('div', {},
      h('div', { class: 'stat-value' }, String(value)),
      h('div', { class: 'stat-label' }, label)));
  const mc = data.questions.filter(q => q.question_type === 'multiple_choice');
  const mcAnswers = mc.reduce((sum, q) => sum + q.total_responses, 0);
  const mcCorrect = mc.reduce((sum, q) => sum + q.correct_count, 0);
  const sections = [
    h('div', { class: 'stats-row' },
      stat('users', data.total_sessions, 'Students started'),
      stat('check', `${data.completed_sessions}`, `Completed (${data.completion_rate}%)`),
      stat('award', mcAnswers ? `${Math.round((mcCorrect / mcAnswers) * 100)}%` : '–', 'Multiple choice correct'),
      stat('help', `${data.required_questions} / ${data.total_questions}`, 'Required / all questions'),
    ),
  ];

  if (data.total_sessions === 0) {
    sections.push(h('div', { class: 'card empty-state' },
      h('h3', {}, 'No students yet'),
      h('p', {}, 'Results appear here as soon as someone opens the share link and starts reading.')));
  }

  sections.push(
    h('h3', { class: 'section-heading' }, 'Questions'),
    ...(data.questions.length
      ? data.questions.map((q, i) => buildQuestionStats(q, i))
      : [h('p', { class: 'empty' }, 'This document has no questions yet.')]),
  );

  if (data.students.length) {
    sections.push(h('h3', { class: 'section-heading' }, 'Students'), buildStudentTable(data));
  }
  return sections;
}

function buildQuestionStats(q, index) {
  const head = h('div', { class: 'q-tags' },
    h('span', { class: 'tag' }, `Q${index + 1} · page ${q.page_number}`),
    h('span', { class: 'tag tag-accent' }, typeLabel(q.question_type)),
    h('span', { class: q.is_required ? 'tag tag-warn' : 'tag' }, q.is_required ? 'Required' : 'Optional'),
    q.ai_check && h('span', { class: 'tag tag-ai' }, 'Tutor check'),
  );
  let detail;
  if (q.question_type === 'multiple_choice') {
    detail = [
      h('p', { class: 'q-summary' },
        q.total_responses
          ? `${plural(q.total_responses, 'response')} · ${q.correct_pct}% correct`
          : 'No responses yet'),
      h('div', { class: 'dist' }, q.answer_distribution.map(d =>
        h('div', { class: `dist-row${d.is_correct ? ' correct' : ''}` },
          h('span', { class: 'dist-label' }, d.label, d.is_correct && h('span', { class: 'q-key' }, 'correct')),
          h('div', { class: 'dist-track' }, h('div', { class: 'dist-fill', style: `width:${d.pct}%` })),
          h('span', { class: 'dist-count' }, `${d.count} (${d.pct}%)`),
        ))),
    ];
  } else {
    detail = [
      h('p', { class: 'q-summary' }, q.total_responses ? plural(q.total_responses, 'response') : 'No responses yet'),
      q.model_answer && h('p', { class: 'q-model' }, h('span', { class: 'q-key' }, 'Sample answer'), ' ', q.model_answer),
      h('div', { class: 'open-answers' }, q.answers.map(a =>
        h('div', { class: 'open-answer' },
          h('span', { class: 'open-answer-who' }, a.student, checkTag(a.check_status)),
          h('p', {}, a.answer),
          a.check_note && h('p', { class: 'check-note' }, `Tutor: ${a.check_note}`)))),
    ];
  }

  return h('article', { class: 'card stat-question' }, head, h('p', { class: 'q-text' }, q.question_text), detail);
}

function checkTag(status) {
  if (!status) return null;
  const [cls, label] = {
    understood: ['tag tag-good', 'Understood'],
    moved_on: ['tag tag-warn', 'Not confirmed'],
    pending: ['tag tag-ai', 'Check in progress'],
  }[status] || ['tag', status];
  return h('span', { class: cls }, label);
}

function buildStudentTable(data) {
  const status = (s) => {
    if (s.completed) return h('span', { class: 'tag tag-good' }, 'Completed');
    if (s.answered > 0) return h('span', { class: 'tag tag-warn' }, 'In progress');
    return h('span', { class: 'tag' }, 'Not started');
  };

  const answerCell = (q, a) => {
    if (!a) return h('span', { class: 'muted' }, 'No answer');
    if (q.question_type !== 'multiple_choice') return [a.answer, ' ', checkTag(a.check_status)];
    const label = q.answer_distribution[a.answer]?.label ?? `Choice ${a.answer + 1}`;
    return [label, ' ', h('span', { class: a.is_correct ? 'tag tag-good' : 'tag tag-bad' }, a.is_correct ? 'Correct' : 'Incorrect')];
  };

  const rows = data.students.flatMap(s => {
    const detail = h('tr', { class: 'student-detail hidden' },
      h('td', { colspan: 8 },
        h('ol', { class: 'student-answers' }, data.questions.map(q =>
          h('li', {},
            h('span', { class: 'student-question' }, q.question_text),
            h('div', { class: 'student-answer' }, answerCell(q, s.answers[q.question_id])))))));

    const toggle = h('button', {
      class: 'btn btn-sm',
      'aria-expanded': 'false',
      onclick: () => {
        const open = detail.classList.toggle('hidden') === false;
        toggle.textContent = open ? 'Hide answers' : 'Show answers';
        toggle.setAttribute('aria-expanded', String(open));
      },
    }, 'Show answers');

    return [
      h('tr', {},
        h('td', { class: 'student-name' }, s.label),
        h('td', {}, status(s)),
        h('td', {}, `${s.answered_required} / ${data.required_questions}`),
        h('td', {}, s.mc_answered ? `${s.mc_correct} / ${s.mc_answered}` : '–'),
        h('td', {}, String(s.points)),
        h('td', {}, formatDateTime(s.started_at)),
        h('td', {}, formatDateTime(s.last_active)),
        h('td', { class: 'cell-action' }, data.questions.length > 0 && toggle),
      ),
      detail,
    ];
  });

  return h('div', { class: 'card table-wrap' },
    h('table', { class: 'student-table' },
      h('thead', {}, h('tr', {},
        ['Student', 'Status', 'Required answered', 'Multiple choice correct', 'Points', 'Started', 'Last active', '']
          .map(label => h('th', { scope: 'col' }, label)))),
      h('tbody', {}, rows)));
}

// ─── AI drafts ─────────────────────────────────────────────────────────────────
// The server drafts questions for the current page; nothing is saved until the
// educator picks which ones to keep.

const drafts = { list: [] };

function openDraftDialog() {
  $('draft-note').textContent = `Questions for page ${state.page}. Each draft is attached to the passage it asks about when that passage can be found on the page. Review them, keep the ones you want, and edit them afterward like any other question.`;
  $('draft-list').replaceChildren();
  setError($('draft-error'), '');
  $('btn-draft-add').classList.add('hidden');
  drafts.list = [];
  $('draft-modal').classList.remove('hidden');
  $('btn-draft-go').focus();
}

function closeDraftDialog() {
  $('draft-modal').classList.add('hidden');
}

function buildDraft(d, index) {
  const body = d.question_type === 'multiple_choice'
    ? h('ol', { class: 'q-options' }, d.options.map((option, i) =>
      h('li', { class: i === d.correct_answer ? 'correct' : null }, option, i === d.correct_answer && h('span', { class: 'q-key' }, 'correct'))))
    : d.correct_answer && h('p', { class: 'q-model' }, h('span', { class: 'q-key' }, 'Sample answer'), ' ', d.correct_answer);
  return h('label', { class: 'draft' },
    h('input', { type: 'checkbox', checked: true, 'data-index': index }),
    h('div', { class: 'draft-body' },
      h('div', { class: 'q-tags' },
        h('span', { class: 'tag tag-accent' }, typeLabel(d.question_type)),
        h('span', { class: 'tag' }, d.anchor ? 'On a passage' : 'Whole page')),
      d.anchor?.quote && h('p', { class: 'q-quote' }, excerpt(d.anchor.quote, 140)),
      h('p', { class: 'q-text' }, d.question_text),
      body));
}

async function generateDrafts() {
  setError($('draft-error'), '');
  const list = $('draft-list');
  const spinner = h('div', { class: 'spinner' });
  list.replaceChildren(h('div', { class: 'draft-loading' }, spinner, 'Reading the page and drafting questions. This can take a minute.'));
  $('btn-draft-add').classList.add('hidden');
  try {
    const out = await busy($('btn-draft-go'), 'Drafting...', () => api('POST', `/api/documents/${state.doc.id}/ai/questions`, {
      page_number: state.page,
      count: Number($('draft-count').value),
      kind: $('draft-kind').value,
    }));
    drafts.list = out.drafts;
    list.replaceChildren(...out.drafts.map(buildDraft));
    $('btn-draft-add').classList.remove('hidden');
  } catch (err) {
    list.replaceChildren();
    setError($('draft-error'), err.message);
  }
}

async function addDrafts() {
  const picked = [...$('draft-list').querySelectorAll('input:checked')].map(input => drafts.list[Number(input.dataset.index)]);
  if (!picked.length) return setError($('draft-error'), 'Select at least one question to add.');
  try {
    await busy($('btn-draft-add'), 'Adding...', () => api('POST', `/api/documents/${state.doc.id}/questions/import`, { questions: picked }));
    closeDraftDialog();
    await refreshQuestions();
    toast(`${plural(picked.length, 'question')} added.`);
  } catch (err) {
    setError($('draft-error'), err.message);
  }
}

function initDrafts() {
  $('btn-draft').addEventListener('click', openDraftDialog);
  $('btn-draft-go').addEventListener('click', generateDrafts);
  $('btn-draft-add').addEventListener('click', addDrafts);
  $('draft-close').addEventListener('click', closeDraftDialog);
  $('draft-cancel').addEventListener('click', closeDraftDialog);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('draft-modal').classList.contains('hidden')) closeDraftDialog();
  });
}

// ─── Settings ──────────────────────────────────────────────────────────────────

function renderSettings() {
  $('set-tutor').checked = state.doc.tutor && state.ai.enabled;
  $('set-tutor').disabled = !state.ai.enabled;
  $('set-tutor-note').textContent = state.ai.enabled
    ? 'Students can ask about the reading and be quizzed. Open questions marked "tutor check" hold the reading until the tutor confirms understanding.'
    : 'Not available: the server has no Anthropic credentials. See the README to turn AI features on.';
  $('set-leaderboard').checked = state.doc.leaderboard;
  $('btn-draft').classList.toggle('hidden', !state.ai.enabled);
}

function initSettings() {
  for (const key of ['tutor', 'leaderboard']) {
    $(`set-${key}`).addEventListener('change', async (e) => {
      try {
        state.doc = await api('PUT', `/api/documents/${state.doc.id}`, { [key]: e.target.checked });
        toast(`${key === 'tutor' ? 'AI tutor' : 'Leaderboard'} ${e.target.checked ? 'on' : 'off'}.`);
      } catch (err) {
        toast(err.message);
      }
      renderSettings();
    });
  }
}

async function loadAiStatus() {
  try {
    state.ai = await api('GET', '/api/ai/status');
  } catch {
    state.ai = { enabled: false };
  }
}

// ─── Analytics tools ───────────────────────────────────────────────────────────

async function exportCsv() {
  try {
    const res = await fetch(`/api/documents/${state.analyticsId}/analytics/export.csv`, {
      headers: { Authorization: `Bearer ${state.token}` },
    });
    if (!res.ok) throw new Error(`Export failed (${res.status})`);
    const url = URL.createObjectURL(await res.blob());
    const name = ($('analytics-doc-title').dataset.title || 'results').replace(/[^\w\s-]+/g, '').trim().replace(/\s+/g, '-').slice(0, 80) || 'results';
    const link = h('a', { href: url, download: `${name}-results.csv` });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (err) {
    toast(err.message);
  }
}

async function showInsights() {
  const id = state.analyticsId;
  try {
    const out = await busy($('btn-insights'), 'Reading the answers...', () => api('POST', `/api/documents/${id}/ai/insights`));
    if (state.analyticsId !== id) return;
    $('analytics-body').querySelector('.insights')?.remove();
    const card = h('section', { class: 'card insights' },
      h('div', { class: 'insights-head' }, icon('sparkles', 14), 'AI summary of the class'),
      h('p', { class: 'insights-summary' }, out.summary),
      out.findings.length > 0 && [
        h('h4', {}, 'What stands out'),
        h('ul', {}, out.findings.map(f => h('li', {}, h('b', {}, f.title), ' ', f.detail))),
      ],
      out.suggestions.length > 0 && [
        h('h4', {}, 'Ideas for class'),
        h('ul', {}, out.suggestions.map(s => h('li', {}, s))),
      ],
    );
    $('analytics-body').prepend(card);
    card.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (err) {
    toast(err.message);
  }
}

function initAnalytics() {
  $('btn-refresh-analytics').addEventListener('click', () => openAnalytics(state.analyticsId));
  $('btn-export').addEventListener('click', exportCsv);
  $('btn-insights').addEventListener('click', showInsights);
}

// ─── Start ─────────────────────────────────────────────────────────────────────

hydrateIcons();
initAuth();
initDocumentList();
initEditor();
initQuestionDialog();
initDrafts();
initSettings();
initAnalytics();
loadAiStatus().then(route);
