#!/usr/bin/env node
// Command-line access to a running Interactive Documents server, for scripts
// and AI agents that write questions. See docs/agent-guide.md.
//
//   node scripts/idoc.js <command> [arguments]

const fs = require('fs');
const path = require('path');

const USAGE = `Usage: node scripts/idoc.js <command>

  docs                               list your documents
  upload <file.pdf> [--title "..."]  upload a PDF
  text <doc> [--page N]              print the text of each page
  questions <doc>                    print the document's questions as JSON
  import <doc> <file.json|->         add questions from a JSON file (or stdin)
         [--replace]                   delete the existing questions first
         [--dry-run]                   check everything, store nothing
  link <doc>                         print the student link

Environment:
  IDOC_URL     server address (default http://localhost:<PORT from .env, or 3000>)
  IDOC_TOKEN   an educator sign-in token; or, on the machine that hosts the server:
  IDOC_EMAIL   the educator account to act as (not needed when there is only one)`;

function fail(message) {
  console.error(message);
  process.exit(1);
}

/** Splits argv into positional arguments and --flags (a flag takes a value unless boolean). */
function parseArgs(argv, booleans = []) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) positional.push(arg);
    else if (booleans.includes(arg)) flags[arg.slice(2)] = true;
    else flags[arg.slice(2)] = argv[++i];
  }
  return { positional, flags };
}

/**
 * A token from IDOC_TOKEN, or signed locally with the server's own secret.
 * Local signing only works where the server's data folder is, which is the
 * point: whoever can read that folder already owns the server.
 */
function getToken() {
  if (process.env.IDOC_TOKEN) return process.env.IDOC_TOKEN;

  process.env.NODE_ENV ||= 'test'; // keeps the database module quiet
  const db = require('../server/db');
  const { issueToken } = require('../server/auth');
  const email = process.env.IDOC_EMAIL;
  const educators = email
    ? db.prepare('SELECT id, email FROM educators WHERE email = ?').all(email.trim().toLowerCase())
    : db.prepare('SELECT id, email FROM educators').all();
  db.close();

  if (educators.length === 1) return issueToken(educators[0]);
  if (email) fail(`No educator account with the email ${email}. Create it in the browser first.`);
  if (educators.length === 0) fail('No educator account exists yet. Create one in the browser first.');
  fail(`There are ${educators.length} educator accounts. Set IDOC_EMAIL to the one to act as.`);
}

function baseUrl() {
  if (process.env.IDOC_URL) return process.env.IDOC_URL.replace(/\/+$/, '');
  return `http://localhost:${require('../server/config').port}`;
}

async function api(method, route, { body, form } = {}) {
  const headers = { Authorization: `Bearer ${getToken()}` };
  if (body) headers['Content-Type'] = 'application/json';

  let res;
  try {
    res = await fetch(baseUrl() + route, { method, headers, body: form || (body && JSON.stringify(body)) });
  } catch {
    fail(`Could not reach the server at ${baseUrl()}. Start it with "npm start", or set IDOC_URL.`);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error(`Error (${res.status}): ${data.error || res.statusText}`);
    for (const e of data.errors || []) console.error(`  question ${e.index}: ${e.error}`);
    process.exit(1);
  }
  return data;
}

const print = value => console.log(JSON.stringify(value, null, 2));

/** The fields that make a question, without server bookkeeping: valid input for "import". */
function portable(q) {
  const out = {
    page_number: q.page_number,
    question_type: q.question_type,
    question_text: q.question_text,
    is_required: q.is_required,
  };
  if (q.question_type === 'multiple_choice') out.options = q.options;
  if (q.correct_answer !== null && q.correct_answer !== '') out.correct_answer = q.correct_answer;
  if (q.anchor) out.anchor = q.anchor;
  if (q.ai_check) out.ai_check = true;
  return out;
}

const commands = {
  async docs() {
    print(await api('GET', '/api/documents'));
  },

  async upload(argv) {
    const { positional: [file], flags } = parseArgs(argv);
    if (!file) fail(USAGE);
    const form = new FormData();
    form.append('title', flags.title || path.basename(file, path.extname(file)).replace(/[_-]+/g, ' '));
    form.append('pdf', new Blob([fs.readFileSync(file)], { type: 'application/pdf' }), path.basename(file));
    print(await api('POST', '/api/documents', { form }));
  },

  async text(argv) {
    const { positional: [doc], flags } = parseArgs(argv);
    if (!doc) fail(USAGE);
    const data = await api('GET', `/api/documents/${doc}/text${flags.page ? `?page=${flags.page}` : ''}`);
    for (const page of data.pages) {
      console.log(`===== Page ${page.page_number} of ${data.page_count} =====\n${page.text}\n`);
    }
  },

  async questions(argv) {
    const [doc] = argv;
    if (!doc) fail(USAGE);
    const data = await api('GET', `/api/documents/${doc}`);
    print({ questions: data.questions.map(portable) });
  },

  async import(argv) {
    const { positional: [doc, file], flags } = parseArgs(argv, ['--replace', '--dry-run']);
    if (!doc || !file) fail(USAGE);

    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(file === '-' ? 0 : file, 'utf8'));
    } catch (err) {
      fail(`Could not read ${file} as JSON: ${err.message}`);
    }
    const questions = Array.isArray(parsed) ? parsed : parsed.questions;

    const result = await api('POST', `/api/documents/${doc}/questions/import`, {
      body: { questions, replace: Boolean(flags.replace), dry_run: Boolean(flags['dry-run']) },
    });
    if (result.valid) console.log(`All ${result.count} questions are valid. Nothing was stored (dry run).`);
    else console.log(`Imported ${result.created} questions.`);
  },

  async link(argv) {
    const [doc] = argv;
    if (!doc) fail(USAGE);
    const { share_token: token } = await api('GET', `/api/documents/${doc}/share`);
    console.log(`${baseUrl()}/view/${token}`);
  },
};

const [command, ...rest] = process.argv.slice(2);
if (!commands[command]) fail(USAGE);
commands[command](rest).catch(err => fail(err.stack || String(err)));
