/**
 * Exam Seating Plan Management Platform
 * Backend: Node.js + Express + PostgreSQL (Antideploy)
 */

require('dotenv').config();
const express = require('express');
const path = require('path');
const multer = require('multer');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const cors = require('cors');
const { getDb, run, all, get, saveToDisk, pool } = require('./database/db');
const { parseExcelBuffer } = require('./parseExcel');
const { parseMidSemBuffer } = require('./parseMidSem');
const { parseEte5ShiftsBuffer } = require('./parseEte5Shifts');

const app = express();
const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'examseating_jwt_secret_change_in_production';

// ─── Middleware ────────────────────────────────────────────────────────────────
// Restrict CORS to the deployed origin only (no open wildcard)
const allowedOrigins = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(',').map(o => o.trim())
  : ['https://exam-seating.antideploy.app'];

app.use(cors({
  origin: (origin, callback) => {
    // Allow requests with no origin (mobile apps, curl, server-to-server)
    if (!origin) return callback(null, true);
    if (allowedOrigins.includes(origin)) return callback(null, true);
    callback(new Error(`CORS: origin ${origin} not allowed`));
  },
  credentials: true
}));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use((req, res, next) => {
  if (req.path === '/' || req.path.endsWith('.html') || req.path.startsWith('/api/')) {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  }
  next();
});
app.use(express.static(path.join(__dirname, 'public')));

// ─── File Upload Config (memory storage — no local disk) ──────────────────────
const upload = multer({
  storage: multer.memoryStorage(),
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (['.xlsx', '.xls', '.pdf'].includes(ext)) cb(null, true);
    else cb(new Error('Only Excel (.xlsx, .xls) or PDF (.pdf) files are allowed'));
  },
  limits: { fileSize: 30 * 1024 * 1024 } // 30 MB
});

// ─── Auth Middleware ───────────────────────────────────────────────────────────
function authMiddleware(req, res, next) {
  const header = req.headers['authorization'];
  if (!header) return res.status(401).json({ error: 'Authorization header missing' });
  const token = header.startsWith('Bearer ') ? header.slice(7) : header;
  try {
    req.admin = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: 'Invalid or expired token' });
  }
}

// ─── STUDENT API ──────────────────────────────────────────────────────────────

/**
 * GET /api/search?enrollment=XXX&date=YYYY-MM-DD
 * Public: No auth required
 */
app.get('/api/search', async (req, res) => {
  try {
    const { enrollment, date } = req.query;
    if (!enrollment || !enrollment.trim()) {
      return res.status(400).json({ error: 'Enrollment number is required' });
    }

    const enroll = enrollment.trim().toUpperCase();

    let searchDate;
    if (date && date.trim()) {
      searchDate = date.trim();
    } else {
      const now = new Date();
      const ist = new Date(now.getTime() + (5.5 * 60 * 60 * 1000));
      searchDate = ist.toISOString().split('T')[0];
    }

    const uploads = await all(
      `SELECT * FROM seating_uploads WHERE exam_date = ? AND active = 1 ORDER BY uploaded_at DESC`,
      [searchDate]
    );

    if (uploads.length === 0) {
      const msg = await get(`SELECT value FROM system_settings WHERE key = 'not_found_message'`);
      return res.json({
        found: false,
        searchDate,
        message: msg ? msg.value : 'No active seating plan found for this date.'
      });
    }

    const uploadIds = uploads.map(u => u.id);
    const placeholders = uploadIds.map((_, i) => `$${i + 2}`).join(',');

    const recordsRes = await pool.query(
      `SELECT r.*, u.exam_date, COALESCE(r.session, u.session) AS effective_session, u.exam_type
       FROM seating_records r
       JOIN seating_uploads u ON r.upload_id = u.id
       WHERE UPPER(r.enrollment) = $1 AND r.upload_id IN (${placeholders})
       ORDER BY r.id ASC`,
      [enroll, ...uploadIds]
    );

    if (recordsRes.rows.length === 0) {
      return res.json({ found: false, searchDate, message: 'Enrollment number not found in the seating plan.' });
    }

    const formatRecord = (rec) => {
      const rawExamType = rec.exam_type || '';
      const isMidSem = /mid/i.test(rawExamType);
      const isEte5 = rawExamType === 'ETE_5_SHIFTS' || /5[\s_]*shift/i.test(rawExamType);
      const examTypeFormatted = isEte5 ? 'ETE 5 SHIFTS' : (isMidSem ? 'MID SEMESTER' : 'ETE');
      const examTypeCode = isEte5 ? 'ETE_5_SHIFTS' : (isMidSem ? 'MID_SEM' : 'ETE');

      return {
        found: true,
        enrollment: rec.enrollment,
        room: rec.room_number,
        room_number: rec.room_number,
        row: rec.row_number,
        row_number: rec.row_number,
        seat: rec.seat_number,
        seat_number: rec.seat_number,
        course: rec.sheet_name,
        sheet_name: rec.sheet_name,
        exam_date: rec.exam_date,
        session: rec.effective_session,
        exam_type: examTypeFormatted,
        exam_type_code: examTypeCode,
        exam_type_display: examTypeFormatted
      };
    };

    const matches = recordsRes.rows.map(formatRecord);
    const primary = matches[0];
    res.json({
      ...primary,
      matches
    });
  } catch (err) {
    console.error('Search error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * GET /api/active-dates
 * Returns list of dates that have active seating plans
 */
app.get('/api/active-dates', async (req, res) => {
  try {
    const dates = await all(
      `SELECT DISTINCT exam_date FROM seating_uploads WHERE active = 1 ORDER BY exam_date DESC`
    );
    res.json(dates.map(d => d.exam_date));
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ─── ADMIN AUTH ───────────────────────────────────────────────────────────────

/**
 * POST /api/admin/login
 */
app.post('/api/admin/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    if (!username || !password) return res.status(400).json({ error: 'Username and password required' });

    const admin = await get(`SELECT * FROM admins WHERE username = ?`, [username]);
    if (!admin || !bcrypt.compareSync(password, admin.password_hash)) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const token = jwt.sign({ id: admin.id, username: admin.username }, JWT_SECRET, { expiresIn: '8h' });
    res.json({ token, username: admin.username });
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ─── ADMIN API (all require JWT) ──────────────────────────────────────────────

/**
 * POST /api/admin/upload
 * Upload and parse an Excel or PDF seating plan
 * Body fields: exam_date, session, exam_type ('ETE' | 'MID_SEM' | 'ETE_5_SHIFTS')
 */
app.post('/api/admin/upload', authMiddleware, upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    const { exam_date, session, exam_type } = req.body;
    const ext = path.extname(req.file.originalname).toLowerCase();

    let examType = 'ETE';
    if (exam_type === 'ETE_5_SHIFTS' || (exam_type && /5[\s_]*shift/i.test(exam_type)) || ext === '.pdf') {
      examType = 'ETE_5_SHIFTS';
    } else if (exam_type === 'MID_SEM' || (exam_type && /mid/i.test(exam_type))) {
      examType = 'MID_SEM';
    }

    if (examType !== 'ETE_5_SHIFTS' && (!exam_date || !session)) {
      return res.status(400).json({ error: 'exam_date and session are required' });
    }
    if (examType === 'ETE_5_SHIFTS' && ext !== '.pdf') {
      return res.status(400).json({ error: 'Please upload a PDF (.pdf) file for ETE 5 shifts.' });
    }
    if (examType !== 'ETE_5_SHIFTS' && ext === '.pdf') {
      return res.status(400).json({ error: 'PDF files are only supported for ETE 5 shifts.' });
    }

    // Dispatch to the chosen parser
    let parsed;
    let uploadDate = exam_date;
    let uploadSession = session;
    let skippedSheets = [];

    if (examType === 'ETE_5_SHIFTS') {
      parsed = await parseEte5ShiftsBuffer(req.file.buffer, req.file.originalname);
      skippedSheets = parsed.skippedPages || [];
      if (!uploadDate && parsed.examDate) uploadDate = parsed.examDate;
      if (!uploadDate) return res.status(400).json({ error: 'exam_date is required' });
      const shifts = parsed.sessions || [];
      uploadSession = shifts.length > 0
        ? `${shifts.length} Shifts (${shifts.map(s => s.split(' ')[0]).join(', ')})`
        : (session || 'All Shifts');
    } else if (examType === 'MID_SEM') {
      parsed = parseMidSemBuffer(req.file.buffer, req.file.originalname);
      if (parsed.records.length === 0) {
        const alt = parseExcelBuffer(req.file.buffer, req.file.originalname);
        if (alt.records.length > 0) {
          parsed = alt;
          examType = 'ETE';
        }
      }
      skippedSheets = parsed.skippedSheets || [];
    } else {
      parsed = parseExcelBuffer(req.file.buffer, req.file.originalname);
      if (parsed.records.length === 0) {
        const alt = parseMidSemBuffer(req.file.buffer, req.file.originalname);
        if (alt.records.length > 0) {
          parsed = alt;
          examType = 'MID_SEM';
        }
      }
      skippedSheets = parsed.skippedSheets || [];
    }
    const { records } = parsed;

    if (records.length === 0) {
      return res.status(400).json({ error: 'No seating records found in the uploaded file.', skippedSheets });
    }

    // Insert upload record and get id
    const uploadRow = await get(
      `INSERT INTO seating_uploads (exam_date, session, exam_type, file_name, total_students, uploaded_by)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [uploadDate, uploadSession, examType, req.file.originalname, records.length, req.admin.username]
    );
    const uploadId = uploadRow.id;

    // Batch insert seating records in chunks of 200 for fast Postgres performance
    const CHUNK_SIZE = 200;
    for (let i = 0; i < records.length; i += CHUNK_SIZE) {
      const chunk = records.slice(i, i + CHUNK_SIZE);
      const values = [];
      const placeholders = chunk.map((r, idx) => {
        const base = idx * 7;
        values.push(uploadId, r.enrollment, r.room_number, r.row_number, r.seat_number, r.sheet_name, r.session || null);
        return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7})`;
      }).join(', ');

      await pool.query(
        `INSERT INTO seating_records (upload_id, enrollment, room_number, row_number, seat_number, sheet_name, session)
         VALUES ${placeholders}`,
        values
      );
    }

    // Log the upload
    await pool.query(
      `INSERT INTO upload_logs (upload_id, action, details, performed_by)
       VALUES ($1, 'UPLOAD', $2, $3)`,
      [uploadId, `[${examType}] Parsed ${records.length} records from ${req.file.originalname}. Skipped: ${skippedSheets.join(', ')}`, req.admin.username]
    );

    res.json({
      success: true,
      upload_id: uploadId,
      exam_type: examType,
      total_records: records.length,
      rooms: [...new Set(records.map(r => r.room_number))].length,
      skipped_sheets: skippedSheets,
      message: `Successfully uploaded ${records.length} seating records across ${[...new Set(records.map(r => r.room_number))].length} rooms.`
    });
  } catch (err) {
    console.error('Upload error:', err);
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/admin/uploads
 */
app.get('/api/admin/uploads', authMiddleware, async (req, res) => {
  try {
    const uploads = await all(
      `SELECT u.*, COUNT(r.id) as student_count
       FROM seating_uploads u
       LEFT JOIN seating_records r ON r.upload_id = u.id
       GROUP BY u.id
       ORDER BY u.uploaded_at DESC`
    );
    res.json(uploads);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * PATCH /api/admin/uploads/:id/toggle
 */
app.patch('/api/admin/uploads/:id/toggle', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const upload = await get(`SELECT * FROM seating_uploads WHERE id = ?`, [id]);
    if (!upload) return res.status(404).json({ error: 'Upload not found' });

    const newActive = upload.active === 1 ? 0 : 1;
    await run(`UPDATE seating_uploads SET active = ? WHERE id = ?`, [newActive, id]);
    await pool.query(
      `INSERT INTO upload_logs (upload_id, action, details, performed_by) VALUES ($1, $2, $3, $4)`,
      [id, newActive ? 'ACTIVATE' : 'DEACTIVATE', `Plan ${newActive ? 'activated' : 'deactivated'}`, req.admin.username]
    );
    res.json({ success: true, active: newActive });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * DELETE /api/admin/uploads/:id
 */
app.delete('/api/admin/uploads/:id', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const upload = await get(`SELECT * FROM seating_uploads WHERE id = ?`, [id]);
    if (!upload) return res.status(404).json({ error: 'Upload not found' });

    await run(`DELETE FROM seating_records WHERE upload_id = ?`, [id]);
    await run(`DELETE FROM seating_uploads WHERE id = ?`, [id]);
    await pool.query(
      `INSERT INTO upload_logs (upload_id, action, details, performed_by) VALUES ($1, 'DELETE', $2, $3)`,
      [id, `Deleted plan: ${upload.file_name} (${upload.exam_date} ${upload.session})`, req.admin.username]
    );
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/admin/search?enrollment=XXX&date=YYYY-MM-DD
 * Admin manual search (searches ALL plans)
 */
app.get('/api/admin/search', authMiddleware, async (req, res) => {
  try {
    const { enrollment, date } = req.query;
    if (!enrollment) return res.status(400).json({ error: 'Enrollment required' });

    const enroll = enrollment.trim().toUpperCase();
    let query = `SELECT r.*, u.exam_date, COALESCE(r.session, u.session) AS session, u.exam_type, u.active, u.file_name
                 FROM seating_records r
                 JOIN seating_uploads u ON r.upload_id = u.id
                 WHERE UPPER(r.enrollment) = $1`;
    const params = [enroll];

    if (date) {
      query += ` AND u.exam_date = $2`;
      params.push(date);
    }
    query += ` ORDER BY u.exam_date DESC LIMIT 50`;

    const results = await pool.query(query, params);
    res.json(results.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/admin/stats
 */
app.get('/api/admin/stats', authMiddleware, async (req, res) => {
  try {
    const [tu, au, ts, tr] = await Promise.all([
      pool.query(`SELECT COUNT(*) as cnt FROM seating_uploads`),
      pool.query(`SELECT COUNT(*) as cnt FROM seating_uploads WHERE active = 1`),
      pool.query(`SELECT COUNT(*) as cnt FROM seating_records`),
      pool.query(`SELECT COUNT(DISTINCT room_number) as cnt FROM seating_records`)
    ]);

    const now = new Date();
    const ist = new Date(now.getTime() + (5.5 * 60 * 60 * 1000));
    const today = ist.toISOString().split('T')[0];

    const todayPlan = await get(
      `SELECT * FROM seating_uploads WHERE exam_date = ? AND active = 1 LIMIT 1`, [today]
    );
    const recentLogs = await all(`SELECT * FROM upload_logs ORDER BY performed_at DESC LIMIT 10`);

    res.json({
      totalUploads: parseInt(tu.rows[0].cnt),
      activeUploads: parseInt(au.rows[0].cnt),
      totalStudents: parseInt(ts.rows[0].cnt),
      totalRooms: parseInt(tr.rows[0].cnt),
      todayPlan,
      recentLogs,
      today
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/admin/settings
 */
app.get('/api/admin/settings', authMiddleware, async (req, res) => {
  try {
    const rows = await all(`SELECT key, value FROM system_settings`);
    const settings = {};
    rows.forEach(r => settings[r.key] = r.value);
    res.json(settings);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/admin/settings
 */
app.post('/api/admin/settings', authMiddleware, async (req, res) => {
  try {
    const { key, value } = req.body;
    if (!key || value === undefined) return res.status(400).json({ error: 'key and value required' });
    await pool.query(
      `INSERT INTO system_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2`,
      [key, value]
    );
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/admin/logs
 */
app.get('/api/admin/logs', authMiddleware, async (req, res) => {
  try {
    const logs = await all(
      `SELECT l.*, u.exam_date, u.session FROM upload_logs l
       LEFT JOIN seating_uploads u ON l.upload_id = u.id
       ORDER BY l.performed_at DESC LIMIT 100`
    );
    res.json(logs);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/admin/rooms?upload_id=X
 */
app.get('/api/admin/rooms', authMiddleware, async (req, res) => {
  try {
    const { upload_id } = req.query;
    if (!upload_id) return res.status(400).json({ error: 'upload_id required' });
    const rooms = await all(
      `SELECT room_number, COUNT(*) as count FROM seating_records WHERE upload_id = ? GROUP BY room_number ORDER BY room_number`,
      [upload_id]
    );
    res.json(rooms);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/admin/change-password
 */
app.post('/api/admin/change-password', authMiddleware, async (req, res) => {
  try {
    const { current_password, new_password } = req.body;
    if (!current_password || !new_password) return res.status(400).json({ error: 'Both fields required' });
    if (new_password.length < 6) return res.status(400).json({ error: 'New password must be at least 6 characters' });

    const admin = await get(`SELECT * FROM admins WHERE id = ?`, [req.admin.id]);
    if (!bcrypt.compareSync(current_password, admin.password_hash)) {
      return res.status(401).json({ error: 'Current password is incorrect' });
    }

    const newHash = bcrypt.hashSync(new_password, 10);
    await run(`UPDATE admins SET password_hash = ? WHERE id = ?`, [newHash, req.admin.id]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Catch-all: Serve frontend ────────────────────────────────────────────────
app.get('*', (req, res) => {
  if (req.path.startsWith('/admin')) {
    res.sendFile(path.join(__dirname, 'public', 'admin', 'index.html'));
  } else {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
  }
});

// ─── Start Server ─────────────────────────────────────────────────────────────
getDb().then(() => {
  app.listen(PORT, () => {
    console.log(`\n🎓 Exam Seating Plan Platform running on http://localhost:${PORT}`);
    console.log(`   Student Portal: http://localhost:${PORT}`);
    console.log(`   Admin Panel:    http://localhost:${PORT}/admin\n`);
  });
}).catch(err => {
  console.error('Failed to initialize database:', err);
  process.exit(1);
});
