const Database = require('better-sqlite3');
const { dbPath } = require('./config');

const db = new Database(dbPath);

// ─── Performance pragmas ───────────────────────────────────────────────────────
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.pragma('synchronous = NORMAL');

// ─── Schema creation ───────────────────────────────────────────────────────────
db.exec(`
  -- Educators
  CREATE TABLE IF NOT EXISTS educators (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    email        TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    created_at   DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  -- Documents
  CREATE TABLE IF NOT EXISTS documents (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    educator_id  INTEGER NOT NULL REFERENCES educators(id) ON DELETE CASCADE,
    title        TEXT NOT NULL,
    filename     TEXT NOT NULL,
    share_token  TEXT UNIQUE NOT NULL,
    columns      TEXT NOT NULL DEFAULT 'auto',  -- page layout: 'auto' (detect), 'one', or 'two'
    created_at   DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  -- Questions
  CREATE TABLE IF NOT EXISTS questions (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    document_id    INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    page_number    INTEGER NOT NULL,
    question_type  TEXT NOT NULL CHECK(question_type IN ('multiple_choice', 'open_text')),
    question_text  TEXT NOT NULL,
    options        TEXT,    -- JSON array for MC options
    correct_answer TEXT,    -- MC: index into options, as a string; open_text: optional model answer
    is_required    INTEGER NOT NULL DEFAULT 1,  -- 1 = gates progress
    position       INTEGER NOT NULL,            -- order within page
    anchor         TEXT,    -- JSON { rects, quote? } locating the question on its page; NULL = whole page
    created_at     DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  -- Student Sessions
  CREATE TABLE IF NOT EXISTS student_sessions (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    document_id   INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    session_token TEXT UNIQUE NOT NULL,
    student_name  TEXT,     -- optional, self-reported
    started_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
    last_active   DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  -- Responses
  CREATE TABLE IF NOT EXISTS responses (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id   INTEGER NOT NULL REFERENCES student_sessions(id) ON DELETE CASCADE,
    question_id  INTEGER NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
    answer       TEXT NOT NULL,   -- MC: chosen option index, as a string; open_text: the text
    is_correct   INTEGER,   -- NULL for open_text; 1/0 for multiple_choice
    submitted_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(session_id, question_id)  -- one answer per question per session
  );

  -- Tutor conversation, one thread per student session
  CREATE TABLE IF NOT EXISTS tutor_messages (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id  INTEGER NOT NULL REFERENCES student_sessions(id) ON DELETE CASCADE,
    role        TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
    kind        TEXT NOT NULL DEFAULT 'chat',  -- 'chat', or 'event' for a line the app wrote (an answer handed in, a quick check answered)
    content     TEXT NOT NULL,
    question_id INTEGER REFERENCES questions(id) ON DELETE SET NULL,  -- set while checking understanding of that question
    quiz_id     INTEGER,
    created_at  DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  -- Quick-check questions the tutor asked
  CREATE TABLE IF NOT EXISTS tutor_quizzes (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id    INTEGER NOT NULL REFERENCES student_sessions(id) ON DELETE CASCADE,
    question      TEXT NOT NULL,
    options       TEXT NOT NULL,   -- JSON array
    correct_index INTEGER NOT NULL,
    explanation   TEXT NOT NULL,
    answer        INTEGER,         -- chosen option index; NULL until answered
    created_at    DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE INDEX IF NOT EXISTS idx_tutor_messages_session ON tutor_messages(session_id);
  CREATE INDEX IF NOT EXISTS idx_tutor_quizzes_session  ON tutor_quizzes(session_id);

  -- ─── Indexes ────────────────────────────────────────────────────────────────
  CREATE INDEX IF NOT EXISTS idx_documents_educator    ON documents(educator_id);
  CREATE INDEX IF NOT EXISTS idx_documents_share_token ON documents(share_token);
  CREATE INDEX IF NOT EXISTS idx_questions_document    ON questions(document_id);
  CREATE INDEX IF NOT EXISTS idx_questions_page        ON questions(document_id, page_number);
  CREATE INDEX IF NOT EXISTS idx_sessions_document     ON student_sessions(document_id);
  CREATE INDEX IF NOT EXISTS idx_sessions_token        ON student_sessions(session_token);
  CREATE INDEX IF NOT EXISTS idx_responses_session     ON responses(session_id);
  CREATE INDEX IF NOT EXISTS idx_responses_question    ON responses(question_id);
`);

// ─── Migrations for databases created by earlier versions ─────────────────────
function hasColumn(table, column) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === column);
}

if (!hasColumn('student_sessions', 'student_name')) {
  db.exec('ALTER TABLE student_sessions ADD COLUMN student_name TEXT');
}

if (!hasColumn('documents', 'columns')) {
  db.exec("ALTER TABLE documents ADD COLUMN columns TEXT NOT NULL DEFAULT 'auto'");
}

if (!hasColumn('questions', 'anchor')) {
  db.exec('ALTER TABLE questions ADD COLUMN anchor TEXT');
}

const additions = [
  ['documents', 'tutor', 'INTEGER NOT NULL DEFAULT 1'],        // AI tutor offered to students
  ['documents', 'leaderboard', 'INTEGER NOT NULL DEFAULT 0'],  // students see each other's points
  ['questions', 'ai_check', 'INTEGER NOT NULL DEFAULT 0'],     // open question: tutor confirms understanding before the reading continues
  ['responses', 'check_status', 'TEXT'],                       // NULL, 'pending', 'understood', or 'moved_on'
  ['responses', 'check_note', 'TEXT'],                         // the tutor's one-line note for the educator
];
for (const [table, column, type] of additions) {
  if (!hasColumn(table, column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
}

if (process.env.NODE_ENV !== 'test') {
  console.log(`[db] SQLite ready at ${dbPath}`);
}

module.exports = db;
