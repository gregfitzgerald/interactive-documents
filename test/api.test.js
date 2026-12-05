// End-to-end API tests. Boots the real app against a throwaway database and
// upload folder, and talks to it over HTTP.
//
//   npm test

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'interactive-documents-test-'));
process.env.NODE_ENV = 'test';
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.UPLOAD_DIR = path.join(tmp, 'uploads');
process.env.JWT_SECRET = 'test-secret';
process.env.AUTH_RATE_LIMIT = '1000';
process.env.AI_DISABLED = '1'; // no real model in tests; individual tests install a stand-in

const app = require('../server/app');
const db = require('../server/db');
const ai = require('../server/ai');

const PDF_BYTES = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n');

let server;
let base;

before(async () => {
  server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise(resolve => server.close(resolve));
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

// ─── Helpers ───────────────────────────────────────────────────────────────────

async function call(method, url, { token, body, form } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(base + url, {
    method,
    headers,
    body: form || (body !== undefined ? JSON.stringify(body) : undefined),
  });
  const type = res.headers.get('content-type') || '';
  const data = type.includes('json') ? await res.json() : await res.arrayBuffer();
  return { status: res.status, data, headers: res.headers };
}

let educatorCount = 0;
async function newEducator() {
  const email = `teacher${++educatorCount}@example.edu`;
  const { status, data } = await call('POST', '/api/auth/register', { body: { email, password: 'correct horse' } });
  assert.equal(status, 201);
  return { email, token: data.token };
}

async function upload(token, title = 'Cell Biology', bytes = PDF_BYTES, type = 'application/pdf') {
  const form = new FormData();
  form.append('title', title);
  form.append('pdf', new Blob([bytes], { type }), 'reading.pdf');
  return call('POST', '/api/documents', { token, form });
}

const mcQuestion = (overrides = {}) => ({
  page_number: 1,
  question_type: 'multiple_choice',
  question_text: 'Which organelle makes ATP?',
  options: ['Nucleus', 'Mitochondrion', 'Ribosome'],
  correct_answer: 1,
  ...overrides,
});

async function startSession(share_token, student_name) {
  const { status, data } = await call('POST', '/api/sessions', { body: { share_token, student_name } });
  assert.equal(status, 201);
  return data.session_token;
}

const answer = (session_token, question_id, value) =>
  call('POST', '/api/responses', { body: { session_token, question_id, answer: value } });

// ─── Auth ──────────────────────────────────────────────────────────────────────

test('register, then sign in with the same credentials', async () => {
  const { email } = await newEducator();

  const login = await call('POST', '/api/auth/login', { body: { email: email.toUpperCase(), password: 'correct horse' } });
  assert.equal(login.status, 200);
  assert.ok(login.data.token);
  assert.equal(login.data.educator.email, email);
});

test('registration rejects duplicates, bad emails, and short passwords', async () => {
  const { email } = await newEducator();
  const attempt = body => call('POST', '/api/auth/register', { body });

  assert.equal((await attempt({ email, password: 'correct horse' })).status, 409);
  assert.equal((await attempt({ email: 'not-an-email', password: 'correct horse' })).status, 400);
  assert.equal((await attempt({ email: 'new@example.edu', password: 'short' })).status, 400);
});

test('sign-in fails the same way for a wrong password and an unknown account', async () => {
  const { email } = await newEducator();
  const wrong = await call('POST', '/api/auth/login', { body: { email, password: 'wrong password' } });
  const unknown = await call('POST', '/api/auth/login', { body: { email: 'nobody@example.edu', password: 'wrong password' } });

  assert.equal(wrong.status, 401);
  assert.equal(unknown.status, 401);
  assert.deepEqual(wrong.data, unknown.data);
});

test('educator routes require a valid token', async () => {
  assert.equal((await call('GET', '/api/documents')).status, 401);
  assert.equal((await call('GET', '/api/documents', { token: 'garbage' })).status, 401);
  assert.equal((await call('GET', '/api/documents/1/analytics')).status, 401);
  assert.equal((await call('POST', '/api/documents/1/questions', { body: mcQuestion() })).status, 401);
});

// ─── Documents ─────────────────────────────────────────────────────────────────

test('upload, list, rename, and fetch a document', async () => {
  const { token } = await newEducator();

  const created = await upload(token, '  Chapter 3  ');
  assert.equal(created.status, 201);
  assert.equal(created.data.title, 'Chapter 3');
  assert.match(created.data.share_token, /^[0-9a-f]{32}$/);
  assert.match(created.data.created_at, /^\d{4}-\d\d-\d\dT[\d:]+Z$/);
  assert.equal(created.data.filename, undefined, 'storage filename stays server-side');

  const list = await call('GET', '/api/documents', { token });
  assert.equal(list.data.length, 1);
  assert.equal(list.data[0].question_count, 0);
  assert.equal(list.data[0].session_count, 0);

  const renamed = await call('PUT', `/api/documents/${created.data.id}`, { token, body: { title: 'Chapter 4' } });
  assert.equal(renamed.data.title, 'Chapter 4');
  assert.equal((await call('PUT', `/api/documents/${created.data.id}`, { token, body: { title: ' ' } })).status, 400);

  const fetched = await call('GET', `/api/documents/${created.data.id}`, { token });
  assert.equal(fetched.data.document.title, 'Chapter 4');
  assert.deepEqual(fetched.data.questions, []);
});

test('upload rejects a missing title and files that are not PDFs', async () => {
  const { token } = await newEducator();

  assert.equal((await upload(token, '')).status, 400);
  const notPdf = await upload(token, 'Notes', Buffer.from('just some text'), 'application/pdf');
  assert.equal(notPdf.status, 400);

  assert.equal((await call('GET', '/api/documents', { token })).data.length, 0);
  assert.equal(fs.readdirSync(process.env.UPLOAD_DIR).length,
    db.prepare('SELECT COUNT(*) AS n FROM documents').get().n, 'rejected uploads leave no file behind');
});

test('the PDF is served to its owner and to holders of the share link only', async () => {
  const { token } = await newEducator();
  const other = await newEducator();
  const doc = (await upload(token)).data;

  const owner = await call('GET', `/api/documents/${doc.id}/pdf`, { token });
  assert.equal(owner.status, 200);
  assert.equal(owner.headers.get('content-type'), 'application/pdf');
  assert.deepEqual(Buffer.from(owner.data), PDF_BYTES);

  assert.equal((await call('GET', `/api/documents/${doc.id}/pdf`)).status, 401);
  assert.equal((await call('GET', `/api/documents/${doc.id}/pdf`, { token: other.token })).status, 404);

  const shared = await call('GET', `/api/documents/share/${doc.share_token}/pdf`);
  assert.equal(shared.status, 200);
  assert.deepEqual(Buffer.from(shared.data), PDF_BYTES);
  assert.equal((await call('GET', '/api/documents/share/not-a-token/pdf')).status, 404);
});

test("one educator cannot read or change another's documents and questions", async () => {
  const owner = await newEducator();
  const intruder = await newEducator();
  const doc = (await upload(owner.token)).data;
  const question = (await call('POST', `/api/documents/${doc.id}/questions`, { token: owner.token, body: mcQuestion() })).data;
  const as = (method, url, body) => call(method, url, { token: intruder.token, body });

  assert.equal((await as('GET', `/api/documents/${doc.id}`)).status, 404);
  assert.equal((await as('PUT', `/api/documents/${doc.id}`, { title: 'Mine now' })).status, 404);
  assert.equal((await as('DELETE', `/api/documents/${doc.id}`)).status, 404);
  assert.equal((await as('GET', `/api/documents/${doc.id}/analytics`)).status, 404);
  assert.equal((await as('POST', `/api/documents/${doc.id}/share`)).status, 404);
  assert.equal((await as('POST', `/api/documents/${doc.id}/questions`, mcQuestion())).status, 404);
  assert.equal((await as('PUT', `/api/questions/${question.id}`, { question_text: 'Hacked' })).status, 404);
  assert.equal((await as('DELETE', `/api/questions/${question.id}`)).status, 404);
  assert.equal((await as('GET', '/api/documents')).data.length, 0);
});

test('regenerating the share link retires the old one', async () => {
  const { token } = await newEducator();
  const doc = (await upload(token)).data;

  const current = await call('GET', `/api/documents/${doc.id}/share`, { token });
  assert.equal(current.data.share_token, doc.share_token);

  const fresh = await call('POST', `/api/documents/${doc.id}/share`, { token });
  assert.notEqual(fresh.data.share_token, doc.share_token);
  assert.equal((await call('GET', `/api/documents/share/${doc.share_token}`)).status, 404);
  assert.equal((await call('GET', `/api/documents/share/${fresh.data.share_token}`)).status, 200);
});

test('deleting a document removes its file, questions, sessions, and responses', async () => {
  const { token } = await newEducator();
  const doc = (await upload(token)).data;
  const q = (await call('POST', `/api/documents/${doc.id}/questions`, { token, body: mcQuestion() })).data;
  const session = await startSession(doc.share_token);
  await answer(session, q.id, 1);
  const { filename } = db.prepare('SELECT filename FROM documents WHERE id = ?').get(doc.id);

  const deleted = await call('DELETE', `/api/documents/${doc.id}`, { token });
  assert.equal(deleted.status, 200);

  assert.equal((await call('GET', `/api/documents/${doc.id}`, { token })).status, 404);
  assert.equal((await call('GET', `/api/sessions/${session}/progress`)).status, 404);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM questions WHERE document_id = ?').get(doc.id).n, 0);
  assert.equal(fs.existsSync(path.join(process.env.UPLOAD_DIR, filename)), false);
});

// ─── Questions ─────────────────────────────────────────────────────────────────

test('create, edit, and delete questions', async () => {
  const { token } = await newEducator();
  const doc = (await upload(token)).data;
  const create = body => call('POST', `/api/documents/${doc.id}/questions`, { token, body });

  const first = await create(mcQuestion());
  assert.equal(first.status, 201);
  assert.equal(first.data.correct_answer, 1);
  assert.equal(first.data.is_required, true);
  assert.equal(first.data.position, 1);

  const second = await create({ page_number: 1, question_type: 'open_text', question_text: 'Why?', is_required: false, correct_answer: 'Because.' });
  assert.equal(second.data.position, 2, 'new questions go to the end of their page');
  assert.equal(second.data.options, null);
  assert.equal(second.data.correct_answer, 'Because.');
  assert.equal(second.data.is_required, false);

  const edited = await call('PUT', `/api/questions/${first.data.id}`, { token, body: { question_text: 'Updated?', page_number: 2 } });
  assert.equal(edited.data.question_text, 'Updated?');
  assert.equal(edited.data.page_number, 2);
  assert.deepEqual(edited.data.options, ['Nucleus', 'Mitochondrion', 'Ribosome'], 'untouched fields are kept');

  const fetched = await call('GET', `/api/documents/${doc.id}`, { token });
  assert.deepEqual(fetched.data.questions.map(q => q.id), [second.data.id, first.data.id], 'ordered by page, then position');

  assert.equal((await call('DELETE', `/api/questions/${first.data.id}`, { token })).status, 200);
  assert.equal((await call('GET', `/api/documents/${doc.id}`, { token })).data.questions.length, 1);
});

test('question validation', async () => {
  const { token } = await newEducator();
  const doc = (await upload(token)).data;
  const create = body => call('POST', `/api/documents/${doc.id}/questions`, { token, body });
  const invalid = [
    mcQuestion({ question_type: 'essay' }),
    mcQuestion({ question_text: '   ' }),
    mcQuestion({ page_number: 0 }),
    mcQuestion({ options: ['Only one'] }),
    mcQuestion({ options: ['A', ''] }),
    mcQuestion({ correct_answer: 3 }),
    mcQuestion({ correct_answer: undefined }),
    mcQuestion({ correct_answer: 'Mitochondrion' }),
  ];

  for (const body of invalid) {
    const res = await create(body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.ok(res.data.error);
  }

  const q = (await create(mcQuestion())).data;
  const shrink = await call('PUT', `/api/questions/${q.id}`, { token, body: { options: ['A', 'B'], correct_answer: 2 } });
  assert.equal(shrink.status, 400, 'an update cannot leave the key pointing past the options');
  const toOpen = await call('PUT', `/api/questions/${q.id}`, { token, body: { question_type: 'open_text' } });
  assert.equal(toOpen.status, 200);
  assert.equal(toOpen.data.options, null);
  assert.equal(toOpen.data.correct_answer, null);
});

// ─── Student flow ──────────────────────────────────────────────────────────────

test('students see questions without the answer key', async () => {
  const { token } = await newEducator();
  const doc = (await upload(token)).data;
  await call('POST', `/api/documents/${doc.id}/questions`, { token, body: mcQuestion() });
  await call('POST', `/api/documents/${doc.id}/questions`, { token, body: { page_number: 2, question_type: 'open_text', question_text: 'Why?', correct_answer: 'Model answer' } });

  const shared = await call('GET', `/api/documents/share/${doc.share_token}`);
  assert.equal(shared.status, 200);
  assert.equal(shared.data.document.title, 'Cell Biology');
  assert.equal(shared.data.questions.length, 2);
  for (const q of shared.data.questions) {
    assert.equal('correct_answer' in q, false);
  }
  assert.equal(JSON.stringify(shared.data).includes('Model answer'), false);
  assert.equal((await call('GET', '/api/documents/share/nope')).status, 404);
});

test('answering: grading, feedback, first answer is final, progress restores', async () => {
  const { token } = await newEducator();
  const doc = (await upload(token)).data;
  const add = body => call('POST', `/api/documents/${doc.id}/questions`, { token, body }).then(r => r.data);
  const mc = await add(mcQuestion());
  const open = await add({ page_number: 2, question_type: 'open_text', question_text: 'Why?', correct_answer: 'Model answer' });
  const session = await startSession(doc.share_token, '  Ada Lovelace ');

  const wrong = await answer(session, mc.id, 0);
  assert.equal(wrong.status, 201);
  assert.equal(wrong.data.is_correct, false);
  assert.equal(wrong.data.correct_answer, 1);

  const retry = await answer(session, mc.id, 1);
  assert.equal(retry.status, 200);
  assert.equal(retry.data.already_answered, true);
  assert.equal(retry.data.answer, 0, 'the first answer stands');
  assert.equal(retry.data.is_correct, false);

  const text = await answer(session, open.id, '  Because of the gradient. ');
  assert.equal(text.status, 201);
  assert.equal(text.data.answer, 'Because of the gradient.');
  assert.equal(text.data.is_correct, null);
  assert.equal(text.data.correct_answer, 'Model answer');

  const progress = await call('GET', `/api/sessions/${session}/progress`);
  assert.equal(progress.data.student_name, 'Ada Lovelace');
  assert.deepEqual(
    progress.data.answers.map(a => [a.question_id, a.answer, a.is_correct, a.correct_answer]),
    [[mc.id, 0, false, 1], [open.id, 'Because of the gradient.', null, 'Model answer']]
  );
});

test('answer validation', async () => {
  const { token } = await newEducator();
  const doc = (await upload(token)).data;
  const otherDoc = (await upload(token, 'Other')).data;
  const add = (id, body) => call('POST', `/api/documents/${id}/questions`, { token, body }).then(r => r.data);
  const mc = await add(doc.id, mcQuestion());
  const open = await add(doc.id, { page_number: 1, question_type: 'open_text', question_text: 'Why?' });
  const foreign = await add(otherDoc.id, mcQuestion());
  const session = await startSession(doc.share_token);

  assert.equal((await answer('not-a-session', mc.id, 1)).status, 404);
  assert.equal((await answer(session, foreign.id, 1)).status, 404, "another document's question");
  assert.equal((await answer(session, mc.id, 3)).status, 400);
  assert.equal((await answer(session, mc.id, 'Mitochondrion')).status, 400);
  assert.equal((await answer(session, mc.id, null)).status, 400);
  assert.equal((await answer(session, open.id, '   ')).status, 400);
  assert.equal((await answer(session, open.id, 'x'.repeat(5001))).status, 400);
  assert.equal((await call('POST', '/api/sessions', { body: { share_token: 'nope' } })).status, 404);
  assert.equal((await call('POST', '/api/sessions', { body: {} })).status, 400);
});

// ─── Analytics ─────────────────────────────────────────────────────────────────

test('analytics: totals, per-question statistics, per-student rows', async () => {
  const { token } = await newEducator();
  const doc = (await upload(token)).data;
  const add = body => call('POST', `/api/documents/${doc.id}/questions`, { token, body }).then(r => r.data);
  const mc = await add(mcQuestion());
  const open = await add({ page_number: 2, question_type: 'open_text', question_text: 'Why?' });
  const optional = await add(mcQuestion({ page_number: 3, is_required: false }));

  const ada = await startSession(doc.share_token, 'Ada');
  const anonymous = await startSession(doc.share_token);
  await startSession(doc.share_token, 'Opened and left');

  await answer(ada, mc.id, 1);
  await answer(ada, open.id, 'Chemiosmosis.');
  await answer(anonymous, mc.id, 2);

  const { status, data } = await call('GET', `/api/documents/${doc.id}/analytics`, { token });
  assert.equal(status, 200);
  assert.equal(data.total_sessions, 3);
  assert.equal(data.completed_sessions, 1);
  assert.equal(data.completion_rate, 33.3);
  assert.equal(data.total_questions, 3);
  assert.equal(data.required_questions, 2);

  const [mcStats, openStats, optionalStats] = data.questions;
  assert.equal(mcStats.question_id, mc.id);
  assert.equal(mcStats.total_responses, 2);
  assert.equal(mcStats.correct_count, 1);
  assert.equal(mcStats.correct_pct, 50);
  assert.deepEqual(
    mcStats.answer_distribution.map(d => [d.label, d.count, d.pct, d.is_correct]),
    [['Nucleus', 0, 0, false], ['Mitochondrion', 1, 50, true], ['Ribosome', 1, 50, false]]
  );
  assert.deepEqual(openStats.answers.map(a => [a.student, a.answer]), [['Ada', 'Chemiosmosis.']]);
  assert.equal(optionalStats.question_id, optional.id);
  assert.equal(optionalStats.total_responses, 0);

  assert.deepEqual(
    data.students.map(s => [s.label, s.answered_required, s.completed, s.mc_correct, s.mc_answered]),
    [['Ada', 2, true, 1, 1], ['Student 2', 1, false, 0, 1], ['Opened and left', 0, false, 0, 0]]
  );
  assert.deepEqual(data.students[0].answers[mc.id], { answer: 1, is_correct: true });
});

test('changing the answer key regrades recorded answers', async () => {
  const { token } = await newEducator();
  const doc = (await upload(token)).data;
  const mc = (await call('POST', `/api/documents/${doc.id}/questions`, { token, body: mcQuestion() })).data;
  const session = await startSession(doc.share_token);
  await answer(session, mc.id, 2);

  await call('PUT', `/api/questions/${mc.id}`, { token, body: { correct_answer: 2 } });

  const { data } = await call('GET', `/api/documents/${doc.id}/analytics`, { token });
  assert.equal(data.questions[0].correct_count, 1);
  assert.equal(data.students[0].mc_correct, 1);
});

// ─── Pages ─────────────────────────────────────────────────────────────────────

// ─── Anchors, page text, bulk import ───────────────────────────────────────────

const SAMPLE_PDF = fs.readFileSync(path.join(__dirname, '..', 'docs', 'sample-reading.pdf'));

test('page text is available to the owner only', async () => {
  const a = await newEducator();
  const b = await newEducator();
  const doc = (await upload(a.token, 'Retrieval Practice', SAMPLE_PDF)).data;

  const all = await call('GET', `/api/documents/${doc.id}/text`, { token: a.token });
  assert.equal(all.status, 200);
  assert.equal(all.data.page_count, 3);
  assert.equal(all.data.pages.length, 3);
  assert.match(all.data.pages[0].text, /familiarity and knowledge are different things/);

  const one = await call('GET', `/api/documents/${doc.id}/text?page=2`, { token: a.token });
  assert.deepEqual(one.data.pages.map(p => p.page_number), [2]);

  assert.equal((await call('GET', `/api/documents/${doc.id}/text?page=9`, { token: a.token })).status, 400);
  assert.equal((await call('GET', `/api/documents/${doc.id}/text`, { token: b.token })).status, 404);

  const broken = (await upload(a.token)).data;
  assert.equal((await call('GET', `/api/documents/${broken.id}/text`, { token: a.token })).status, 422);
});

test('a question can be anchored by rects or by quoting the page', async () => {
  const { token } = await newEducator();
  const doc = (await upload(token, 'Retrieval Practice', SAMPLE_PDF)).data;
  const url = `/api/documents/${doc.id}/questions`;

  // A drawn box
  const boxed = await call('POST', url, { token, body: mcQuestion({ anchor: { rects: [{ x: 0.1, y: 0.2, w: 0.5, h: 0.1 }] } }) });
  assert.equal(boxed.status, 201);
  assert.deepEqual(boxed.data.anchor, { rects: [{ x: 0.1, y: 0.2, w: 0.5, h: 0.1 }] });

  // A quote: case, spacing, and line breaks do not matter; the server finds the rects.
  const quoted = await call('POST', url, {
    token,
    body: mcQuestion({ anchor: { quote: 'RECOGNIZING a sentence   when it is in front of you is easy.' } }),
  });
  assert.equal(quoted.status, 201);
  assert.equal(quoted.data.anchor.rects.length, 2, 'the quote spans two lines');
  for (const r of quoted.data.anchor.rects) {
    assert.ok(r.x >= 0 && r.y >= 0 && r.x + r.w <= 1 && r.y + r.h <= 1);
  }
  assert.match(quoted.data.anchor.quote, /^RECOGNIZING a sentence when it is/);

  // Students receive the anchor too.
  const shared = await call('GET', `/api/documents/share/${doc.share_token}`);
  assert.deepEqual(shared.data.questions[1].anchor, quoted.data.anchor);

  // Rejections
  const bad = async anchor => {
    const res = await call('POST', url, { token, body: mcQuestion({ anchor }) });
    assert.equal(res.status, 400, JSON.stringify(anchor));
    return res.data.error;
  };
  assert.match(await bad({ quote: 'words that are not in the reading' }), /not found on page 1/);
  assert.match(await bad({ quote: 'familiarity', occurrence: 40 }), /not found/);
  await bad({ rects: [] });
  await bad({ rects: [{ x: 0.5, y: 0.5, w: 0.8, h: 0.1 }] });
  await bad({ rects: [{ x: 0.1, y: 0.1, w: 0, h: 0.1 }] });
  await bad({});
  await bad('page top');

  // Moving a question to another page drops its anchor unless a new one comes with it.
  const moved = await call('PUT', `/api/questions/${quoted.data.id}`, { token, body: { page_number: 2 } });
  assert.equal(moved.data.anchor, null);
  const kept = await call('PUT', `/api/questions/${boxed.data.id}`, { token, body: { question_text: 'Reworded?' } });
  assert.deepEqual(kept.data.anchor, boxed.data.anchor);
  const cleared = await call('PUT', `/api/questions/${boxed.data.id}`, { token, body: { anchor: null } });
  assert.equal(cleared.data.anchor, null);

  // A PDF whose text cannot be read still accepts rects, but not quotes.
  const broken = (await upload(token)).data;
  const brokenUrl = `/api/documents/${broken.id}/questions`;
  assert.equal((await call('POST', brokenUrl, { token, body: mcQuestion({ anchor: { rects: [{ x: 0, y: 0, w: 1, h: 0.2 }] } }) })).status, 201);
  const unreadable = await call('POST', brokenUrl, { token, body: mcQuestion({ anchor: { quote: 'anything' } }) });
  assert.equal(unreadable.status, 400);
  assert.match(unreadable.data.error, /could not be read/);
});

test('bulk import is all or nothing', async () => {
  const { token } = await newEducator();
  const doc = (await upload(token, 'Retrieval Practice', SAMPLE_PDF)).data;
  const url = `/api/documents/${doc.id}/questions/import`;

  const good = [
    mcQuestion({ anchor: { quote: 'familiarity and knowledge are different things' } }),
    { page_number: 1, question_type: 'open_text', question_text: 'Summarize this page.', is_required: false },
    mcQuestion({ page_number: 2 }),
  ];

  // One bad question blocks the whole batch and is reported by index.
  const mixed = await call('POST', url, { token, body: { questions: [...good, mcQuestion({ page_number: 7 }), mcQuestion({ options: ['only one'] })] } });
  assert.equal(mixed.status, 400);
  assert.deepEqual(mixed.data.errors.map(e => e.index), [3, 4]);
  assert.match(mixed.data.errors[0].error, /past the last page \(3\)/);
  assert.equal((await call('GET', `/api/documents/${doc.id}`, { token })).data.questions.length, 0);

  const dry = await call('POST', url, { token, body: { questions: good, dry_run: true } });
  assert.deepEqual(dry.data, { valid: true, count: 3 });
  assert.equal((await call('GET', `/api/documents/${doc.id}`, { token })).data.questions.length, 0);

  const done = await call('POST', url, { token, body: { questions: good } });
  assert.equal(done.status, 201);
  assert.equal(done.data.created, 3);
  assert.deepEqual(done.data.questions.map(q => [q.page_number, q.position]), [[1, 1], [1, 2], [2, 1]]);
  assert.ok(done.data.questions[0].anchor.rects.length >= 1);

  // Appending continues the numbering; replace starts over.
  const more = await call('POST', url, { token, body: { questions: [mcQuestion()] } });
  assert.equal(more.data.questions[0].position, 3);
  const replaced = await call('POST', url, { token, body: { questions: [mcQuestion()], replace: true } });
  assert.equal(replaced.data.questions[0].position, 1);
  assert.equal((await call('GET', `/api/documents/${doc.id}`, { token })).data.questions.length, 1);

  assert.equal((await call('POST', url, { token, body: { questions: [] } })).status, 400);
  assert.equal((await call('POST', url, { token, body: {} })).status, 400);
  const other = await newEducator();
  assert.equal((await call('POST', url, { token: other.token, body: { questions: good } })).status, 404);
});

test('two-column pages: detection, reading order, and the columns setting', async () => {
  const { token } = await newEducator();
  const twoCol = fs.readFileSync(path.join(__dirname, 'fixtures', 'two-column.pdf'));
  const doc = (await upload(token, 'Spacing Effect', twoCol)).data;
  assert.equal(doc.columns, 'auto');

  // Created out of reading order on purpose: right column, footer, left column, title, whole page.
  const anchors = [
    { quote: 'In classroom studies, the advantage of spacing grows' },   // right column, near the top
    { quote: 'Sample article, page 1.' },                                 // footer
    { quote: 'A second explanation points to context.' },                 // left column, lower down
    { quote: 'The Spacing Effect in Study and Teaching' },                // title, above the columns
    null,                                                                 // whole page
  ];
  for (const [i, anchor] of anchors.entries()) {
    const res = await call('POST', `/api/documents/${doc.id}/questions`, {
      token, body: mcQuestion({ question_text: `Q${i}`, ...(anchor && { anchor }) }),
    });
    assert.equal(res.status, 201, JSON.stringify(res.data));
  }

  const read = async () => (await call('GET', `/api/documents/${doc.id}`, { token })).data;
  let data = await read();
  const layout = data.layouts[1];
  assert.ok(layout.split > 0.45 && layout.split < 0.55, JSON.stringify(layout));
  assert.ok(layout.top > 0.1 && layout.top < 0.3, 'the title and abstract sit above the columns');
  assert.ok(layout.bottom > 0.8 && layout.bottom < 1, 'the footer sits below them');
  assert.ok(data.layouts[2], 'page 2 is two-column as well');
  // Title, then the left column, then the right column, then the footer, then the whole-page question.
  assert.deepEqual(data.questions.map(q => q.question_text), ['Q3', 'Q2', 'Q0', 'Q1', 'Q4']);
  assert.deepEqual(data.questions.map(q => q.zone), ['full', 'left', 'right', 'full', undefined]);

  // Students and analytics get the same order.
  const shared = (await call('GET', `/api/documents/share/${doc.share_token}`)).data;
  assert.deepEqual(shared.questions.map(q => q.question_text), ['Q3', 'Q2', 'Q0', 'Q1', 'Q4']);
  assert.deepEqual(shared.layouts, data.layouts);
  const stats = (await call('GET', `/api/documents/${doc.id}/analytics`, { token })).data;
  assert.deepEqual(stats.questions.map(q => q.question_text), ['Q3', 'Q2', 'Q0', 'Q1', 'Q4']);

  // Forced single column: plain top-to-bottom order and no layouts.
  const one = await call('PUT', `/api/documents/${doc.id}`, { token, body: { columns: 'one' } });
  assert.equal(one.status, 200);
  assert.equal(one.data.columns, 'one');
  assert.equal(one.data.title, 'Spacing Effect', 'the title is untouched');
  data = await read();
  assert.deepEqual(data.layouts, {});
  assert.deepEqual(data.questions.map(q => q.question_text), ['Q3', 'Q0', 'Q2', 'Q1', 'Q4']);
  assert.ok(data.questions.slice(0, 4).every(q => q.zone === 'full'));

  assert.equal((await call('PUT', `/api/documents/${doc.id}`, { token, body: { columns: 'three' } })).status, 400);

  // A single-column reading has no layouts unless two columns are forced.
  const plain = (await upload(token, 'Retrieval Practice', SAMPLE_PDF)).data;
  assert.deepEqual((await call('GET', `/api/documents/${plain.id}`, { token })).data.layouts, {});
  await call('PUT', `/api/documents/${plain.id}`, { token, body: { columns: 'two' } });
  assert.deepEqual((await call('GET', `/api/documents/${plain.id}`, { token })).data.layouts[1], { split: 0.5, top: 0, bottom: 1 });
});

test('pages and vendored PDF.js are served', async () => {
  for (const url of ['/editor/', '/view/anything', '/vendor/pdfjs/build/pdf.min.mjs', '/vendor/pdfjs/build/pdf.worker.min.mjs']) {
    const res = await fetch(base + url);
    assert.equal(res.status, 200, url);
  }
  const unknown = await call('GET', '/api/nope');
  assert.equal(unknown.status, 404);
  assert.deepEqual(unknown.data, { error: 'Not found' });
});

// ─── AI tutor, understanding checks, points ───────────────────────────────────

/** Runs `fn` with a stand-in for the model; `reply` builds the model's JSON from the request. */
async function withModel(reply, fn) {
  const seen = [];
  ai.setFake(async (request) => { seen.push(request); return reply(request, seen.length); });
  try { return await fn(seen); } finally { ai.setFake(null); }
}

const tutorSay = (session, body) => call('POST', `/api/tutor/${session}/messages`, { body });

test('without credentials the AI features are off and nothing else changes', async () => {
  const { token } = await newEducator();
  const doc = (await upload(token, 'Reading', SAMPLE_PDF)).data;

  assert.deepEqual((await call('GET', '/api/ai/status')).data, { enabled: false, model: null });
  assert.equal((await call('GET', `/api/documents/share/${doc.share_token}`)).data.document.tutor, false);
  assert.equal((await call('POST', `/api/documents/${doc.id}/ai/questions`, { token, body: { page_number: 1 } })).status, 503);

  // An open question marked for a tutor check behaves like any other when there is no tutor.
  const q = (await call('POST', `/api/documents/${doc.id}/questions`, {
    token, body: { page_number: 1, question_type: 'open_text', question_text: 'Explain.', correct_answer: 'Sample', ai_check: true },
  })).data;
  assert.equal(q.ai_check, true);
  const session = await startSession(doc.share_token);
  const given = (await answer(session, q.id, 'My answer')).data;
  assert.equal(given.check_status, null);
  assert.equal(given.correct_answer, 'Sample');
  assert.equal((await tutorSay(session, { message: 'Hello', page_number: 1 })).status, 403);
});

test('tutor chat: grounded in the document and the student\'s answers; quick checks are graded on the server', async () => {
  const { token } = await newEducator();
  const doc = (await upload(token, 'Retrieval Practice', SAMPLE_PDF)).data;
  const mc = (await call('POST', `/api/documents/${doc.id}/questions`, { token, body: mcQuestion() })).data;

  await withModel(() => ({
    reply: 'Good question. Look at page 1.',
    quiz: { question: 'Which helps memory more?', options: ['Rereading', 'Recalling'], correct_index: 1, explanation: 'Recalling strengthens memory.' },
    understood: false,
    note: '',
  }), async (seen) => {
    assert.equal((await call('GET', `/api/documents/share/${doc.share_token}`)).data.document.tutor, true);
    const session = await startSession(doc.share_token, 'Ada');
    await answer(session, mc.id, 0); // wrong

    assert.equal((await tutorSay(session, { page_number: 1 })).status, 400, 'a message is required');
    const sent = await tutorSay(session, { message: 'What is retrieval practice?', page_number: 1, selection: 'studying by doing' });
    assert.equal(sent.status, 200);
    assert.equal(sent.data.message.text, 'Good question. Look at page 1.');
    assert.equal(sent.data.check, null);

    // The model was given the document, where the student is, and how they answered.
    const request = seen[0];
    assert.match(request.system[1].text, /Retrieval practice/);
    assert.equal(request.system[1].cache_control.type, 'ephemeral');
    const latest = request.messages.at(-1).content;
    assert.match(latest, /on page 1/);
    assert.match(latest, /chose "Nucleus" \(incorrect; the answer is "Mitochondrion"\)/);
    assert.match(latest, /studying by doing/);
    assert.match(latest, /What is retrieval practice\?$/);

    // The quick check arrives without its key.
    const quiz = sent.data.message.quiz;
    assert.deepEqual(quiz.options, ['Rereading', 'Recalling']);
    assert.equal(quiz.correct_index, undefined);
    assert.equal(quiz.explanation, undefined);

    assert.equal((await call('POST', `/api/tutor/${session}/quizzes/${quiz.id}`, { body: { answer: 7 } })).status, 400);
    const graded = await call('POST', `/api/tutor/${session}/quizzes/${quiz.id}`, { body: { answer: 1 } });
    assert.equal(graded.data.is_correct, true);
    assert.equal(graded.data.quiz.explanation, 'Recalling strengthens memory.');
    // 2 for the wrong document answer, 5 for the quick check.
    assert.equal(graded.data.score.points, 7);
    assert.deepEqual(graded.data.score.badges.map(b => b.id), ['first_step', 'curious', 'finisher']);
    // A second answer does not change the first.
    assert.equal((await call('POST', `/api/tutor/${session}/quizzes/${quiz.id}`, { body: { answer: 0 } })).data.quiz.answer, 1);

    // Another student's session cannot answer it.
    const other = await startSession(doc.share_token);
    assert.equal((await call('POST', `/api/tutor/${other}/quizzes/${quiz.id}`, { body: { answer: 1 } })).status, 404);

    // The conversation is restored on reload, and the tutor hears how the quick check went.
    const thread = (await call('GET', `/api/tutor/${session}`)).data;
    assert.equal(thread.enabled, true);
    assert.deepEqual(thread.messages.map(m => [m.role, m.kind]), [['user', 'chat'], ['assistant', 'chat'], ['user', 'event']]);
    assert.equal(thread.messages[1].text, 'Good question. Look at page 1.');
    assert.equal(thread.messages[1].quiz.correct_index, 1);
    await tutorSay(session, { message: 'Thanks', page_number: 1 });
    assert.match(seen[1].messages.at(-2).content, /I chose "Recalling" \(correct\)/);
    assert.match(seen[1].messages[1].content, /\[Quick check asked: Which helps memory more\?\]/);
  });

  // Turning the tutor off for the document closes the chat.
  await withModel(() => ({ reply: 'x', quiz: null, understood: false, note: '' }), async () => {
    assert.equal((await call('PUT', `/api/documents/${doc.id}`, { token, body: { tutor: false } })).data.tutor, false);
    assert.equal((await call('GET', `/api/documents/share/${doc.share_token}`)).data.document.tutor, false);
    const session = await startSession(doc.share_token);
    assert.equal((await tutorSay(session, { message: 'Hi', page_number: 1 })).status, 403);
    assert.equal((await call('PUT', `/api/documents/${doc.id}`, { token, body: { tutor: 'yes' } })).status, 400);
  });
});

test('understanding check: holds the answer key until the tutor is satisfied, and never traps the student', async () => {
  const { token } = await newEducator();
  const doc = (await upload(token, 'Retrieval Practice', SAMPLE_PDF)).data;
  const q = (await call('POST', `/api/documents/${doc.id}/questions`, {
    token, body: { page_number: 1, question_type: 'open_text', question_text: 'Put the core claim in your own words.', correct_answer: 'Recalling beats rereading.', ai_check: true },
  })).data;
  const progress = async session => (await call('GET', `/api/sessions/${session}/progress`)).data;

  // Understood on the second reply.
  await withModel((request, n) => (n < 3
    ? { reply: 'What does recalling do that rereading does not?', quiz: null, understood: false, note: 'Restated the title only.' }
    : { reply: 'Exactly.', quiz: null, understood: true, note: 'Explained that recall strengthens memory.' }),
  async (seen) => {
    const session = await startSession(doc.share_token, 'Ada');
    const given = (await answer(session, q.id, 'It is about studying.')).data;
    assert.equal(given.check_status, 'pending');
    assert.equal(given.correct_answer, null, 'the sample answer waits for the check');
    assert.equal(given.score.finished, false);

    const first = (await tutorSay(session, { question_id: q.id, page_number: 1 })).data;
    assert.equal(first.check.status, 'pending');
    assert.equal(first.check.replies_left, 3);
    assert.match(seen[0].messages.at(-1).content, /UNDERSTANDING CHECK in progress on Q1/);
    assert.match(seen[0].messages.at(-1).content, /sample answer.*Recalling beats rereading/);
    assert.match(seen[0].messages.at(-1).content, /Please check my understanding\.$/);

    const second = (await tutorSay(session, { question_id: q.id, page_number: 1, message: 'Not sure.' })).data;
    assert.equal(second.check.replies_left, 2);
    assert.equal((await progress(session)).answers[0].check_status, 'pending');

    const third = (await tutorSay(session, { question_id: q.id, page_number: 1, message: 'Recalling makes the memory stronger.' })).data;
    assert.equal(third.check.status, 'understood');
    assert.equal(third.check.answer.correct_answer, 'Recalling beats rereading.');
    assert.equal(third.score.points, 15);
    assert.equal(third.score.finished, true);
    assert.ok(third.score.badges.some(b => b.id === 'deep_thinker'));

    const stats = (await call('GET', `/api/documents/${doc.id}/analytics`, { token })).data;
    assert.equal(stats.questions[0].answers[0].check_status, 'understood');
    assert.equal(stats.questions[0].answers[0].check_note, 'Explained that recall strengthens memory.');
    assert.equal(stats.students[0].points, 15);
  });

  // Never understood: the reading continues after three replies.
  await withModel(() => ({ reply: 'Try again.', quiz: null, understood: false, note: 'Did not get there.' }), async () => {
    const session = await startSession(doc.share_token);
    await answer(session, q.id, 'Dunno');
    await tutorSay(session, { question_id: q.id, page_number: 1 });
    await tutorSay(session, { question_id: q.id, page_number: 1, message: 'a' });
    await tutorSay(session, { question_id: q.id, page_number: 1, message: 'b' });
    const last = (await tutorSay(session, { question_id: q.id, page_number: 1, message: 'c' })).data;
    assert.equal(last.check.status, 'moved_on');
    assert.equal(last.score.points, 5);
    assert.equal(last.score.finished, true);
  });

  // The model fails: the student is let through and the educator is told.
  await withModel(() => { throw new Error('down'); }, async () => {
    const session = await startSession(doc.share_token);
    await answer(session, q.id, 'Something');
    const out = await tutorSay(session, { question_id: q.id, page_number: 1 });
    assert.equal(out.status, 200);
    assert.equal(out.data.check.status, 'moved_on');
    assert.equal((await tutorSay(session, { message: 'Hello?', page_number: 1 })).status, 502);
  });

  // The tutor is switched off mid-check: loading progress releases it.
  let held;
  await withModel(() => ({ reply: 'Hm.', quiz: null, understood: false, note: '' }), async () => {
    held = await startSession(doc.share_token);
    assert.equal((await answer(held, q.id, 'Something')).data.check_status, 'pending');
  });
  assert.equal((await progress(held)).answers[0].check_status, 'moved_on');
});

test('points, streaks, badges, and the leaderboard', async () => {
  const { token } = await newEducator();
  const doc = (await upload(token)).data;
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push((await call('POST', `/api/documents/${doc.id}/questions`, { token, body: mcQuestion() })).data.id);

  const ace = await startSession(doc.share_token, 'Ace');
  let last;
  for (const id of ids) last = (await answer(ace, id, 1)).data;
  assert.equal(last.score.points, 30);
  assert.equal(last.score.streak, 3);
  assert.deepEqual(last.score.badges.map(b => b.id), ['first_step', 'on_a_roll', 'finisher', 'flawless']);

  const other = await startSession(doc.share_token);
  await answer(other, ids[0], 1);
  const broke = (await answer(other, ids[1], 0)).data.score;
  assert.equal(broke.points, 12);
  assert.equal(broke.streak, 0);
  assert.equal(broke.best_streak, 1);

  assert.deepEqual((await call('GET', `/api/sessions/${other}/leaderboard`)).data, { enabled: false, rows: [] });
  assert.equal((await call('PUT', `/api/documents/${doc.id}`, { token, body: { leaderboard: true } })).data.leaderboard, true);
  assert.equal((await call('GET', `/api/documents/share/${doc.share_token}`)).data.document.leaderboard, true);
  const board = (await call('GET', `/api/sessions/${other}/leaderboard`)).data;
  assert.deepEqual(board.rows, [
    { rank: 1, name: 'Ace', points: 30, you: false },
    { rank: 2, name: 'Reader 2', points: 12, you: true },
  ]);
});

test('AI question drafts are checked before they reach the educator', async () => {
  const { token } = await newEducator();
  const doc = (await upload(token, 'Retrieval Practice', SAMPLE_PDF)).data;

  await withModel(() => ({ questions: [
    { question_type: 'multiple_choice', question_text: 'What is retrieval practice?', options: ['Rereading', 'Recalling on purpose', 'Highlighting'], correct_index: 1, sample_answer: '', quote: 'Retrieval practice is the name for studying by doing the second thing on purpose.' },
    { question_type: 'multiple_choice', question_text: 'Quote is not on the page', options: ['A', 'B'], correct_index: 0, sample_answer: '', quote: 'This sentence appears nowhere in the reading at all.' },
    { question_type: 'multiple_choice', question_text: 'Key out of range', options: ['A', 'B'], correct_index: 5, sample_answer: '', quote: '' },
    { question_type: 'open_text', question_text: 'Explain it.', options: [], correct_index: 0, sample_answer: 'Recall beats rereading.', quote: '' },
  ] }), async (seen) => {
    assert.equal((await call('POST', `/api/documents/${doc.id}/ai/questions`, { token, body: { page_number: 99 } })).status, 400);
    const { status, data } = await call('POST', `/api/documents/${doc.id}/ai/questions`, { token, body: { page_number: 1, count: 4, kind: 'mixed' } });
    assert.equal(status, 200);
    assert.match(seen[0].messages[0].content, /Write 4 questions, mostly multiple choice/);
    assert.deepEqual(data.drafts.map(d => d.question_text), ['What is retrieval practice?', 'Quote is not on the page', 'Explain it.']);
    assert.deepEqual(data.drafts[0].anchor, { quote: 'Retrieval practice is the name for studying by doing the second thing on purpose.' });
    assert.equal(data.drafts[1].anchor, null);
    assert.equal(data.drafts[2].correct_answer, 'Recall beats rereading.');

    // Nothing was saved, and the drafts import as they are.
    assert.equal((await call('GET', `/api/documents/${doc.id}`, { token })).data.questions.length, 0);
    const imported = await call('POST', `/api/documents/${doc.id}/questions/import`, { token, body: { questions: data.drafts } });
    assert.equal(imported.status, 201);
    assert.ok(imported.data.questions[0].anchor.rects.length > 0);

    // Another educator cannot use it on this document.
    const stranger = await newEducator();
    assert.equal((await call('POST', `/api/documents/${doc.id}/ai/questions`, { token: stranger.token, body: { page_number: 1 } })).status, 404);
  });
});

test('class insights and the CSV export', async () => {
  const { token } = await newEducator();
  const doc = (await upload(token)).data;
  const mc = (await call('POST', `/api/documents/${doc.id}/questions`, { token, body: mcQuestion() })).data;
  const open = (await call('POST', `/api/documents/${doc.id}/questions`, { token, body: { page_number: 1, question_type: 'open_text', question_text: 'Why, "exactly"?' } })).data;

  await withModel(() => ({ summary: 'Most got it.', findings: [{ title: 'Q1', detail: 'Fine.' }], suggestions: ['Review ATP.'] }), async (seen) => {
    assert.equal((await call('POST', `/api/documents/${doc.id}/ai/insights`, { token })).status, 422, 'nothing to summarize yet');
    const session = await startSession(doc.share_token, '=HYPERLINK("http://x")');
    await answer(session, mc.id, 1);
    await answer(session, open.id, 'Because, "reasons"');
    const { status, data } = await call('POST', `/api/documents/${doc.id}/ai/insights`, { token });
    assert.equal(status, 200);
    assert.equal(data.summary, 'Most got it.');
    assert.match(seen[0].messages[0].content, /\[correct\] "Mitochondrion": 1/);
    assert.doesNotMatch(seen[0].messages[0].content, /HYPERLINK/, 'student names are not sent');
  });

  const res = await fetch(`${base}/api/documents/${doc.id}/analytics/export.csv`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/csv/);
  const lines = (await res.text()).replace(/^﻿/, '').trim().split('\r\n');
  assert.equal(lines.length, 2);
  assert.match(lines[0], /"Q1 \(p\. 1\): Which organelle makes ATP\?","Q2 \(p\. 1\): Why, ""exactly""\?"$/);
  assert.match(lines[1], /^"'=HYPERLINK\(""http:\/\/x""\)"/, 'a name that looks like a formula is defused');
  assert.match(lines[1], /"yes","15","1","1","Mitochondrion","Because, ""reasons"""$/);
  assert.equal((await fetch(`${base}/api/documents/${doc.id}/analytics/export.csv`)).status, 401);
});
