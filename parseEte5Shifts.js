/**
 * PDF Parser for "ETE 5 shifts" Seating Plan Format
 *
 * Parses multi-page PDF seating plans like:
 *   GD GOENKA UNIVERSITY
 *   END TERM EXAMINATIONS DECEMBER 2026 - SEATING PLAN
 *   Date: 02-12-2026 (Wednesday) | Session: 3H1 09:30 - 12:30
 *   Block: A  Room: A101  Capacity: 28  Assigned: 14  Empty: 14
 *   Grid: Column 1 .. Column N  x  R1 .. R10
 *   Bottom table: Course Code | Course Name | Program | Batch Year | Students
 */

const pdfjsLib = require('pdfjs-dist/legacy/build/pdf.js');

// Suppress noisy pdfjs font/worker warnings in Node
if (pdfjsLib.GlobalWorkerOptions) {
  pdfjsLib.GlobalWorkerOptions.workerSrc = '';
}

/**
 * Group text items into visual lines sorted top-to-bottom (descending Y),
 * and left-to-right (ascending X) within each line.
 */
function groupIntoLines(items, yTolerance = 2.5) {
  const clean = items
    .filter(it => it.str && it.str.trim().length > 0)
    .map(it => ({
      str: it.str.trim(),
      x: it.transform[4],
      y: it.transform[5],
      width: it.width || 0
    }));

  clean.sort((a, b) => b.y - a.y || a.x - b.x);

  const lines = [];
  for (const item of clean) {
    const lastLine = lines[lines.length - 1];
    if (lastLine && Math.abs(lastLine.y - item.y) <= yTolerance) {
      lastLine.items.push(item);
      lastLine.items.sort((a, b) => a.x - b.x);
    } else {
      lines.push({ y: item.y, items: [item] });
    }
  }

  return lines.map(l => ({
    y: l.y,
    items: l.items,
    text: l.items.map(i => i.str).join(' ').replace(/\s+/g, ' ').trim()
  }));
}

/**
 * Extract Course Code -> Course Name mappings from a page's summary table
 * (handles both main room pages and continuation pages).
 */
function extractCourseTableFromLines(lines, courseMap) {
  let headerIdx = -1;
  let codeX = null;
  let nameX = null;
  let programX = null;

  for (let i = 0; i < lines.length; i++) {
    const items = lines[i].items;
    const hasCode = items.find(it => /^Course\s*Code$/i.test(it.str));
    const hasName = items.find(it => /^Course\s*Name$/i.test(it.str));
    if (hasCode && hasName) {
      headerIdx = i;
      codeX = hasCode.x;
      nameX = hasName.x;
      const hasProg = items.find(it => /^Program$/i.test(it.str));
      programX = hasProg ? hasProg.x : nameX + 200;
      break;
    }
  }

  if (headerIdx === -1) return null;

  const headerY = lines[headerIdx].y;

  for (let i = headerIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    // Stop at page footer
    if (/GD\s*GOENKA\s*UNIVERSITY\s*\|/i.test(line.text) || /^Page\s+\d+\s+of\s+\d+$/i.test(line.text)) {
      break;
    }

    const codeParts = [];
    const nameParts = [];

    for (const it of line.items) {
      if (it.x < nameX - 10) {
        codeParts.push(it.str);
      } else if (it.x >= nameX - 10 && it.x < programX - 10) {
        nameParts.push(it.str);
      }
    }

    const code = codeParts.join(' ').trim();
    const name = nameParts.join(' ').trim();
    if (code && name && /^[A-Z]{2,6}\s*\d{3,4}[A-Z]?$/i.test(code)) {
      const key = code.replace(/\s+/g, ' ').toUpperCase();
      if (!courseMap[key]) {
        courseMap[key] = name;
      }
    }
  }

  return headerY;
}

/**
 * Parse a cell's sorted lines into { enrollment, studentName, courseCode }.
 * Returns null if the cell is Empty or has no valid enrollment.
 */
function parseCellLines(cellLines) {
  if (!cellLines || cellLines.length === 0) return null;
  const fullText = cellLines.join(' ').trim();
  if (!fullText || /^Empty$/i.test(fullText)) return null;

  // Find enrollment line (6+ alphanumeric/digit characters, typically 12 digits)
  let enrollIdx = -1;
  for (let i = 0; i < cellLines.length; i++) {
    const token = cellLines[i].trim();
    if (/^[A-Z0-9]{6,20}$/i.test(token) && /\d{5,}/.test(token)) {
      enrollIdx = i;
      break;
    }
  }

  if (enrollIdx === -1) return null;

  const enrollment = cellLines[enrollIdx].trim();
  const remaining = cellLines.slice(enrollIdx + 1).map(s => s.trim()).filter(Boolean);

  let courseCode = '';
  let studentName = '';

  if (remaining.length >= 2) {
    courseCode = remaining[remaining.length - 1];
    studentName = remaining.slice(0, -1).join(' ');
  } else if (remaining.length === 1) {
    // Check if the single remaining line looks like a course code (e.g. BP 704T, AEXT111)
    if (/^[A-Z]{2,6}\s*\d{3,4}[A-Z]?$/i.test(remaining[0])) {
      courseCode = remaining[0];
    } else {
      studentName = remaining[0];
    }
  }

  return { enrollment, studentName, courseCode };
}

/**
 * Parse an ETE 5-shifts PDF Buffer.
 * @param {Buffer} buffer
 * @param {string} filename
 * @returns {Promise<{ records: Array, sessions: Array, skippedPages: Array, examDate: string|null }>}
 */
async function parseEte5ShiftsBuffer(buffer, filename = 'upload.pdf') {
  const uint8 = new Uint8Array(buffer);
  const loadingTask = pdfjsLib.getDocument({
    data: uint8,
    verbosity: 0,
    disableFontFace: true,
    useSystemFonts: true
  });
  const pdf = await loadingTask.promise;

  const rawRecords = [];
  const courseMap = {};
  const skippedPages = [];
  const sessionsSet = new Set();
  let detectedDate = null;

  for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
    const page = await pdf.getPage(pageNum);
    const textContent = await page.getTextContent();
    const lines = groupIntoLines(textContent.items);

    // Always extract any Course Code -> Course Name rows on this page
    const courseTableHeaderY = extractCourseTableFromLines(lines, courseMap);

    // Join top lines to detect Room & Session metadata
    const pageTextTop = lines.slice(0, 12).map(l => l.text).join('\n');
    const roomMatch = pageTextTop.match(/Room:\s*([A-Za-z0-9_-]+)/i);
    if (!roomMatch) {
      // Continuation page for Course Summary table (e.g., pages 24, 26, 28...)
      skippedPages.push(`Page ${pageNum} (summary continuation)`);
      continue;
    }

    const roomNumber = roomMatch[1].trim();
    const sessionMatch = pageTextTop.match(/Session:\s*([^\n|]+)/i);
    const sessionName = sessionMatch ? sessionMatch[1].trim() : 'Default';
    sessionsSet.add(sessionName);

    if (!detectedDate) {
      const dateMatch = pageTextTop.match(/Date:\s*(\d{2})-(\d{2})-(\d{4})/i);
      if (dateMatch) {
        detectedDate = `${dateMatch[3]}-${dateMatch[2]}-${dateMatch[1]}`;
      }
    }

    // Locate Column headers: "Column 1", "Column 2", ...
    let colHeaderLine = null;
    for (const line of lines) {
      const cols = line.items.filter(it => /^Column\s+\d+$/i.test(it.str));
      if (cols.length >= 2) {
        colHeaderLine = { y: line.y, cols };
        break;
      }
    }

    if (!colHeaderLine) {
      skippedPages.push(`Page ${pageNum} (Room ${roomNumber}: no Column headers)`);
      continue;
    }

    const colCenters = colHeaderLine.cols
      .map(c => ({
        colNum: parseInt(c.str.match(/\d+/)[0], 10),
        x: c.x + (c.width || 0) / 2
      }))
      .sort((a, b) => a.x - b.x);

    const firstColLeftBound = colCenters[0].x - (colCenters.length > 1 ? (colCenters[1].x - colCenters[0].x) / 2 : 60);

    // Locate Row labels: R1, R2, ... R10 to the left of Column 1
    const rowLabels = [];
    for (const line of lines) {
      if (line.y >= colHeaderLine.y) continue;
      if (courseTableHeaderY !== null && line.y <= courseTableHeaderY) continue;
      for (const it of line.items) {
        if (/^R\d+$/i.test(it.str) && it.x < firstColLeftBound + 15) {
          rowLabels.push({
            label: it.str.toUpperCase(),
            y: it.y,
            x: it.x
          });
        }
      }
    }

    if (rowLabels.length === 0) {
      skippedPages.push(`Page ${pageNum} (Room ${roomNumber}: no R1..Rn labels)`);
      continue;
    }

    // Sort rowLabels top-to-bottom (descending Y)
    rowLabels.sort((a, b) => b.y - a.y);

    // Compute Y boundaries for each row
    const rowBounds = rowLabels.map((r, idx) => {
      const prevY = idx === 0 ? colHeaderLine.y : rowLabels[idx - 1].y;
      const nextY = idx === rowLabels.length - 1
        ? (courseTableHeaderY !== null ? courseTableHeaderY : r.y - 45)
        : rowLabels[idx + 1].y;

      const topY = idx === 0 ? (colHeaderLine.y + r.y) / 2 + 4 : (prevY + r.y) / 2;
      const bottomY = idx === rowLabels.length - 1
        ? (courseTableHeaderY !== null ? Math.max(courseTableHeaderY + 5, r.y - 45) : r.y - 60)
        : (r.y + nextY) / 2;

      return { label: r.label, topY, bottomY };
    });

    // Bucket all grid text items into cells[rowIdx][colNum]
    const cells = {};
    for (const r of rowBounds) cells[r.label] = {};

    for (const line of lines) {
      if (line.y >= colHeaderLine.y - 2) continue;
      if (courseTableHeaderY !== null && line.y <= courseTableHeaderY + 2) continue;

      // Find matching row by Y
      const matchedRow = rowBounds.find(rb => line.y <= rb.topY && line.y > rb.bottomY);
      if (!matchedRow) continue;

      // Group items on this line by closest Column center
      const colBuckets = {};
      for (const it of line.items) {
        // Ignore the row label itself
        if (/^R\d+$/i.test(it.str) && it.x < firstColLeftBound + 15) continue;
        if (it.x < firstColLeftBound - 10) continue;

        const itemCenterX = it.x + (it.width || 0) / 2;
        let bestCol = colCenters[0];
        let bestDist = Math.abs(itemCenterX - bestCol.x);
        for (let c = 1; c < colCenters.length; c++) {
          const d = Math.abs(itemCenterX - colCenters[c].x);
          if (d < bestDist) {
            bestDist = d;
            bestCol = colCenters[c];
          }
        }

        if (!colBuckets[bestCol.colNum]) colBuckets[bestCol.colNum] = [];
        colBuckets[bestCol.colNum].push(it.str);
      }

      for (const [colNumStr, strs] of Object.entries(colBuckets)) {
        if (!cells[matchedRow.label][colNumStr]) cells[matchedRow.label][colNumStr] = [];
        cells[matchedRow.label][colNumStr].push(strs.join(' ').trim());
      }
    }

    // Parse each cell into a seating record
    for (const rb of rowBounds) {
      for (const col of colCenters) {
        const cellLines = cells[rb.label][String(col.colNum)];
        const parsed = parseCellLines(cellLines);
        if (!parsed) continue;

        rawRecords.push({
          enrollment: parsed.enrollment,
          room_number: roomNumber,
          row_number: rb.label,
          seat_number: col.colNum,
          course_code: parsed.courseCode,
          student_name: parsed.studentName,
          session: sessionName
        });
      }
    }
  }

  // Enrich records with full Course Name from the extracted courseMap
  const records = rawRecords.map(r => {
    const codeKey = (r.course_code || '').replace(/\s+/g, ' ').toUpperCase();
    const courseName = courseMap[codeKey];
    const subjectDisplay = courseName
      ? `${courseName} (${r.course_code})`
      : (r.course_code || r.room_number);

    return {
      enrollment: r.enrollment,
      room_number: r.room_number,
      row_number: r.row_number,
      seat_number: r.seat_number,
      sheet_name: subjectDisplay,
      session: r.session
    };
  });

  return {
    records,
    sessions: Array.from(sessionsSet),
    skippedPages,
    examDate: detectedDate
  };
}

module.exports = { parseEte5ShiftsBuffer };
