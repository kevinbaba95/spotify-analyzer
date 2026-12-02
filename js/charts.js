// Lightweight chart helpers rendering HTML/SVG strings. Hover tooltips are wired once in initTooltips().

import { esc, MONTHS_SHORT, DAYS_SHORT, dayKeyOf, fmtDate, fmtDuration } from './util.js';

/**
 * Vertical bar chart (one series).
 * @param {Array<{ label: string, value: number, tip: string, href?: string }>} data
 * @param {{ height?: number, tickEvery?: number, tickLabel?: (d,i)=>string, axisFmt?: (v)=>string, ariaLabel?: string, highlight?: number }} opts
 */
export function barChart(data, opts = {}) {
  const { height = 180, tickLabel = d => d.label, axisFmt = v => String(Math.round(v)), ariaLabel = 'Bar chart', highlight = -1 } = opts;
  const tickEvery = opts.tickEvery ?? Math.max(1, Math.ceil(data.length / 12));
  const max = niceMax(Math.max(0, ...data.map(d => d.value)));
  const dense = data.length > 60;
  const bars = data.map((d, i) => {
    const h = max ? (d.value / max) * 100 : 0;
    const tag = d.href ? 'a' : 'div';
    const href = d.href ? ` href="${esc(d.href)}"` : '';
    return `<${tag} class="bar-slot${i === highlight ? ' is-hl' : ''}"${href} data-tip="${esc(d.tip)}" aria-label="${esc(d.tip)}">
      <span class="bar" style="height:${h.toFixed(2)}%${d.value > 0 ? ';min-height:2px' : ''}"></span></${tag}>`;
  }).join('');
  const ticks = data.map((d, i) => `<span class="tick">${i % tickEvery === 0 ? esc(tickLabel(d, i)) : ''}</span>`).join('');
  return `<figure class="barchart${dense ? ' dense' : ''}" role="img" aria-label="${esc(ariaLabel)}" style="--h:${height}px">
    <div class="axis-y"><span>${esc(axisFmt(max))}</span><span>${esc(axisFmt(max / 2))}</span><span>0</span></div>
    <div class="plot">
      <div class="grid"><i></i><i></i><i></i></div>
      <div class="bars">${bars}</div>
      <div class="ticks">${ticks}</div>
    </div>
  </figure>`;
}

function niceMax(v) {
  if (v <= 0) return 0;
  const exp = Math.pow(10, Math.floor(Math.log10(v)));
  const f = v / exp;
  const nf = f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10;
  return nf * exp;
}

/** Horizontal rank bar used inside list rows. */
export function rankBar(value, max) {
  const w = max ? Math.max(1.5, (value / max) * 100) : 0;
  return `<span class="rankbar"><span style="width:${w.toFixed(1)}%"></span></span>`;
}

/**
 * GitHub-style calendar heatmap for one year.
 * @param {number} year
 * @param {Map<number, number>} daily  local YYYYMMDD -> ms
 * @param {(y:number,m:number)=>string} monthHref
 */
export function yearHeatmap(year, daily, monthHref) {
  const cell = 11, gap = 2, step = cell + gap, top = 16, left = 26;
  const jan1 = new Date(year, 0, 1);
  const offset = jan1.getDay();
  const days = Math.round((new Date(year + 1, 0, 1) - jan1) / 86400000);
  const values = [...daily.values()].filter(v => v > 0).sort((a, b) => a - b);
  // Quantile thresholds so a few huge days don't wash everything out
  const q = p => values.length ? values[Math.min(values.length - 1, Math.floor(p * values.length))] : 0;
  const th = [q(0.25), q(0.5), q(0.75)];
  const level = v => (v <= 0 ? 0 : v <= th[0] ? 1 : v <= th[1] ? 2 : v <= th[2] ? 3 : 4);

  let rects = '';
  const monthX = [];
  const d = new Date(year, 0, 1);
  for (let i = 0; i < days; i++) {
    d.setFullYear(year, 0, 1 + i);
    const idx = i + offset;
    const col = Math.floor(idx / 7), row = idx % 7;
    if (d.getDate() === 1) monthX[d.getMonth()] = col;
    const k = dayKeyOf(d);
    const v = daily.get(k) ?? 0;
    const tip = `${fmtDate(d.getTime(), { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })} · ${v ? fmtDuration(v) : 'no listening'}`;
    rects += `<rect x="${left + col * step}" y="${top + row * step}" width="${cell}" height="${cell}" rx="2" class="hm l${level(v)}" data-tip="${esc(tip)}"/>`;
  }
  const cols = Math.ceil((days + offset) / 7);
  const width = left + cols * step;
  const height = top + 7 * step;
  const months = monthX.map((x, m) => {
    const label = `<text x="${left + x * step}" y="10" class="hm-label">${MONTHS_SHORT[m]}</text>`;
    return monthHref ? `<a href="${esc(monthHref(year, m))}">${label}</a>` : label;
  }).join('');
  const dayLabels = [1, 3, 5].map(r => `<text x="0" y="${top + r * step + 9}" class="hm-label">${DAYS_SHORT[r]}</text>`).join('');
  return `<svg class="heatmap" viewBox="0 0 ${width} ${height}" role="img" aria-label="Daily listening in ${year}">${months}${dayLabels}${rects}</svg>
    <div class="hm-legend" aria-hidden="true">Less <i class="hm l0"></i><i class="hm l1"></i><i class="hm l2"></i><i class="hm l3"></i><i class="hm l4"></i> More</div>`;
}

/** One floating tooltip for every [data-tip] element. */
export function initTooltips() {
  const tip = document.createElement('div');
  tip.className = 'tooltip';
  tip.setAttribute('role', 'tooltip');
  document.body.appendChild(tip);
  let current = null;
  const show = (el, x, y) => {
    current = el;
    tip.textContent = el.getAttribute('data-tip');
    tip.classList.add('on');
    const r = tip.getBoundingClientRect();
    let left = x - r.width / 2;
    left = Math.max(8, Math.min(window.innerWidth - r.width - 8, left));
    let topY = y - r.height - 12;
    if (topY < 8) topY = y + 16;
    tip.style.transform = `translate(${left}px, ${topY}px)`;
  };
  const hide = () => { current = null; tip.classList.remove('on'); };
  document.addEventListener('pointermove', e => {
    const el = e.target.closest?.('[data-tip]');
    if (!el) { if (current) hide(); return; }
    show(el, e.clientX, e.clientY);
  });
  document.addEventListener('focusin', e => {
    const el = e.target.closest?.('[data-tip]');
    if (el) { const r = el.getBoundingClientRect(); show(el, r.left + r.width / 2, r.top); }
  });
  document.addEventListener('focusout', hide);
  document.addEventListener('scroll', hide, { passive: true, capture: true });
}
