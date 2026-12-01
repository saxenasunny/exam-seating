/**
 * Mid-Semester Excel Parser for Exam Seating Plans
 *
 * Excel Structure per room sheet:
 *   Row 0   : Title ("MID SEMESTER EXAMINATIONS, ODD SEMESTER : 2026-27")
 *   Row 1   : Date + Session ("Date: 05-10-2026 | Session: Evening")
 *   Row 2   : Room number ("Room: B120")
 *   Row 3   : HEADER ROW — each cell is "Column N\nCourse Name (CODE)"
 *   Row 4+  : Enrollment numbers per column (NULL for empty seats)
 *   Last rows: Count rows (small integers), then footer rows ("Course-wise Total:", etc.)
 *
 * Skip: "Master Sheet" (the summary sheet)
 *
 * Accepts a Buffer (from multer memoryStorage).
 */

const XLSX = require('xlsx');

function parseMidSemBuffer(buffer, filename) {
  const workbook = XLSX.read(buffer, { cellDates: false, raw: true });
  const records = [];
  const skippedSheets = [];

  for (const sheetName of workbook.SheetNames) {
    // Skip the master/summary sheet (always named "Master Sheet")
    if (/master\s*sheet/i.test(sheetName)) {
      skippedSheets.push(sheetName);
      continue;
    }

    const sheet = workbook.Sheets[sheetName];
    const rows = XLSX.utils.sheet_to_json(sheet, {
      header: 1,
      defval: null,
      blankrows: true
    });

    if (!rows || rows.length < 4) {
      skippedSheets.push(sheetName + ' (too few rows)');
      continue;
    }

    // Row 3 (index 3) is the header row with "Column N\nCourse Name" cells
    const headerRow = rows[3];
    if (!headerRow) {
      skippedSheets.push(sheetName + ' (no header row)');
      continue;
    }

    // Build map: colIndex → { columnLabel, courseName }
    const colMap = {};
    headerRow.forEach((cell, colIdx) => {
      if (!cell) return;
      const cellStr = String(cell).trim();
      // Each header cell looks like: "Column 3\nCourse Name (CODE)"
      // Split on newline to separate column label from course name
      const parts = cellStr.split('\n');
      const columnLabel = parts[0] ? parts[0].trim() : null;
      const courseName = parts.slice(1).join(' ').trim() || null;

      // Only include if it matches "Column N" pattern
      if (columnLabel && /^Column\s+\d+$/i.test(columnLabel)) {
        colMap[colIdx] = { columnLabel, courseName };
      }
    });

    if (Object.keys(colMap).length === 0) {
      skippedSheets.push(sheetName + ' (no Column headers found)');
      continue;
    }

    // Data starts at row 4 (index 4)
    // Stop when we hit: a count-only row (all non-null values are small integers)
    // or a footer row ("Course-wise Total:", "Program-wise Total:", "Grand Total:")
    const dataStartIdx = 4;

    for (const [colIdxStr, { columnLabel, courseName }] of Object.entries(colMap)) {
      const colIdx = parseInt(colIdxStr);
      let seatNum = 1;

      for (let rowIdx = dataStartIdx; rowIdx < rows.length; rowIdx++) {
        const row = rows[rowIdx];
        if (!row) continue;

        // Stop if this row is a footer label
        const firstCell = row[0] ? String(row[0]).trim() : '';
        if (/course-wise total|program-wise total|grand total/i.test(firstCell)) break;

        const cell = row[colIdx];
        if (cell === null || cell === undefined) continue;

        const cellStr = String(cell).trim();
        if (!cellStr) continue;

        // Skip count cells: short numeric values (1–4 digits, possibly .0)
        if (/^\d{1,4}(\.0+)?$/.test(cellStr)) continue;

        // Valid enrollment: at least 6 characters
        if (cellStr.length >= 6) {
          records.push({
            enrollment: cellStr,
            room_number: sheetName.trim(),
            row_number: columnLabel,   // "Column N" stored as row_number for consistency
            seat_number: seatNum,
            sheet_name: courseName || sheetName.trim()  // course name stored as sheet_name
          });
          seatNum++;
        }
      }
    }
  }

  return { records, skippedSheets };
}

module.exports = { parseMidSemBuffer };
