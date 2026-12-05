# Interactive Documents

An open-source, self-hosted alternative to [FeedbackFruits Interactive Documents](https://feedbackfruits.com/interactive-document). An educator uploads a PDF and attaches questions to passages, regions, or whole pages. Students read one page at a time; the reading is held back at each required question until it is answered. The educator sees who finished and how every question was answered.

![The educator editor: a PDF page with a highlighted passage and a boxed region, and the questions attached to them on the right](docs/screenshot.png)

## What it does

For educators:

- Upload a PDF and attach multiple-choice or open-response questions to it.
- Place a question by selecting a passage of text or by drawing a box around a figure or region. Or attach it to the whole page.
- Mark each question required or optional. A required question placed on the page cuts the page off just below it until the student answers; a required whole-page question holds the next page.
- Two-column pages, as in most journal articles, are detected and read in order: a question in the left column holds back the rest of that column and all of the right one. The detection can be overridden per document.
- Move, edit, and delete questions; give open-response questions a sample answer that students see after submitting.
- Share one link per document. Students need no account. The link can be replaced at any time.
- Preview the document exactly as a student sees it.
- Have a script or an AI agent write the questions: a command-line tool reads the page text and imports questions anchored by quoting the passage. See [docs/agent-guide.md](docs/agent-guide.md).
- Analytics: completion rate, the answer distribution for each multiple-choice question, every open response, and a per-student table with each student's answers.

For students:

- Open the link, optionally give a name, and start reading. Page text can be selected and copied.
- Passages and regions that have a question are highlighted and numbered.
- Multiple-choice answers get immediate feedback with the correct choice marked.
- Progress is saved. Reloading or coming back later resumes on the same page with earlier answers intact.
- Works on phones.

| Student view | Analytics |
|---|---|
| ![The page is cut off below a highlighted passage until the student answers the question about it](docs/screenshot-viewer.png) | ![Completion statistics, answer distributions, and the per-student table](docs/screenshot-analytics.png) |

![A two-column article: the left column is readable down to the question, and the right column is covered](docs/screenshot-columns.png)

## Quick start

Requires Node.js 20 or newer.

```bash
git clone https://github.com/gregfitzgerald/interactive-documents.git
cd interactive-documents
npm install
npm start
```

Open http://localhost:3000, create an account, and upload a PDF. `docs/sample-reading.pdf` is a three-page reading you can use to try it.

No configuration is needed to run locally. The database, uploaded PDFs, and a generated signing secret are all kept in `data/`.

## Configuration

Settings are read from the environment or from a `.env` file in the project root (`cp .env.example .env`). All are optional.

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | Port the server listens on. |
| `JWT_SECRET` | generated | Secret that signs educator sign-in tokens. When unset, a random one is created on first start and stored in the data folder. |
| `DB_PATH` | `./data/interactive-documents.db` | SQLite database file. |
| `UPLOAD_DIR` | `./data/uploads` | Folder for uploaded PDFs. |
| `TRUST_PROXY` | off | Set to `1` behind one reverse proxy so sign-in rate limiting sees real client addresses. |
| `AUTH_RATE_LIMIT` | `30` | Sign-in and registration attempts allowed per address per 15 minutes. |

Relative paths are resolved from the project root, whatever directory the server is started from.

## How it works

| Layer | Technology |
|---|---|
| Server | Node.js, Express |
| Database | SQLite through `better-sqlite3` |
| Auth | JSON Web Tokens, passwords hashed with `bcryptjs` |
| Uploads | `multer` |
| PDF rendering | [PDF.js](https://mozilla.github.io/pdf.js/), served from the installed `pdfjs-dist` package (no CDN) |
| Frontend | Plain HTML, CSS, and JavaScript modules. No build step. |

```
client/
  editor/      educator app: sign in, documents, question authoring, analytics
  viewer/      student reader
  shared/      styles, PDF rendering, and question anchors used by both
server/
  index.js     starts the server
  app.js       the Express app (imported by the tests)
  config.js    environment and paths
  db.js        schema and migrations
  auth.js      token issuing and the auth middleware
  serialize.js database rows to API payloads
  pdftext.js   page text extraction and quote search
  layout.js    two-column detection and reading order
  routes/      auth, documents, questions, responses, analytics
scripts/       idoc.js, the command-line tool
test/          API tests
docs/          screenshots, the sample reading, and the agent guide
```

Design decisions worth knowing:

- **Students are sessions, not accounts.** Starting a document creates a random session token that the browser keeps in `localStorage`. That token is the student's identity for that document.
- **The first answer is final.** Submitting again returns the recorded answer unchanged, so a student cannot retry a multiple-choice question after seeing the key, and a retry after a dropped connection is harmless.
- **The answer key never leaves the server early.** Students receive questions without it; the correct choice or sample answer is returned only in the response to their own submission.
- **PDFs are not public files.** They are served only to the owning educator or to a request carrying the document's share token.
- **Anchors are stored as page fractions.** A question's place is a list of rectangles in fractions of the page (plus the quoted text when it marks a passage), so highlights stay put at any zoom or screen size. A quote sent without rectangles is located by searching the page's text on the server.
- **Reading order is decided on the server.** It finds two-column pages from the positions of the text (a gutter near the middle that few lines cross), sorts anchored questions header, left column, right column, footer, and sends that order and each page's column layout to the editor, the student view, and analytics alike.
- **Gating is a reading aid, not DRM.** The server enforces answer integrity, but a student holding the link can technically fetch the whole PDF. Treat the gate as a prompt to engage, not as access control.

## API

Educator routes need `Authorization: Bearer <token>` from register or login.

| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `POST` | `/api/auth/register` | | Create an educator account. Body: `email`, `password`. |
| `POST` | `/api/auth/login` | | Sign in. Returns `token`. |
| `GET` | `/api/documents` | educator | List documents with question and student counts. |
| `POST` | `/api/documents` | educator | Upload. Multipart fields `title` and `pdf`. |
| `GET` | `/api/documents/:id` | educator | Document, its questions in reading order with answer keys, and `layouts` for two-column pages. |
| `PUT` | `/api/documents/:id` | educator | Rename or set the page layout. Body: `title` and/or `columns` (`auto`, `one`, `two`). |
| `DELETE` | `/api/documents/:id` | educator | Delete the document, its PDF, questions, and responses. |
| `GET` | `/api/documents/:id/pdf` | educator | The PDF file. |
| `GET` | `/api/documents/:id/share` | educator | Current share token. |
| `POST` | `/api/documents/:id/share` | educator | Replace the share token. |
| `GET` | `/api/documents/:id/analytics` | educator | Totals, per-question statistics, per-student rows. |
| `GET` | `/api/documents/:id/text` | educator | Text of each page (`?page=N` for one). |
| `POST` | `/api/documents/:id/questions` | educator | Add a question. |
| `POST` | `/api/documents/:id/questions/import` | educator | Add many questions, all or nothing. Body: `questions`, optional `replace`, `dry_run`. |
| `PUT` | `/api/questions/:id` | educator | Update any subset of a question's fields. |
| `DELETE` | `/api/questions/:id` | educator | Delete a question. |
| `GET` | `/api/documents/share/:token` | | Title and questions, without answer keys. |
| `GET` | `/api/documents/share/:token/pdf` | | The PDF file. |
| `POST` | `/api/sessions` | | Start a student session. Body: `share_token`, optional `student_name`. |
| `GET` | `/api/sessions/:token/progress` | | A session's answers so far. |
| `POST` | `/api/responses` | | Submit an answer. Body: `session_token`, `question_id`, `answer`. |

A question has `page_number`, `question_type` (`multiple_choice` or `open_text`), `question_text`, `is_required`, and `position` (order within the page). Multiple-choice questions also have `options` (2 to 10 strings) and `correct_answer` (the index of the correct option). For open-text questions, `correct_answer` is an optional sample answer. A multiple-choice `answer` is the index of the chosen option.

A question may have an `anchor` placing it on its page: `{"rects": [{"x", "y", "w", "h"}], "quote"}` with rectangles in fractions of the page from the top left. Send `{"quote": "..."}` alone and the server finds the rectangles; `null` makes it a whole-page question. Moving a question to another page without a new anchor clears it.

## Development

```bash
npm run dev   # restart on file changes
npm test      # API tests against a throwaway database
npm run idoc  # command-line tool; see docs/agent-guide.md
```

The tests start the real app on a random port with a temporary database and upload folder, and exercise it over HTTP: authentication, ownership checks between educators, uploads, question validation, anchors and quote search, two-column reading order, bulk import, the student flow, grading, and analytics.

## Deployment

The app is one Node process plus a data folder. Anything that can run `npm install && npm start` and keep a folder on disk will host it.

**Persistent storage matters.** The database and the uploaded PDFs live in `data/`. On hosts with ephemeral filesystems, mount a volume and point `DB_PATH` and `UPLOAD_DIR` at it, or every redeploy starts empty.

**Railway or Render:** create a web service from the repository (build `npm install`, start `npm start`), attach a volume or disk, and set `DB_PATH=/data/interactive-documents.db`, `UPLOAD_DIR=/data/uploads`, and `TRUST_PROXY=1`. Set `JWT_SECRET` to a long random string, or leave it unset to have one generated onto the volume.

**A VPS:**

```bash
git clone https://github.com/gregfitzgerald/interactive-documents.git
cd interactive-documents
npm install --omit=dev
npm install -g pm2
pm2 start server/index.js --name interactive-documents
pm2 save && pm2 startup
```

Put it behind a reverse proxy that terminates HTTPS (Caddy or nginx) and set `TRUST_PROXY=1`. Share links carry the access token in the URL, so serve them over HTTPS.

## Limits

- No LMS or LTI integration, grade export, or shared educator accounts.
- No password reset; there is no email sending.
- Scanned PDFs have no text to select or quote; questions can still be placed on them by drawing a box.
- Column detection handles one and two columns. A three-column page is treated as two; set Columns to One in the editor if a page is read wrong.
- No discussion threads, polls, or replies between students.

## License

[MIT](LICENSE) © 2026 Greg Fitzgerald
