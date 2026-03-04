# Interactive Documents — Product Requirements Document

## Overview

An open-source alternative to FeedbackFruits Interactive Documents. Educators upload PDFs and embed questions at specific points in the document. Students must answer each question before the next section unlocks. Designed to be self-hosted on any website.

## Goals

- Give educators a free, self-hostable tool to create gated interactive documents
- Improve student engagement with reading material by requiring active comprehension checks
- Provide educators with analytics on student progress and question performance
- Be simple enough to deploy on a basic Node.js host (Railway, Render, VPS, etc.)

## Tech Stack

- **Backend:** Node.js + Express
- **Database:** SQLite (via better-sqlite3) — simple, no external DB required
- **PDF rendering:** PDF.js
- **Frontend:** Vanilla JS + HTML/CSS (no framework — keeps it simple and portable)
- **Auth:** JWT-based (educators get accounts; students can be anonymous or use a simple code)

## User Roles

### Educator
- Registers/logs in
- Uploads PDF documents
- Views document page by page in an editor
- Places question overlays at specific pages
- Configures which questions are required (gate) vs optional
- Views analytics: student progress, question completion rates, answer distributions

### Student
- Accesses a document via a share link (no account required for MVP)
- Views PDF page by page
- Encounters question breaks at gated points
- Must answer before scrolling further
- Progress is saved (by session/local storage for MVP, or simple token)

## Features — Beta Scope

### Educator Editor
1. Upload PDF (stored server-side)
2. Page-by-page PDF viewer (PDF.js)
3. "Add question" button per page
4. Question types: Multiple Choice, Open Text
5. Toggle: "Gate progress on this question" (yes/no)
6. Save/edit/delete questions
7. Generate shareable student link
8. Analytics view: per-student progress table, per-question answer distribution

### Student Viewer
1. Access document via share link
2. PDF rendered page by page (scroll within page, click to advance)
3. Question break overlay appears at gated pages
4. Student submits answer → next section unlocks
5. Progress persists within session
6. Cannot download/skip (honor system for MVP; no DRM)

### Backend API
- `POST /api/auth/register` — educator registration
- `POST /api/auth/login` — educator login
- `GET/POST /api/documents` — list/upload documents
- `GET /api/documents/:id` — get document with questions
- `POST /api/documents/:id/questions` — add question
- `PUT /api/questions/:id` — edit question
- `DELETE /api/questions/:id` — delete question
- `POST /api/responses` — submit student answer
- `GET /api/documents/:id/analytics` — educator analytics
- `GET /api/documents/:id/share` — get/generate share token

## Data Schema (SQLite)

```sql
-- Educators
CREATE TABLE educators (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- Documents
CREATE TABLE documents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  educator_id INTEGER REFERENCES educators(id),
  title TEXT NOT NULL,
  filename TEXT NOT NULL,
  share_token TEXT UNIQUE NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- Questions
CREATE TABLE questions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  document_id INTEGER REFERENCES documents(id),
  page_number INTEGER NOT NULL,
  question_type TEXT NOT NULL, -- 'multiple_choice' | 'open_text'
  question_text TEXT NOT NULL,
  options TEXT, -- JSON array for MC options
  correct_answer TEXT, -- for MC: index; for open: optional model answer
  is_required INTEGER DEFAULT 1, -- 1 = gates progress
  position INTEGER NOT NULL, -- order within page
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- Student Sessions
CREATE TABLE student_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  document_id INTEGER REFERENCES documents(id),
  session_token TEXT UNIQUE NOT NULL,
  started_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  last_active DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- Responses
CREATE TABLE responses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER REFERENCES student_sessions(id),
  question_id INTEGER REFERENCES questions(id),
  answer TEXT NOT NULL,
  is_correct INTEGER, -- NULL for open text
  submitted_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
```

## Directory Structure

```
interactive-documents/
├── server/
│   ├── index.js           # Express app entry point
│   ├── db.js              # SQLite setup + schema
│   ├── auth.js            # JWT middleware
│   ├── routes/
│   │   ├── auth.js
│   │   ├── documents.js
│   │   ├── questions.js
│   │   ├── responses.js
│   │   └── analytics.js
│   └── uploads/           # stored PDFs
├── client/
│   ├── editor/
│   │   ├── index.html     # Educator editor UI
│   │   ├── editor.js
│   │   └── editor.css
│   └── viewer/
│       ├── index.html     # Student viewer UI
│       ├── viewer.js
│       └── viewer.css
├── package.json
├── .env.example
├── README.md
└── .night-shift/
    └── progress.json
```

## Non-Goals (Post-Beta)

- LMS/LTI integration (Brightspace, Canvas, Moodle)
- Discussion threads
- Peer review
- Video/audio documents
- Grade export
- Advanced analytics
- Multi-user educator teams

## Success Criteria for Beta

- Educator can upload a PDF, add 3+ questions, share a link
- Student can open link, read to first question, answer it, continue reading
- Progress is saved across page refreshes
- Educator can see which students completed the document and their answers
- Deployable with `npm install && npm start` on a fresh machine
