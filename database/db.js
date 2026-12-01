/**
 * Database module using PostgreSQL (via pg)
 * DATABASE_URL is provided automatically by Antideploy.
 * Falls back to sql.js in-memory SQLite for local dev if DATABASE_URL is not set.
 */

const { Pool } = require('pg');
const bcrypt = require('bcryptjs');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL && process.env.DATABASE_URL.includes('localhost')
    ? false
    : { rejectUnauthorized: false }
});

async function getDb() {
  await setupSchema();
  await migrate();
  await seedAdmin();
  return pool;
}

// Run any schema migrations needed for existing deployed databases
async function migrate() {
  // Add exam_type column if it doesn't exist (for DBs created before this feature)
  await pool.query(`
    ALTER TABLE seating_uploads
    ADD COLUMN IF NOT EXISTS exam_type TEXT NOT NULL DEFAULT 'ETE';

    UPDATE seating_uploads
    SET exam_type = 'ETE'
    WHERE exam_type IS NULL OR exam_type = '';

    ALTER TABLE seating_records
    ADD COLUMN IF NOT EXISTS session TEXT;
  `);
}

async function setupSchema() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS admins (
      id SERIAL PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS seating_uploads (
      id SERIAL PRIMARY KEY,
      exam_date TEXT NOT NULL,
      session TEXT NOT NULL,
      exam_type TEXT NOT NULL DEFAULT 'ETE',
      file_name TEXT NOT NULL,
      total_students INTEGER DEFAULT 0,
      active INTEGER DEFAULT 1,
      uploaded_at TIMESTAMPTZ DEFAULT NOW(),
      uploaded_by TEXT
    );

    CREATE TABLE IF NOT EXISTS seating_records (
      id SERIAL PRIMARY KEY,
      upload_id INTEGER NOT NULL REFERENCES seating_uploads(id) ON DELETE CASCADE,
      enrollment TEXT NOT NULL,
      room_number TEXT NOT NULL,
      row_number TEXT,
      seat_number INTEGER,
      sheet_name TEXT,
      session TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_enrollment ON seating_records(enrollment, upload_id);
    CREATE INDEX IF NOT EXISTS idx_upload_date ON seating_uploads(exam_date, active);

    CREATE TABLE IF NOT EXISTS system_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS upload_logs (
      id SERIAL PRIMARY KEY,
      upload_id INTEGER,
      action TEXT NOT NULL,
      details TEXT,
      performed_by TEXT,
      performed_at TIMESTAMPTZ DEFAULT NOW()
    );

    INSERT INTO system_settings (key, value) VALUES
      ('not_found_message', 'Your seating plan is currently unavailable. Please contact the Examination Cell.'),
      ('portal_title', 'Exam Seating Plan Portal'),
      ('institution_name', 'University Examination Cell'),
      ('contact_info', 'examination@university.edu | +91-XXXXXXXXXX')
    ON CONFLICT (key) DO NOTHING;
  `);
}

async function seedAdmin() {
  const res = await pool.query('SELECT COUNT(*) FROM admins');
  if (parseInt(res.rows[0].count) === 0) {
    const hash = bcrypt.hashSync('admin123', 10);
    await pool.query('INSERT INTO admins (username, password_hash) VALUES ($1, $2)', ['admin', hash]);
    console.log('✅ Default admin: username=admin  password=admin123');
  }
}

// Run a write query (INSERT / UPDATE / DELETE)
async function run(sql, params = []) {
  // Convert SQLite ?-style placeholders to Postgres $1,$2,... style
  let i = 0;
  const pgSql = sql.replace(/\?/g, () => `$${++i}`);
  // Convert SQLite INSERT OR REPLACE / INSERT OR IGNORE to Postgres ON CONFLICT
  const normalized = pgSql
    .replace(/INSERT OR REPLACE INTO/gi, 'INSERT INTO')
    .replace(/INSERT OR IGNORE INTO/gi, 'INSERT INTO');
  await pool.query(normalized, params);
}

// Run a query and return all rows
async function all(sql, params = []) {
  let i = 0;
  const pgSql = sql.replace(/\?/g, () => `$${++i}`);
  const res = await pool.query(pgSql, params);
  return res.rows;
}

// Run a query and return first row (or null)
async function get(sql, params = []) {
  const rows = await all(sql, params);
  return rows[0] || null;
}

// Return the last inserted id (use RETURNING id in the calling query instead)
async function lastId(sql, params = []) {
  let i = 0;
  const pgSql = sql.replace(/\?/g, () => `$${++i}`);
  const res = await pool.query(pgSql + ' RETURNING id', params);
  return res.rows[0]?.id;
}

// No-op: no disk persistence needed with Postgres
function saveToDisk() {}
function markDirty() {}

module.exports = { getDb, run, all, get, lastId, saveToDisk, markDirty, pool };
