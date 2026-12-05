# Writing questions with a script or an AI agent

Everything the editor does to a document's questions can also be done from the command line, so a script or an AI agent can read a PDF and annotate it. The tool is `scripts/idoc.js`; it talks to a running server over the same API the editor uses.

## The loop

1. Start the server (`npm start`).
2. Find or upload the document: `node scripts/idoc.js docs` or `node scripts/idoc.js upload reading.pdf --title "Week 3 reading"`. Both print the document `id`.
3. Read it: `node scripts/idoc.js text <id>` prints the text of every page under a `===== Page N of M =====` heading. Add `--page N` for one page.
4. Write the questions to a JSON file in the format below.
5. Check them: `node scripts/idoc.js import <id> questions.json --dry-run`. Fix whatever it reports.
6. Store them: `node scripts/idoc.js import <id> questions.json`. Add `--replace` to delete the document's existing questions first (this also deletes any student answers to them).
7. Get the student link: `node scripts/idoc.js link <id>`.

An import is all or nothing. If any question is invalid, nothing is stored, and each problem is listed with the position of the question in the file (counting from 0).

`node scripts/idoc.js questions <id>` prints the current questions in the same format, so a set can be saved, edited, and imported again with `--replace`.

## Signing in

On the machine that hosts the server, no password is needed: the tool reads the server's data folder and acts as the educator account. With more than one account, name the one to use.

| Variable | Meaning |
|---|---|
| `IDOC_EMAIL` | The educator account to act as. Not needed when only one account exists. |
| `IDOC_URL` | Server address. Defaults to `http://localhost:` plus the port in `.env` (3000 if unset). |
| `IDOC_TOKEN` | A sign-in token from `POST /api/auth/login`. Use this to reach a server on another machine; with it, the data folder is not read. |

## Question format

The file holds `{"questions": [...]}` or a bare array, at most 200 questions.

```json
{
  "questions": [
    {
      "page_number": 1,
      "question_type": "multiple_choice",
      "question_text": "What does an exam ask you to do?",
      "options": ["Recognize a sentence", "Produce the idea yourself", "Reread the chapter"],
      "correct_answer": 1,
      "anchor": { "quote": "Producing the idea yourself, with the book closed, is what an exam asks for" }
    },
    {
      "page_number": 1,
      "question_type": "open_text",
      "question_text": "State the core claim in your own words.",
      "correct_answer": "Recalling information strengthens memory more than restudying it.",
      "anchor": { "rects": [{ "x": 0.12, "y": 0.53, "w": 0.77, "h": 0.10 }] }
    },
    {
      "page_number": 2,
      "question_type": "open_text",
      "question_text": "What surprised you on this page?",
      "is_required": false
    }
  ]
}
```

| Field | Required | Meaning |
|---|---|---|
| `page_number` | yes | Page the question belongs to, from 1. |
| `question_type` | yes | `multiple_choice` or `open_text`. |
| `question_text` | yes | Up to 2000 characters. |
| `options` | multiple choice | 2 to 10 choices, each up to 500 characters. |
| `correct_answer` | multiple choice | Index of the correct choice, counting from 0. For `open_text` it is an optional sample answer shown to the student after they submit. |
| `is_required` | no | Defaults to `true`. A required question must be answered before the student can read further. |
| `ai_check` | no | `open_text` only; defaults to `false`. When `true` and the document's tutor is on, the tutor talks with the student after they answer and the reading waits until it confirms they understood (or until three follow-ups have gone by). Give a `correct_answer` sample so the tutor knows what understanding looks like. |
| `anchor` | no | Where on the page the question sits. Without it the question is about the whole page. |

## Anchors

An anchor ties a question to a spot on its page. Students see the spot highlighted with the question's number. While a required anchored question is unanswered, the page is cut off just below its anchor, so place each one right after the passage the student needs to have read.

There are two ways to give one:

- **Quote the passage:** `{"quote": "..."}`. The server finds the words on the page and works out where they are. Copy the words from the `text` output. Differences in capitalization, spacing, line breaks, hyphenation at line ends, and curly versus straight quotes are ignored; different words are not. If the same words appear more than once on the page, add `"occurrence": 1` for the second match, `2` for the third, and so on. Keep quotes to a sentence or two: the highlight covers every line quoted.
- **Give a rectangle:** `{"rects": [{"x": 0.12, "y": 0.53, "w": 0.77, "h": 0.10}]}`. Each number is a fraction of the page, measured from the top left corner: `x` and `w` across the width, `y` and `h` down the height. Use this for figures, tables, and scanned pages that have no text.

Questions on a page are shown in reading order: anchored ones first, then whole-page ones in file order. The order of the file does not matter for anchored questions; the server works it out from where each anchor is.

Two-column pages are detected automatically. On one, reading order is anything above the columns, then the left column top to bottom, then the right column, then anything below. A required question in the left column holds back the rest of the left column and the whole right column; one in the right column holds back only what follows it there. `GET /api/documents/:id` reports a `zone` of `left`, `right`, or `full` for each anchored question and a `layouts` entry for each two-column page, which is a quick way to confirm the server read the page the way you expect. If it did not, set the layout with `PUT /api/documents/:id` and `{"columns": "one"}` or `"two"`.

## Drafting with the server's own AI

If the server has Anthropic credentials (see "AI features" in the README), it can draft questions itself: `POST /api/documents/:id/ai/questions` with `{"page_number": 1, "count": 3, "kind": "mixed"}` returns `{"drafts": [...]}` in the question format above, each with a quote anchor when the passage was found on the page. Nothing is stored; review the drafts and send the ones worth keeping to the import route. An agent writing questions itself does not need this.

## Document settings

`PUT /api/documents/:id` with any of `{"tutor": false}` (hide the tutor from students; tutor checks are then skipped) and `{"leaderboard": true}` (show students a leaderboard). The tutor is on by default and the leaderboard off.

## Practical notes

- A scanned PDF has no text. `text` prints empty pages and quotes cannot be found; use rectangles, or run the PDF through OCR first.
- Multi-column pages come out of `text` in the order the PDF stores them, which is usually but not always reading order. Quotes still match as long as the words are consecutive in that output.
- Editing a question after students have answered it has consequences: see the warning in the editor's question dialog. `--replace` discards all answers.
- The underlying routes are `GET /api/documents/:id/text` and `POST /api/documents/:id/questions/import` (body: `questions`, optional `replace` and `dry_run`). See the API table in the README.
