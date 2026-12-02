// Minimal RFC 4180 CSV parser: quoted fields, escaped quotes, CRLF/LF, BOM.

function scanToDelim(text, i, n) {
  while (i < n) {
    const c = text.charCodeAt(i);
    if (c === 44 || c === 10 || c === 13) break;
    i++;
  }
  return i;
}

/**
 * Parse CSV text, calling onRow(fields: string[]) for every record (header included).
 * Blank lines are skipped. Returns the number of records.
 */
export function parseCSV(text, onRow) {
  const n = text.length;
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  let row = [];
  let count = 0;
  const emit = () => {
    if (!(row.length === 1 && row[0] === '')) { onRow(row); count++; }
    row = [];
  };
  if (i >= n) return 0;
  for (;;) {
    let field;
    if (text.charCodeAt(i) === 34) {
      i++;
      let val = '';
      for (;;) {
        const q = text.indexOf('"', i);
        if (q === -1) { val += text.slice(i); i = n; break; }
        val += text.slice(i, q);
        if (text.charCodeAt(q + 1) === 34) { val += '"'; i = q + 2; continue; }
        i = q + 1;
        break;
      }
      const j = scanToDelim(text, i, n);
      field = val + text.slice(i, j);
      i = j;
    } else {
      const j = scanToDelim(text, i, n);
      field = text.slice(i, j);
      i = j;
    }
    row.push(field);
    if (i >= n) { emit(); break; }
    const c = text.charCodeAt(i);
    if (c === 44) {
      i++;
      if (i >= n) { row.push(''); emit(); break; }
      continue;
    }
    emit();
    if (c === 13 && text.charCodeAt(i + 1) === 10) i++;
    i++;
    if (i >= n) break;
  }
  return count;
}

/** Parse CSV into { header: string[], rows: string[][] }. */
export function parseCSVTable(text) {
  let header = null;
  const rows = [];
  parseCSV(text, r => { if (!header) header = r.map(h => h.trim()); else rows.push(r); });
  return { header: header ?? [], rows };
}
