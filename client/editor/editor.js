// Educator app: sign in, manage documents, place questions on pages, share,
// and read the analytics.
//
// Screens are addressed by the URL hash so reload and the back button work:
//   #/                       document list
//   #/doc/:id                editor
//   #/doc/:id/analytics      analytics

import { loadPdf, createPageRenderer, onResizeEnd } from '/shared/pdf.js';

const LS_TOKEN = 'idoc_educator_jwt';
const LS_EMAIL = 'idoc_educator_email';
const MAX_OPTIONS = 10;

const $ = id => document.getElementById(id);

const state = {
  token: localStorage.getItem(LS_TOKEN),
  email: localStorage.getItem(LS_EMAIL),
  doc: null,         // document open in the editor
  questions: [],     // its questions, ordered by page then position
  pdf: null,
  page: 1,
  totalPages: 0,
  editingId: null,   // question open in the dialog, or null for a new one
  analyticsId: null,
};

const renderCanvas = createPageRenderer($('editor-canvas'));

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
  const original = button.textContent;
  button.disabled = true;
  button.textContent = label;
  try {
    return await action();
  } finally {
    button.disabled = false;
    button.textContent = original;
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
      h('h3', {}, 'No documents yet'),
      h('p', {}, 'Upload a PDF, add questions to its pages, then share the link with your students.'),
    ));
  }

  list.replaceChildren(...documents.map(doc =>
    h('article', { class: 'card doc-item' },
      h('div', { class: 'doc-info' },
        h('a', { class: 'doc-title', href: `#/doc/${doc.id}` }, doc.title),
        h('p', { class: 'doc-meta' }, [
          plural(doc.question_count, 'question'),
          `${plural(doc.session_count, 'student')} started`,
          `Uploaded ${formatDate(doc.created_at)}`,
        ].join(' · ')),
      ),
      h('div', { class: 'doc-actions' },
        h('a', { class: 'btn btn-sm', href: `#/doc/${doc.id}` }, 'Edit'),
        h('a', { class: 'btn btn-sm', href: `#/doc/${doc.id}/analytics` }, 'Analytics'),
        h('button', { class: 'btn btn-sm btn-danger', onclick: () => deleteDocument(doc) }, 'Delete'),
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
}

async function refreshQuestions() {
  const data = await api('GET', `/api/documents/${state.doc.id}`);
  state.doc = data.document;
  state.questions = data.questions;
  renderDocumentHeader();
  renderQuestions();
}

function goToPage(page) {
  state.page = Math.max(1, Math.min(page, state.totalPages));
  $('page-indicator').textContent = `Page ${state.page} of ${state.totalPages}`;
  $('btn-prev').disabled = state.page <= 1;
  $('btn-next').disabled = state.page >= state.totalPages;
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

  return h('article', { class: 'q-card' },
    h('div', { class: 'q-tags' },
      h('span', { class: 'tag tag-accent' }, typeLabel(q.question_type)),
      h('span', { class: q.is_required ? 'tag tag-warn' : 'tag' }, q.is_required ? 'Required' : 'Optional'),
      q.response_count > 0 && h('span', { class: 'tag tag-good' }, plural(q.response_count, 'response')),
    ),
    h('p', { class: 'q-text' }, q.question_text),
    body,
    h('div', { class: 'q-actions' },
      h('button', { class: 'btn btn-sm', disabled: index === 0, 'aria-label': 'Move up', onclick: () => moveQuestion(siblings, index, -1) }, 'Up'),
      h('button', { class: 'btn btn-sm', disabled: index === siblings.length - 1, 'aria-label': 'Move down', onclick: () => moveQuestion(siblings, index, 1) }, 'Down'),
      h('span', { class: 'spacer' }),
      h('button', { class: 'btn btn-sm', onclick: () => openQuestionDialog(q) }, 'Edit'),
      h('button', { class: 'btn btn-sm btn-danger', onclick: () => deleteQuestion(q) }, 'Delete'),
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

function initEditor() {
  $('btn-prev').addEventListener('click', () => goToPage(state.page - 1));
  $('btn-next').addEventListener('click', () => goToPage(state.page + 1));
  $('btn-add-question').addEventListener('click', () => openQuestionDialog(null));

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

function openQuestionDialog(q) {
  state.editingId = q ? q.id : null;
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

  if (q && q.question_type === 'multiple_choice') {
    q.options.forEach((option, i) => addOptionRow(option, i === q.correct_answer));
  } else {
    addOptionRow();
    addOptionRow();
  }
  syncQuestionType();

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
  }
  return payload;
}

function initQuestionDialog() {
  const modal = $('question-modal');

  $('q-type').addEventListener('change', syncQuestionType);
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
  body.replaceChildren(...buildAnalytics(data));
}

function buildAnalytics(data) {
  const stat = (value, label) => h('div', { class: 'card stat-card' },
    h('div', { class: 'stat-value' }, String(value)),
    h('div', { class: 'stat-label' }, label));

  const sections = [
    h('div', { class: 'stats-row' },
      stat(data.total_sessions, 'Students started'),
      stat(data.completed_sessions, 'Completed'),
      stat(`${data.completion_rate}%`, 'Completion rate'),
      stat(`${data.required_questions} / ${data.total_questions}`, 'Required / all questions'),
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
          h('span', { class: 'open-answer-who' }, a.student),
          h('p', {}, a.answer)))),
    ];
  }

  return h('article', { class: 'card stat-question' }, head, h('p', { class: 'q-text' }, q.question_text), detail);
}

function buildStudentTable(data) {
  const status = (s) => {
    if (s.completed) return h('span', { class: 'tag tag-good' }, 'Completed');
    if (s.answered > 0) return h('span', { class: 'tag tag-warn' }, 'In progress');
    return h('span', { class: 'tag' }, 'Not started');
  };

  const answerCell = (q, a) => {
    if (!a) return h('span', { class: 'muted' }, 'No answer');
    if (q.question_type !== 'multiple_choice') return a.answer;
    const label = q.answer_distribution[a.answer]?.label ?? `Choice ${a.answer + 1}`;
    return [label, ' ', h('span', { class: a.is_correct ? 'tag tag-good' : 'tag tag-bad' }, a.is_correct ? 'Correct' : 'Incorrect')];
  };

  const rows = data.students.flatMap(s => {
    const detail = h('tr', { class: 'student-detail hidden' },
      h('td', { colspan: 7 },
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
        ['Student', 'Status', 'Required answered', 'Multiple choice correct', 'Started', 'Last active', '']
          .map(label => h('th', { scope: 'col' }, label)))),
      h('tbody', {}, rows)));
}

function initAnalytics() {
  $('btn-refresh-analytics').addEventListener('click', () => openAnalytics(state.analyticsId));
}

// ─── Start ─────────────────────────────────────────────────────────────────────

initAuth();
initDocumentList();
initEditor();
initQuestionDialog();
initAnalytics();
route();
