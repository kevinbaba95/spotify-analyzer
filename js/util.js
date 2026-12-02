// Small shared helpers. No dependencies.

export const MONTHS = ['January','February','March','April','May','June','July','August','September','October','November','December'];
export const MONTHS_SHORT = MONTHS.map(m => m.slice(0, 3));
export const DAYS_SHORT = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ESC[c]);
}

/** Lowercase, strip accents and punctuation noise, collapse whitespace. Used for keys and search. */
export function normalize(s) {
  return String(s ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[’‘`]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

const nf = new Intl.NumberFormat();
export const fmtNum = n => nf.format(Math.round(n));

export function fmtHours(ms, digits) {
  const h = ms / 3600000;
  const d = digits ?? (h < 10 ? 1 : 0);
  return h.toLocaleString(undefined, { maximumFractionDigits: d, minimumFractionDigits: 0 });
}

/** "3h 12m", "45m", "38s" */
export function fmtDuration(ms) {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  if (h < 48) return rm ? `${h}h ${rm}m` : `${h}h`;
  return `${fmtNum(h)}h`;
}

export function fmtDate(t, opts) {
  return new Date(t).toLocaleDateString(undefined, opts ?? { year: 'numeric', month: 'short', day: 'numeric' });
}

export function fmtDateTime(t) {
  return new Date(t).toLocaleString(undefined, {
    year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  });
}

export function fmtMonth(y, m, short = false) {
  return `${short ? MONTHS_SHORT[m] : MONTHS[m]} ${y}`;
}

export function fmtHour(h) {
  if (h === 0) return '12am';
  if (h === 12) return '12pm';
  return h < 12 ? `${h}am` : `${h - 12}pm`;
}

export function pct(x, digits = 0) {
  return `${(x * 100).toFixed(digits)}%`;
}

export function plural(n, word, pluralWord) {
  return `${fmtNum(n)} ${n === 1 ? word : (pluralWord ?? word + 's')}`;
}

export function debounce(fn, ms) {
  let id;
  return (...args) => { clearTimeout(id); id = setTimeout(() => fn(...args), ms); };
}

/** Local-time YYYYMMDD integer for a timestamp. */
export function dayKeyOf(d) {
  return d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
}

export function dayKeyToDate(k) {
  return new Date(Math.floor(k / 10000), Math.floor(k / 100) % 100 - 1, k % 100);
}
