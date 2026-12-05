# Interactive Documents

An open-source, self-hosted alternative to [FeedbackFruits Interactive Documents](https://feedbackfruits.com/interactive-document). An educator uploads a PDF and attaches questions to its pages. Students read one page at a time, answer the questions under each page, and cannot open the next page until the required ones are answered. The educator sees who finished and how every question was answered.

![The educator editor: a PDF page on the left, the questions attached to it on the right](docs/screenshot.png)

## What it does

For educators:

- Upload a PDF and attach multiple-choice or open-response questions to any page.
- Mark each question required (it holds the next page) or optional.
- Reorder, edit, and delete questions; give open-response questions a sample answer that students see after submitting.
- Share one link per document. Students need no account. The link can be replaced at any time.
- Preview the document exactly as a student sees it.
- Analytics: completion rate, the answer distribution for each multiple-choice question, every open response, and a per-student table with each student's answers.

For students:

- Open the link, optionally give a name, and start reading.
- Multiple-choice answers get immediate feedback with the correct choice marked.
- Progress is saved. Reloading or coming back later resumes on the same page with earlier answers intact.
- Works on phones.

| Student view | Analytics |
|---|---|
| ![A student has answered a multiple-choice question incorrectly; the correct choice is marked](docs/screenshot-viewer.png) | ![Completion statistics, answer distributions, and the per-student table](docs/screenshot-analytics.png) |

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
  shared/      styles and PDF rendering used by both
server/
  index.js     starts the server
  app.js       the Express app (imported by the tests)
  config.js    environment and paths
  db.js        schema and migrations
  auth.js      token issuing and the auth middleware
  serialize.js database rows to API payloads
  routes/      auth, documents, questions, responses, analytics
test/          API tests
docs/          screenshots and the sample reading
```

Design decisions worth knowing:

- **Students are sessions, not accounts.** Starting a document creates a random session token that the browser keeps in `localStorage`. That token is the student's identity for that document.
- **The first answer is final.** Submitting again returns the recorded answer unchanged, so a student cannot retry a multiple-choice question after seeing the key, and a retry after a dropped connection is harmless.
- **The answer key never leaves the server early.** Students receive questions without it; the correct choice or sample answer is returned only in the response to their own submission.
- **PDFs are not public files.** They are served only to the owning educator or to a request carrying the document's share token.
- **Gating is a reading aid, not DRM.** The server enforces answer integrity, but a student holding the link can technically fetch the whole PDF. Treat the gate as a prompt to engage, not as access control.

## API

Educator routes need `Authorization: Bearer <token>` from register or login.

| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `POST` | `/api/auth/register` | | Create an educator account. Body: `email`, `password`. |
| `POST` | `/api/auth/login` | | Sign in. Returns `token`. |
| `GET` | `/api/documents` | educator | List documents with question and student counts. |
| `POST` | `/api/documents` | educator | Upload. Multipart fields `title` and `pdf`. |
| `GET` | `/api/documents/:id` | educator | Document and its questions, with answer keys. |
| `PUT` | `/api/documents/:id` | educator | Rename. Body: `title`. |
| `DELETE` | `/api/documents/:id` | educator | Delete the document, its PDF, questions, and responses. |
| `GET` | `/api/documents/:id/pdf` | educator | The PDF file. |
| `GET` | `/api/documents/:id/share` | educator | Current share token. |
| `POST` | `/api/documents/:id/share` | educator | Replace the share token. |
| `GET` | `/api/documents/:id/analytics` | educator | Totals, per-question statistics, per-student rows. |
| `POST` | `/api/documents/:id/questions` | educator | Add a question. |
| `PUT` | `/api/questions/:id` | educator | Update any subset of a question's fields. |
| `DELETE` | `/api/questions/:id` | educator | Delete a question. |
| `GET` | `/api/documents/share/:token` | | Title and questions, without answer keys. |
| `GET` | `/api/documents/share/:token/pdf` | | The PDF file. |
| `POST` | `/api/sessions` | | Start a student session. Body: `share_token`, optional `student_name`. |
| `GET` | `/api/sessions/:token/progress` | | A session's answers so far. |
| `POST` | `/api/responses` | | Submit an answer. Body: `session_token`, `question_id`, `answer`. |

A question has `page_number`, `question_type` (`multiple_choice` or `open_text`), `question_text`, `is_required`, and `position` (order within the page). Multiple-choice questions also have `options` (2 to 10 strings) and `correct_answer` (the index of the correct option). For open-text questions, `correct_answer` is an optional sample answer. A multiple-choice `answer` is the index of the chosen option.

## Development

```bash
npm run dev   # restart on file changes
npm test      # API tests against a throwaway database
```

The tests start the real app on a random port with a temporary database and upload folder, and exercise it over HTTP: authentication, ownership checks between educators, uploads, question validation, the student flow, grading, and analytics.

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
- Pages are drawn to a canvas without a text layer, so page text cannot be selected and is not exposed to screen readers. Questions and controls are ordinary accessible HTML.

## License

[MIT](LICENSE) © 2026 Greg Fitzgerald
