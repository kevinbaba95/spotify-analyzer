// Rewind — explore your Spotify / Apple Music listening history in the browser.

import { Dataset } from './model.js';
import { collectSources, parseSources, mergePlays } from './parsers.js';
import { dbGet, dbSet, dbClear } from './db.js';
import { lookupGenres, titleCase } from './genres.js';
import { LASTFM_API_KEY, SPOTIFY_CLIENT_ID } from './config.js';
import { getUserInfo, fetchScrobbles, lastfmErrorMessage, LASTFM_EST_MS } from './lastfm.js';
import { startLogin, completeLogin, isConnected, disconnect, loadLive, spotifyErrorMessage } from './spotify.js';
import { generateDemo } from './demo.js';
import { barChart, rankBar, yearHeatmap, initTooltips } from './charts.js';
import {
  esc, normalize, fmtNum, fmtHours, fmtDuration, fmtDate, fmtDateTime, fmtMonth, fmtHour, pct, plural,
  debounce, MONTHS, MONTHS_SHORT, DAYS_SHORT, dayKeyToDate,
} from './util.js';

// ------------------------------------------------------------------ state

const SETTINGS_KEY = 'rewind.settings';
const state = {
  raw: [],
  genres: {},
  meta: { sources: [], demo: false },
  settings: { minMs: 30000, theme: 'auto' },
  ds: new Dataset([]),
};

function loadSettings() {
  try { Object.assign(state.settings, JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}')); } catch { /* ignore */ }
}
function saveSettings() {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(state.settings)); } catch { /* ignore */ }
}
function applyTheme() {
  const t = state.settings.theme;
  if (t === 'light' || t === 'dark') document.documentElement.setAttribute('data-theme', t);
  else document.documentElement.removeAttribute('data-theme');
}
function rebuild() {
  state.ds = new Dataset(state.raw, { minMs: state.settings.minMs, genres: state.genres });
}
async function persist() {
  try {
    await dbSet('plays', state.raw);
    await dbSet('genres', state.genres);
    await dbSet('meta', state.meta);
  } catch (e) {
    toast(`Couldn't save data in this browser (${e.message}). It will be gone after a reload.`);
  }
}

// ------------------------------------------------------------------ routing

function parseRoute() {
  const h = location.hash.replace(/^#\/?/, '');
  const qi = h.indexOf('?');
  const pathStr = qi >= 0 ? h.slice(0, qi) : h;
  const qs = qi >= 0 ? h.slice(qi + 1) : '';
  const parts = pathStr.split('/').filter(Boolean).map(s => { try { return decodeURIComponent(s); } catch { return s; } });
  return { name: parts[0] || 'dashboard', parts: parts.slice(1), params: new URLSearchParams(qs) };
}

function href(name, parts = [], params = {}) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v != null && v !== '') p.set(k, v);
  const qs = p.toString();
  const path = name === 'dashboard' ? '' : [name, ...parts.map(encodeURIComponent)].join('/');
  return `#/${path}${qs ? '?' + qs : ''}`;
}
const artistHref = a => href('artist', [a.key]);
const trackHref = t => href('track', [state.ds.artists[t.artistId].key, t.slug]);
const monthHref = (y, m) => href('top', [], { range: `m${y}-${String(m + 1).padStart(2, '0')}` });

/** Update params of the current route. */
function setParams(patch, { replace = false } = {}) {
  const r = parseRoute();
  for (const [k, v] of Object.entries(patch)) {
    if (v == null || v === '') r.params.delete(k); else r.params.set(k, v);
  }
  const path = r.name === 'dashboard' ? '' : [r.name, ...r.parts.map(encodeURIComponent)].join('/');
  const qs = r.params.toString();
  const url = `#/${path}${qs ? '?' + qs : ''}`;
  if (replace) { history.replaceState(null, '', url); render(); } else location.hash = url;
}

let lastRouteKey = '';
function render() {
  const r = parseRoute();
  const view = document.getElementById('view');
  const routeKey = `${r.name}/${r.parts.join('/')}`;
  const sameRoute = routeKey === lastRouteKey;
  lastRouteKey = routeKey;

  document.querySelectorAll('[data-nav]').forEach(a => {
    const active = a.dataset.nav === r.name || (a.dataset.nav === 'search' && (r.name === 'artist' || r.name === 'track'));
    a.classList.toggle('active', active);
    if (active) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  });
  const searchInput = document.getElementById('search');
  if (document.activeElement !== searchInput) searchInput.value = r.name === 'search' ? (r.params.get('q') ?? '') : '';

  let html;
  try {
    if (r.name === 'live') html = viewLive(r.params);
    else if (state.ds.empty) html = viewWelcome();
    else if (r.name === 'search') html = viewSearch(r.params);
    else if (r.name === 'artist') html = viewArtist(r.parts[0], r.params);
    else if (r.name === 'track') html = viewTrack(r.parts[0], r.parts[1], r.params);
    else if (r.name === 'top') html = viewTop(r.params);
    else if (r.name === 'years') html = viewYears(r.params);
    else html = viewDashboard(r.params);
  } catch (e) {
    console.error(e);
    html = `<div class="card empty-note">Something went wrong rendering this page: ${esc(e.message)}</div>`;
  }
  view.innerHTML = html;
  if (!sameRoute) window.scrollTo(0, 0);
  const titles = { live: 'Spotify live', dashboard: 'Dashboard', search: 'Search', top: 'Top charts', years: 'Years', artist: r.parts[0] && state.ds.artistByKey.get(r.parts[0])?.name, track: 'Song' };
  document.title = `${titles[r.name] ?? 'Rewind'} · Rewind`;
}

// ------------------------------------------------------------------ shared bits

function rangeFromParam(p) {
  const ds = state.ds;
  const s = p || 'all';
  let m;
  if ((m = /^y(\d{4})$/.exec(s))) {
    const y = +m[1];
    return { mode: 'year', y, from: new Date(y, 0, 1).getTime(), to: new Date(y + 1, 0, 1).getTime(), label: String(y) };
  }
  if ((m = /^m(\d{4})-(\d{2})$/.exec(s))) {
    const y = +m[1], mo = +m[2] - 1;
    return { mode: 'month', y, m: mo, from: new Date(y, mo, 1).getTime(), to: new Date(y, mo + 1, 1).getTime(), label: fmtMonth(y, mo) };
  }
  if ((m = /^c(\d{4}-\d{2}-\d{2})~(\d{4}-\d{2}-\d{2})$/.exec(s))) {
    const [a, b] = [m[1], m[2]].map(x => x.split('-').map(Number));
    const from = new Date(a[0], a[1] - 1, a[2]).getTime();
    const to = new Date(b[0], b[1] - 1, b[2] + 1).getTime();
    return { mode: 'custom', fromStr: m[1], toStr: m[2], from, to, label: `${fmtDate(from)} – ${fmtDate(to - 1)}` };
  }
  return { mode: 'all', from: ds.first, to: ds.last + 1, label: 'All time' };
}

const isoDate = t => {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const monthParam = (y, m) => `${y}-${String(m + 1).padStart(2, '0')}`;

function hoursLabel(ms) {
  const h = ms / 3600000;
  if (h < 1) return `${Math.round(ms / 60000)} minutes`;
  return `${fmtHours(ms)} ${h === 1 ? 'hour' : 'hours'}`;
}

function tile(label, value, sub = '', { small = false } = {}) {
  return `<div class="tile"><div class="label">${esc(label)}</div><div class="value${small ? ' small' : ''}">${value}</div>${sub ? `<div class="sub">${sub}</div>` : ''}</div>`;
}

function artistLink(a) {
  return `<a href="${esc(artistHref(a))}">${esc(a.name)}</a>`;
}
function trackLink(t) {
  return `<a href="${esc(trackHref(t))}">${esc(t.name)}</a>`;
}

function seg(items, current) {
  return `<div class="seg" role="group">${items.map(([value, label, set]) =>
    `<button type="button" data-set="${esc(set)}" aria-pressed="${value === current}">${esc(label)}</button>`).join('')}</div>`;
}

/** Sortable table. cols: [{ key, label, num?, get(row) -> sortValue, cell(row) -> html, cls? }] */
function sortableTable(rows, cols, { param, params, defaultSort, limit = 100, moreParam, rowKey }) {
  const [sk, sd] = (params.get(param) || defaultSort).split(':');
  const col = cols.find(c => c.key === sk && c.get) ?? cols.find(c => c.key === defaultSort.split(':')[0]);
  const dir = sd === 'asc' ? 1 : -1;
  const sorted = col ? [...rows].sort((a, b) => {
    const x = col.get(a), y = col.get(b);
    if (typeof x === 'string') return x.localeCompare(y) * dir;
    return (x - y) * dir;
  }) : rows;
  const showAll = moreParam && params.get(moreParam) === '1';
  const visible = showAll ? sorted : sorted.slice(0, limit);
  const head = cols.map(c => {
    if (!c.get) return `<th class="${c.num ? 'n' : ''}">${esc(c.label)}</th>`;
    const active = col && c.key === col.key;
    const nextDir = active ? (dir === 1 ? 'desc' : 'asc') : (c.firstDir ?? (c.num ? 'desc' : 'asc'));
    const arrow = active ? (dir === 1 ? '▲' : '▼') : '';
    return `<th class="${c.num ? 'n' : ''}"${active ? ` aria-sort="${dir === 1 ? 'ascending' : 'descending'}"` : ''}>
      <button type="button" data-set="${esc(`${param}=${c.key}:${nextDir}`)}">${esc(c.label)} <span class="arrow">${arrow}</span></button></th>`;
  }).join('');
  const body = visible.map(r => `<tr>${cols.map(c => `<td class="${c.cls ?? (c.num ? 'n' : '')}">${c.cell(r)}</td>`).join('')}</tr>`).join('');
  const more = moreParam && sorted.length > limit
    ? `<div class="table-foot"><button class="btn btn-sm" type="button" data-set="${moreParam}=${showAll ? '' : '1'}">${showAll ? 'Show fewer' : `Show all ${fmtNum(sorted.length)}`}</button></div>`
    : '';
  return `<div class="table-wrap"><table class="data"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>${more}`;
}

function trackTable(rows, { showArtist = false, param = 'sort', params, defaultSort = 'first:asc', moreParam = 'all', limit = 100 }) {
  const ds = state.ds;
  const cols = [
    { key: 'name', label: 'Song', get: r => r.name.toLowerCase(), cell: r => trackLink(r), cls: 'title' },
  ];
  if (showArtist) cols.push({ key: 'artist', label: 'Artist', get: r => ds.artists[r.artistId].name.toLowerCase(), cell: r => artistLink(ds.artists[r.artistId]), cls: 'sub' });
  cols.push(
    { key: 'album', label: 'Album', get: r => (r.album || '').toLowerCase(), cell: r => esc(r.album || '—'), cls: 'sub' },
    { key: 'plays', label: 'Plays', num: true, get: r => r.plays, cell: r => fmtNum(r.plays) },
    { key: 'ms', label: 'Time', num: true, get: r => r.ms, cell: r => fmtDuration(r.ms) },
    { key: 'first', label: 'First listened', get: r => r.first, firstDir: 'asc', cell: r => fmtDate(r.first), cls: 'date' },
    { key: 'last', label: 'Last listened', get: r => r.last, firstDir: 'desc', cell: r => fmtDate(r.last), cls: 'date' },
  );
  return sortableTable(rows, cols, { param, params, defaultSort, moreParam, limit });
}

function sortShortcut(param, params, defaultSort) {
  const cur = params.get(param) || defaultSort;
  const opts = [
    ['first:asc', 'First listened · oldest first'],
    ['first:desc', 'First listened · newest first'],
    ['last:desc', 'Last listened · newest first'],
    ['last:asc', 'Last listened · oldest first'],
    ['plays:desc', 'Most played'],
    ['ms:desc', 'Most time'],
    ['name:asc', 'A–Z'],
  ];
  return `<label>Sort <select data-param="${param}">${opts.map(([v, l]) => `<option value="${v}"${v === cur ? ' selected' : ''}>${l}</option>`).join('')}</select></label>`;
}

function playLog(indices, { params, showArtist = true, showTrack = true }) {
  const ds = state.ds;
  const order = params.get('order') === 'asc' ? 'asc' : 'desc';
  const n = Math.max(100, parseInt(params.get('n') || '100', 10) || 100);
  const list = order === 'asc' ? indices : [...indices].reverse();
  const shown = list.slice(0, n);
  const rows = shown.map(i => {
    const t = ds.tracks[ds.tid[i]];
    const a = ds.artists[ds.aid[i]];
    return `<tr>
      <td class="date">${esc(fmtDateTime(ds.t[i]))}</td>
      ${showTrack ? `<td class="title">${trackLink(t)}</td>` : ''}
      ${showArtist ? `<td class="sub">${artistLink(a)}</td>` : ''}
      <td class="n">${fmtDuration(ds.ms[i])}</td>
    </tr>`;
  }).join('');
  return `<div class="section-head">
      <h2>Listening history <span class="faint num">(${fmtNum(indices.length)})</span></h2>
      ${seg([['desc', 'Newest first', 'order=desc'], ['asc', 'Oldest first', 'order=asc']], order)}
    </div>
    <div class="card">
      <div class="table-wrap"><table class="data"><thead><tr>
        <th>Played</th>${showTrack ? '<th>Song</th>' : ''}${showArtist ? '<th>Artist</th>' : ''}<th class="n">Listened</th>
      </tr></thead><tbody>${rows}</tbody></table></div>
      ${list.length > n ? `<div class="table-foot"><button class="btn btn-sm" type="button" data-set="n=${n + 500}">Show 500 more</button></div>` : ''}
    </div>`;
}

function monthlyChart(series, { metric = 'ms', highlightKey, linkMonths = false, height = 180, label = 'Listening per month' } = {}) {
  const data = series.map(s => ({
    label: `${MONTHS_SHORT[s.m]} ${s.y}`,
    value: metric === 'ms' ? s.ms / 3600000 : s.plays,
    tip: `${fmtMonth(s.y, s.m)} · ${fmtHours(s.ms)} h · ${plural(s.plays, 'play')}`,
    href: linkMonths ? href('dashboard', [], { m: monthParam(s.y, s.m) }) : undefined,
    key: s.y * 12 + s.m,
  }));
  const spanYears = series.length > 30;
  const highlight = highlightKey != null ? data.findIndex(d => d.key === highlightKey) : -1;
  return barChart(data, {
    height,
    highlight,
    ariaLabel: label,
    axisFmt: v => (metric === 'ms' ? `${fmtNum(v)}h` : fmtNum(v)),
    tickEvery: spanYears ? 12 : Math.max(1, Math.ceil(series.length / 12)),
    tickLabel: (d, i) => (spanYears ? String(series[i].y) : (series.length > 12 ? `${MONTHS_SHORT[series[i].m]} ’${String(series[i].y).slice(2)}` : MONTHS_SHORT[series[i].m])),
  });
}

// ------------------------------------------------------------------ welcome

const UPLOAD_ICON = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 14V3M5.5 7.5L10 3l4.5 4.5M3 15v2h14v-2" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const EXT_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true" class="ext"><path d="M6 3h7v7M13 3L6 10M11 9v4H3V5h4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const SPOTIFY_PRIVACY_URL = 'https://www.spotify.com/account/privacy/';
const APPLE_PRIVACY_URL = 'https://privacy.apple.com/';

function lastfmForm(idSuffix, { prefill = '', submitLabel = 'Import' } = {}) {
  return `<form class="lastfm-form" data-lastfm-form>
      <label for="lfm-user-${idSuffix}">Last.fm username</label>
      <div class="input-row">
        <input id="lfm-user-${idSuffix}" name="user" type="text" value="${esc(prefill)}" placeholder="e.g. kevinbaba95" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" required>
        <button class="btn btn-primary" type="submit">${esc(submitLabel)}</button>
      </div>
    </form>`;
}

function exportRequestLinks() {
  return `<div class="btn-row">
      <a class="btn btn-sm" href="${SPOTIFY_PRIVACY_URL}" target="_blank" rel="noopener noreferrer">Request from Spotify ${EXT_ICON}</a>
      <a class="btn btn-sm" href="${APPLE_PRIVACY_URL}" target="_blank" rel="noopener noreferrer">Request from Apple ${EXT_ICON}</a>
    </div>`;
}

function viewWelcome() {
  const cards = [];
  if (LASTFM_API_KEY) {
    cards.push(`<article class="import-card">
      <span class="chip chip-accent">No download needed</span>
      <h3>Import from Last.fm</h3>
      <p>If Last.fm has been recording (“scrobbling”) your Spotify or Apple Music plays, Rewind pulls your whole history from it in a minute or two.</p>
      ${lastfmForm('welcome')}
      <p class="fine">No Last.fm yet? <a href="https://www.last.fm/join" target="_blank" rel="noopener noreferrer">Create an account</a> and <a href="https://www.last.fm/settings/applications" target="_blank" rel="noopener noreferrer">connect Spotify</a>. It records plays from then on.</p>
    </article>`);
  }
  cards.push(`<article class="import-card">
      <span class="chip">Most complete</span>
      <h3>Upload your data export</h3>
      <p>Your full history straight from Spotify or Apple, including how long you listened. Request it once and it arrives by email.</p>
      ${exportRequestLinks()}
      <button class="btn btn-primary" type="button" data-action="upload-files">${UPLOAD_ICON} Upload export</button>
      <p class="fine">Drop the <b>.zip</b> anywhere on this page, or the <b>.json</b> / <b>.csv</b> files inside it.</p>
    </article>`);
  if (SPOTIFY_CLIENT_ID) {
    cards.push(`<article class="import-card">
      <span class="chip">Live · limited access</span>
      <h3>Connect Spotify</h3>
      <p>See your current top artists and songs and your last 50 plays, live from your account. Spotify only lets approved accounts connect.</p>
      <button class="btn" type="button" data-action="spotify-connect">Connect Spotify</button>
      <p class="fine">Shows what's popular for you right now. It can't load your full history.</p>
    </article>`);
  }
  return `<section class="welcome">
    <h1>When did you first listen to that band?</h1>
    <p>Bring in your listening history to see first listens, your top 5 for every year, and a few fun stats. Everything stays in your browser.</p>
    <div class="import-grid cols-${cards.length}">${cards.join('')}</div>
    <p class="demo-link"><button class="btn-link" type="button" data-action="demo">Or try it with sample data</button></p>
    <div class="grid grid-2 howto">
      <div class="card">
        <h3>Getting your Spotify export</h3>
        <ol>
          <li>Open <a href="${SPOTIFY_PRIVACY_URL}" target="_blank" rel="noopener noreferrer">Spotify privacy settings</a> and log in.</li>
          <li>Tick <b>Extended streaming history</b> for everything since you joined (can take up to 30 days). <b>Account data</b> is faster but only covers the last year.</li>
          <li>When the email arrives, upload the zip here.</li>
        </ol>
      </div>
      <div class="card">
        <h3>Getting your Apple Music export</h3>
        <ol>
          <li>Open <a href="${APPLE_PRIVACY_URL}" target="_blank" rel="noopener noreferrer">privacy.apple.com</a> and choose <b>Request a copy of your data</b>.</li>
          <li>Select <b>Apple Media Services information</b>. The link usually arrives within a week.</li>
          <li>Upload the zip here. Zips inside zips are fine.</li>
        </ol>
      </div>
    </div>
  </section>`;
}

// ------------------------------------------------------------------ Spotify live

const LIVE_RANGES = [['short_term', 'Last 4 weeks'], ['medium_term', 'Last 6 months'], ['long_term', 'Last 12 months']];
const live = { cache: {}, loading: null, error: null };

function viewLive(params) {
  const head = sub => `<div class="page-head"><div><h1>Spotify live</h1><p class="muted">${sub}</p></div>
    ${isConnected() ? '<button class="btn btn-sm" type="button" data-action="spotify-disconnect">Disconnect</button>' : ''}</div>`;
  if (!SPOTIFY_CLIENT_ID) {
    return `${head('Not set up on this site.')}<div class="card empty-note">The Spotify connection hasn't been configured for this site yet.</div>`;
  }
  if (!isConnected()) {
    return `${head('Your current top artists and songs, straight from your Spotify account.')}
      <div class="card connect-card">
        <h3>Connect your Spotify account</h3>
        <p class="muted">Rewind asks Spotify for read-only access to your top artists, top songs and recently played tracks. Your login stays with Spotify, and the connection ends when you close this tab.</p>
        ${live.error ? `<p class="error-text" role="alert">${esc(spotifyErrorMessage(live.error))}</p>` : ''}
        <button class="btn btn-primary" type="button" data-action="spotify-connect">Connect Spotify</button>
        <p class="fine">Spotify only allows accounts the site owner has approved (up to 5). For your full history, <a href="#/">upload your export</a>${LASTFM_API_KEY ? ' or import from Last.fm' : ''}.</p>
      </div>`;
  }
  const range = LIVE_RANGES.some(([v]) => v === params.get('range')) ? params.get('range') : 'short_term';
  const rangeSeg = seg(LIVE_RANGES.map(([v, l]) => [v, l, `range=${v}`]), range);
  const data = live.cache[range];
  if (live.error && !data) {
    return `${head('Your current top artists and songs, straight from your Spotify account.')}
      <div class="card connect-card"><h3>Couldn't load your Spotify data</h3>
        <p class="error-text" role="alert">${esc(spotifyErrorMessage(live.error))}</p>
        <div class="btn-row"><button class="btn btn-primary" type="button" data-action="spotify-retry">Try again</button>
        <button class="btn" type="button" data-action="spotify-disconnect">Disconnect</button></div></div>`;
  }
  if (!data) {
    if (live.loading !== range) loadLiveRange(range);
    return `${head('Loading from Spotify…')}<div class="controls" style="margin-bottom:16px">${rangeSeg}</div>
      <div class="grid grid-2"><div class="card skeleton"></div><div class="card skeleton"></div></div>`;
  }
  const ds = state.ds;
  const sinceNote = name => {
    const a = ds.artistByKey.get(normalize(name));
    return a ? `In your history since ${fmtDate(a.first, { month: 'short', year: 'numeric' })}` : '';
  };
  const nameLink = name => {
    const a = ds.artistByKey.get(normalize(name));
    return a ? `<a href="${esc(artistHref(a))}">${esc(name)}</a>` : esc(name);
  };
  const img = (src, round) => src
    ? `<img src="${esc(src)}" alt="" width="40" height="40" loading="lazy" class="${round ? 'round' : ''}">`
    : `<span class="img-ph${round ? ' round' : ''}" aria-hidden="true"></span>`;
  const unavailable = '<div class="empty-note">Spotify didn’t send this part. Try again in a moment.</div>';
  const artists = (data.artists || []).map((a, i) => {
    const meta = [a.genres.slice(0, 2).map(titleCase).join(', '), sinceNote(a.name)].filter(Boolean).join(' · ');
    return `<li><span class="rank">${i + 1}</span>${img(a.image, true)}<span class="main"><span class="title">${nameLink(a.name)}</span>${meta ? `<span class="meta">${esc(meta)}</span>` : ''}</span></li>`;
  }).join('');
  const tracks = (data.tracks || []).map((t, i) => `<li><span class="rank">${i + 1}</span>${img(t.image, false)}<span class="main">
      <span class="title">${esc(t.name)}</span><span class="meta">${t.artists.map(nameLink).join(', ')}</span></span></li>`).join('');
  const recent = data.recent
    ? `<section class="section"><div class="section-head"><h2>Recently played</h2><span class="muted">${data.recent.length === 1 ? "Your last play" : `Your last ${data.recent.length} plays`}</span></div>
        <div class="card"><div class="table-wrap"><table class="data"><thead><tr><th>Played</th><th>Song</th><th>Artist</th></tr></thead><tbody>
        ${data.recent.map(r => `<tr><td class="date">${esc(fmtDateTime(r.playedAt))}</td><td class="title">${esc(r.name)}</td><td class="sub">${r.artists.map(nameLink).join(', ')}</td></tr>`).join('')}
        </tbody></table></div></div></section>`
    : '';
  const who = data.me ? `Connected as <b>${esc(data.me.name)}</b>. ` : '';
  return `${head(`${who}Spotify ranks these from your recent listening. It doesn't share play counts.`)}
    <div class="controls" style="margin-bottom:16px">${rangeSeg}</div>
    ${data.failed?.length ? `<p class="error-text" role="status" style="margin:0 0 16px">Couldn’t load ${esc(data.failed.join(' and '))}: ${esc(data.failedReason)} <button class="btn-link" data-action="spotify-retry">Try again</button></p>` : ''}
    <div class="grid grid-2">
      <div class="card"><h3>Top artists</h3>${data.artists === null ? unavailable : artists ? `<ol class="livelist">${artists}</ol>` : '<div class="empty-note">Not enough listening in this period yet.</div>'}</div>
      <div class="card"><h3>Top songs</h3>${data.tracks === null ? unavailable : tracks ? `<ol class="livelist">${tracks}</ol>` : '<div class="empty-note">Not enough listening in this period yet.</div>'}</div>
    </div>
    ${recent}`;
}

async function loadLiveRange(range) {
  live.loading = range;
  live.error = null;
  try {
    const data = await loadLive(SPOTIFY_CLIENT_ID, range);
    live.cache[range] = data;
    // Spotify knows artist genres; use them where we have none.
    let changed = false;
    for (const a of data.artists || []) {
      const k = normalize(a.name);
      if (a.genres[0] && !state.genres[k]) { state.genres[k] = titleCase(a.genres[0]); changed = true; }
    }
    if (changed) dbSet('genres', state.genres).catch(() => {});
  } catch (e) {
    console.error(e);
    live.error = e;
  } finally {
    live.loading = null;
    if (parseRoute().name === 'live') render();
  }
}

// ------------------------------------------------------------------ dashboard

function viewDashboard(params) {
  const ds = state.ds;
  const months = ds.months();
  let sel = months[months.length - 1];
  // If the newest month is still in progress, open on the last complete month instead.
  const lastDay = new Date(ds.last);
  const newestIsPartial = lastDay.getDate() < new Date(sel.y, sel.m + 1, 0).getDate();
  if (newestIsPartial && months.length > 1) sel = months[months.length - 2];
  const mp = /^(\d{4})-(\d{2})$/.exec(params.get('m') || '');
  if (mp) {
    const found = months.find(x => x.y === +mp[1] && x.m === +mp[2] - 1);
    if (found) sel = found;
  }
  const idx = months.findIndex(x => x.y === sel.y && x.m === sel.m);
  const from = new Date(sel.y, sel.m, 1).getTime();
  const to = new Date(sel.y, sel.m + 1, 1).getTime();
  const tot = ds.totals(from, to);
  // A partial month (data ends mid-month) is compared with the same days of the previous month.
  const partial = ds.last < to - 1 && ds.last >= from;
  const prevFrom = new Date(sel.y, sel.m - 1, 1).getTime();
  const prevTo = partial ? Math.min(from, new Date(sel.y, sel.m - 1, lastDay.getDate() + 1).getTime()) : from;
  const prevTot = ds.totals(prevFrom, prevTo);
  const prevName = partial ? `the same days of ${MONTHS[(sel.m + 11) % 12]}` : MONTHS[(sel.m + 11) % 12];

  let delta = '';
  if (prevTot.ms > 0) {
    const d = tot.ms / prevTot.ms - 1;
    delta = ` <span class="${d >= 0 ? 'delta-up' : 'delta-down'}">${d >= 0 ? '↑' : '↓'} ${pct(Math.abs(d))}</span> vs ${prevName}.`;
  }

  const monthArtists = ds.top('artists', { from, to, metric: 'ms', limit: 100000 });
  const topA = monthArtists[0];
  const topT = ds.top('tracks', { from, to, metric: 'plays', limit: 1 })[0];
  const newArtists = monthArtists.filter(x => x.item.first >= from);
  const mGenres = ds.topGenres(from, to);
  const mFun = ds.funStats(from, to);

  const monthOptions = months.map((x, i) => `<option value="${monthParam(x.y, x.m)}"${i === idx ? ' selected' : ''}>${fmtMonth(x.y, x.m)}</option>`).join('');
  const prevM = months[idx - 1], nextM = months[idx + 1];

  const demoBanner = state.meta.demo
    ? `<div class="card" style="margin-bottom:16px;display:flex;justify-content:space-between;gap:12px;align-items:center;flex-wrap:wrap">
        <span><b>You're looking at sample data.</b> <span class="muted">Artists and songs are made up.</span></span>
        <button class="btn btn-primary btn-sm" type="button" data-action="upload">Upload your own</button></div>`
    : '';

  const genreTile = mGenres.list.length
    ? tile('Top genre', esc(mGenres.list[0].genre), `${fmtHours(mGenres.list[0].ms)} h${mGenres.list[1] ? ` · then ${esc(mGenres.list[1].genre)}` : ''}`, { small: true })
    : tile('Top genre', '—', `<button class="btn-link" type="button" data-action="genres">Look up genres</button>`, { small: true });

  const highlights = `<div class="tiles highlights">
    ${topA ? tile('Top artist', artistLink(topA.item), `${fmtHours(topA.ms)} h · ${plural(topA.plays, 'play')}`, { small: true }) : ''}
    ${topT ? tile('Most played song', trackLink(topT.item), `${esc(ds.artists[topT.item.artistId].name)} · ${plural(topT.plays, 'play')}`, { small: true }) : ''}
    ${tile('New artists discovered', fmtNum(newArtists.length), newArtists.slice(0, 3).map(x => artistLink(x.item)).join(', ') || 'None this month')}
    ${genreTile}
    ${mFun.biggestDay ? tile('Biggest day', fmtDate(dayKeyToDate(mFun.biggestDay.day).getTime(), { weekday: 'short', month: 'short', day: 'numeric' }), `${fmtDuration(mFun.biggestDay.ms)} of music`, { small: true }) : ''}
    ${tile('Days you listened', `${mFun.activeDays ?? 0}<span class="faint" style="font-size:16px"> / ${new Date(sel.y, sel.m + 1, 0).getDate()}</span>`, `Usually around ${fmtHour(mFun.peakHour ?? 0)}`)}
  </div>`;

  return `${demoBanner}
  <section class="hero">
    <div class="hero-top">
      <span class="chip">Your month in music</span>
      <div class="month-nav">
        <button type="button" aria-label="Previous month" ${prevM ? `data-set="m=${monthParam(prevM.y, prevM.m)}"` : 'disabled'}>‹</button>
        <select data-param="m" aria-label="Month">${monthOptions}</select>
        <button type="button" aria-label="Next month" ${nextM ? `data-set="m=${monthParam(nextM.y, nextM.m)}"` : 'disabled'}>›</button>
      </div>
    </div>
    <h1>You listened to <strong>${hoursLabel(tot.ms)}</strong> of music in ${MONTHS[sel.m]} ${sel.y}${partial ? ' so far' : ''}.</h1>
    <p>That's ${plural(tot.plays, 'play')}: ${plural(tot.tracks, 'song')} from ${plural(tot.artists, 'artist')}.${delta}</p>
    ${highlights}
  </section>
  ${viewAllTime(sel)}`;
}

function viewAllTime(sel) {
  const ds = state.ds;
  const fun = ds.funStats();
  const totalDays = ds.totalMs / 86400000;
  const years = ds.years();
  const genres = ds.topGenres();
  const firstT = ds.tracks[ds.tid[0]];
  const firstA = ds.artists[ds.aid[0]];

  const streakStart = new Date(fun.streak.startUTCDay * 86400000);
  const streakEnd = new Date(fun.streak.endUTCDay * 86400000);
  const utcDate = d => d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

  const obsT = fun.obsession ? ds.tracks[fun.obsession.trackId] : null;
  const nightOwl = fun.nightShare >= 0.1;

  const tiles = [
    tile('Total listening', `${fmtNum(ds.totalMs / 3600000)} h`, `That's ${totalDays.toFixed(1)} days of music since ${fmtDate(ds.first, { month: 'short', year: 'numeric' })}`),
    tile('Plays', fmtNum(ds.n), `${fmtNum(ds.n / Math.max(1, fun.activeDays))} a day on days you listened`),
    tile('Artists', fmtNum(ds.artists.length), `${fmtNum(ds.tracks.length)} different songs`),
    tile('First song ever', trackLink(firstT), `${artistLink(firstA)} · ${fmtDate(ds.first)}`, { small: true }),
    tile('Longest streak', plural(fun.streak.days, 'day'), `${utcDate(streakStart)} – ${utcDate(streakEnd)}`),
    tile('Biggest day ever', fmtDuration(fun.biggestDay.ms), fmtDate(dayKeyToDate(fun.biggestDay.day).getTime(), { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })),
    obsT ? tile('Most obsessed', trackLink(obsT), `${plural(fun.obsession.count, 'play')} on ${fmtDate(dayKeyToDate(fun.obsession.day).getTime())} · ${esc(ds.artists[obsT.artistId].name)}`, { small: true }) : '',
    tile(nightOwl ? 'Night owl' : 'Peak hour', fmtHour(fun.peakHour), nightOwl ? `${pct(fun.nightShare)} of your listening happens between midnight and 5am` : `Your favorite hour to listen. Busiest day: ${DAYS_SHORT[fun.peakWeekday]}`),
    fun.loyal ? tile('Most loyal', artistLink(fun.loyal.artist), `On rotation for ${(fun.loyal.span / (365.25 * 86400000)).toFixed(1)} years`, { small: true }) : '',
    fun.skipRate != null ? tile('Skip rate', pct(fun.skipRate), 'Of plays you skipped (where the service records skips)') : '',
  ].join('');

  const hours = ds.hourHistogram();
  const hourChart = barChart(hours.map((v, h) => ({ label: fmtHour(h), value: v / 3600000, tip: `${fmtHour(h)} · ${fmtHours(v)} h` })), {
    height: 140, tickEvery: 3, axisFmt: v => `${fmtNum(v)}h`, ariaLabel: 'Listening by hour of day',
  });
  const wd = ds.weekdayHistogram();
  const order = [1, 2, 3, 4, 5, 6, 0];
  const wdChart = barChart(order.map(d => ({ label: DAYS_SHORT[d], value: wd[d] / 3600000, tip: `${DAYS_SHORT[d]} · ${fmtHours(wd[d])} h` })), {
    height: 140, tickEvery: 1, axisFmt: v => `${fmtNum(v)}h`, ariaLabel: 'Listening by day of week',
  });
  const disc = years.map(y => ({ y, n: ds.discoveries(new Date(y, 0, 1).getTime(), new Date(y + 1, 0, 1).getTime()).length }));
  const discChart = barChart(disc.map(d => ({ label: String(d.y), value: d.n, tip: `${d.y} · ${plural(d.n, 'new artist')}`, href: href('years') })), {
    height: 140, tickEvery: 1, axisFmt: v => fmtNum(v), ariaLabel: 'New artists discovered per year',
  });

  const maxG = genres.list[0]?.ms ?? 0;
  const genreCard = genres.list.length
    ? `<div class="card"><h3>Top genres <span class="faint" style="font-weight:400">· ${pct(genres.coverage)} of listening has a known genre</span></h3>
        <ul class="ranklist">${genres.list.slice(0, 8).map((g, i) => `<li><span class="rank">${i + 1}</span>
          <span class="main"><span class="title">${esc(g.genre)}</span>${rankBar(g.ms, maxG)}</span>
          <span class="val">${fmtNum(g.ms / 3600000)} h<small>${plural(g.artists, 'artist')}</small></span></li>`).join('')}</ul>
        <div style="margin-top:10px"><button class="btn-link" type="button" data-action="genres">Look up more genres</button></div></div>`
    : `<div class="card"><h3>Top genres</h3>
        <p class="muted" style="margin-top:0">Spotify exports don't include genres. Rewind can look up your top artists on MusicBrainz, a free public music database. Only artist names are sent, about one per second.</p>
        <button class="btn btn-primary btn-sm" type="button" data-action="genres">Look up genres</button></div>`;

  return `<section class="section">
    <div class="section-head"><h2>All time</h2><span class="muted">${fmtDate(ds.first)} – ${fmtDate(ds.last)}</span></div>
    <div class="tiles">${tiles}</div>
  </section>
  <section class="section">
    <div class="card">
      <div class="section-head"><h3 style="margin:0">Hours per month</h3><span class="faint" style="font-size:13px">Click a bar to see that month</span></div>
      ${monthlyChart(ds.monthly(), { linkMonths: true, highlightKey: sel.y * 12 + sel.m, label: 'Hours listened per month, all time' })}
    </div>
  </section>
  <section class="section grid grid-3">
    <div class="card"><h3>When you listen</h3>${hourChart}</div>
    <div class="card"><h3>Day of week</h3>${wdChart}</div>
    <div class="card"><h3>New artists per year</h3>${discChart}</div>
  </section>
  <section class="section grid grid-2">
    ${genreCard}
    <div class="card"><h3>Top artists all time</h3>${rankList('artists', ds.top('artists', { metric: 'ms', limit: 8 }), 'ms')}
      <div style="margin-top:10px"><a class="btn-link" href="${esc(href('top', [], { metric: 'ms' }))}">See all top charts →</a></div></div>
  </section>`;
}

// ------------------------------------------------------------------ rank list

function rankList(kind, rows, metric) {
  const ds = state.ds;
  if (!rows.length) return `<div class="empty-note">Nothing in this range.</div>`;
  const max = metric === 'ms' ? rows[0].ms : rows[0].plays;
  return `<ol class="ranklist">${rows.map((r, i) => {
    const v = metric === 'ms' ? r.ms : r.plays;
    const primary = metric === 'ms' ? `${fmtHours(r.ms)} h` : fmtNum(r.plays);
    const secondary = metric === 'ms' ? plural(r.plays, 'play') : `${fmtHours(r.ms)} h`;
    const title = kind === 'artists'
      ? `<a class="title" href="${esc(artistHref(r.item))}">${esc(r.item.name)}</a>`
      : `<a class="title" href="${esc(trackHref(r.item))}">${esc(r.item.name)}</a>`;
    const meta = kind === 'artists'
      ? `<span class="meta">Since ${fmtDate(r.item.first, { month: 'short', year: 'numeric' })}${ds.genreOf(r.item) ? ` · ${esc(ds.genreOf(r.item))}` : ''}</span>`
      : `<span class="meta">${artistLink(ds.artists[r.item.artistId])}</span>`;
    return `<li><span class="rank">${i + 1}</span><span class="main">${title}${meta}${rankBar(v, max)}</span>
      <span class="val">${primary}<small>${secondary}</small></span></li>`;
  }).join('')}</ol>`;
}

// ------------------------------------------------------------------ search

function viewSearch(params) {
  const ds = state.ds;
  const q = (params.get('q') || '').trim();
  if (!q) {
    const top = ds.top('artists', { metric: 'ms', limit: 12 });
    return `<div class="page-head"><div><h1>Search</h1><p class="muted">Type an artist or song in the search bar above.</p></div></div>
      <div class="card"><h3>Try one of your top artists</h3>
        <div style="display:flex;flex-wrap:wrap;gap:8px">${top.map(r => `<a class="btn btn-sm" href="${esc(href('search', [], { q: r.item.name }))}">${esc(r.item.name)}</a>`).join('')}</div>
      </div>`;
  }
  const res = ds.search(q);
  const nq = normalize(q);
  const best = res.artists[0];
  const exact = best && (best.key === nq || best.key === `the ${nq}` || `the ${best.key}` === nq);
  const otherArtists = exact ? res.artists.slice(1) : res.artists;

  if (!res.artists.length && !res.tracks.length) {
    return `<div class="page-head"><div><h1>No results for “${esc(q)}”</h1><p class="muted">Nothing in your history matches. Check the spelling, or try part of the name.</p></div></div>`;
  }

  let html = `<div class="page-head"><div><h1>Results for “${esc(q)}”</h1>
    <p class="muted">${plural(res.artists.length, 'artist')}${res.artists.length >= 25 ? '+' : ''} · ${plural(res.trackTotal, 'song')} with a matching title</p></div></div>`;

  if (exact) html += artistSpotlight(best, params, { compact: true });

  if (otherArtists.length) {
    const cols = [
      { key: 'name', label: exact ? 'Other matching artists' : 'Artist', get: a => a.name.toLowerCase(), cell: a => artistLink(a), cls: 'title' },
      { key: 'first', label: 'First listened', get: a => a.first, firstDir: 'asc', cell: a => fmtDate(a.first), cls: 'date' },
      { key: 'last', label: 'Last listened', get: a => a.last, firstDir: 'desc', cell: a => fmtDate(a.last), cls: 'date' },
      { key: 'songs', label: 'Songs', num: true, get: a => a.trackIds.length, cell: a => fmtNum(a.trackIds.length) },
      { key: 'plays', label: 'Plays', num: true, get: a => a.plays, cell: a => fmtNum(a.plays) },
      { key: 'ms', label: 'Time', num: true, get: a => a.ms, cell: a => fmtDuration(a.ms) },
    ];
    html += `<section class="section"><div class="section-head"><h2>${exact ? 'Other artists' : 'Artists'}</h2></div>
      <div class="card">${sortableTable(otherArtists, cols, { param: 'asort', params, defaultSort: 'ms:desc', limit: 25 })}</div></section>`;
  }

  if (res.tracks.length) {
    html += `<section class="section"><div class="section-head"><h2>Songs titled “${esc(q)}”</h2>
        <div class="controls">${sortShortcut('tsort', params, 'plays:desc')}</div></div>
      <div class="card">${trackTable(res.tracks, { showArtist: true, param: 'tsort', params, defaultSort: 'plays:desc', moreParam: 'tall', limit: 50 })}</div></section>`;
  }
  return html;
}

function firstListenSentence(a) {
  const ds = state.ds;
  const ft = ds.tracks[ds.tid[a.firstIdx]];
  return `You first listened to ${esc(a.name)} on <strong>${esc(fmtDate(a.first, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }))}</strong>, starting with “${trackLink(ft)}”.`;
}

function artistSpotlight(a, params, { compact = false } = {}) {
  const ds = state.ds;
  const tracks = a.trackIds.map(id => ds.tracks[id]);
  const series = ds.monthly({ from: new Date(new Date(a.first).getFullYear(), new Date(a.first).getMonth(), 1).getTime(), artistId: a.id });
  const peak = series.reduce((b, s) => (s.ms > (b?.ms ?? -1) ? s : b), null);
  const yearTotals = new Map();
  for (const s of series) yearTotals.set(s.y, (yearTotals.get(s.y) ?? 0) + s.ms);
  const peakYear = [...yearTotals].sort((x, y) => y[1] - x[1])[0];
  const genre = ds.genreOf(a);

  return `<section class="spotlight">
    <div class="card">
      ${compact ? '<span class="chip">Artist</span>' : ''}
      <div style="display:flex;justify-content:space-between;gap:12px;align-items:flex-start;flex-wrap:wrap;margin-top:${compact ? '10px' : '0'}">
        <div>
          ${compact ? `<h2 style="font-size:28px"><a href="${esc(artistHref(a))}" style="text-decoration:none">${esc(a.name)}</a></h2>` : `<h1>${esc(a.name)}</h1>`}
          <div style="display:flex;gap:6px;margin-top:8px;flex-wrap:wrap">
            <span class="chip">#${a.rank} all time</span>${genre ? `<span class="chip">${esc(genre)}</span>` : ''}
          </div>
        </div>
        ${compact ? `<a class="btn btn-sm" href="${esc(artistHref(a))}">Full artist page →</a>` : ''}
      </div>
      <p class="first-listen">${firstListenSentence(a)}</p>
      <p class="muted" style="margin:6px 0 0">Most recently on ${fmtDate(a.last, { year: 'numeric', month: 'long', day: 'numeric' })}.</p>
    </div>
    <div class="tiles">
      ${tile('Plays', fmtNum(a.plays))}
      ${tile('Listening time', `${fmtHours(a.ms)} h`)}
      ${tile('Songs', fmtNum(tracks.length))}
      ${peak ? tile('Peak month', fmtMonth(peak.y, peak.m, true), `${fmtHours(peak.ms)} h`) : ''}
      ${peakYear ? tile('Peak year', String(peakYear[0]), `${fmtHours(peakYear[1])} h`) : ''}
    </div>
    <div class="card"><h3>Listening over time</h3>${monthlyChart(series, { label: `Hours of ${a.name} per month` })}</div>
    <div>
      <div class="section-head"><h2>Songs <span class="faint num">(${fmtNum(tracks.length)})</span></h2>
        <div class="controls">${sortShortcut('sort', params, 'first:asc')}</div></div>
      <div class="card">${trackTable(tracks, { params, defaultSort: 'first:asc' })}</div>
    </div>
  </section>`;
}

// ------------------------------------------------------------------ artist & track pages

function viewArtist(key, params) {
  const ds = state.ds;
  const a = ds.artistByKey.get(key);
  if (!a) return notFound('artist');
  return `<div class="crumbs"><a href="#/search">Search</a> › Artist</div>
    ${artistSpotlight(a, params)}
    <section class="section">${playLog(ds.playIndices({ artistId: a.id }), { params, showArtist: false })}</section>`;
}

function viewTrack(artistKey, slug, params) {
  const ds = state.ds;
  const t = ds.trackByKey.get(`${artistKey}\u0001${slug}`);
  if (!t) return notFound('song');
  const a = ds.artists[t.artistId];
  const series = ds.monthly({ from: new Date(new Date(t.first).getFullYear(), new Date(t.first).getMonth(), 1).getTime(), trackId: t.id });
  const idx = ds.playIndices({ trackId: t.id });
  const songRank = ds.top('tracks', { metric: 'plays', limit: 100000 }).findIndex(r => r.item.id === t.id) + 1;
  const peak = series.reduce((b, s) => (s.plays > (b?.plays ?? -1) ? s : b), null);
  return `<div class="crumbs"><a href="#/search">Search</a> › ${artistLink(a)} › Song</div>
    <section class="spotlight">
      <div class="card">
        <h1>${esc(t.name)}</h1>
        <p class="muted" style="margin:6px 0 0">${artistLink(a)}${t.album ? ` · ${esc(t.album)}` : ''}</p>
        <p class="first-listen">You first played it on <strong>${esc(fmtDate(t.first, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }))}</strong>${t.first === a.first ? `, and it was your first ever ${esc(a.name)} song` : ''}.</p>
        <p class="muted" style="margin:6px 0 0">Most recently on ${fmtDate(t.last, { year: 'numeric', month: 'long', day: 'numeric' })}.</p>
      </div>
      <div class="tiles">
        ${tile('Plays', fmtNum(t.plays), `#${songRank} most played song overall`)}
        ${tile('Listening time', fmtDuration(t.ms))}
        ${peak ? tile('Peak month', fmtMonth(peak.y, peak.m, true), plural(peak.plays, 'play')) : ''}
      </div>
      <div class="card"><h3>Plays per month</h3>${monthlyChart(series, { metric: 'plays', label: `Plays of ${t.name} per month` })}</div>
    </section>
    <section class="section">${playLog(idx, { params, showArtist: false, showTrack: false })}</section>`;
}

function notFound(what) {
  return `<div class="card empty-note">That ${what} isn't in your history${state.settings.minMs ? ` (or only has plays shorter than ${state.settings.minMs / 1000}s)` : ''}. <a href="#/search">Back to search</a></div>`;
}

// ------------------------------------------------------------------ top charts

function viewTop(params) {
  const ds = state.ds;
  const range = rangeFromParam(params.get('range'));
  const metric = params.get('metric') === 'ms' ? 'ms' : 'plays';
  const n = params.get('n') === '100' ? 100 : 50;
  const months = ds.months();
  const years = ds.years();
  const last = months[months.length - 1];
  const curY = range.y ?? last.y;
  const curM = range.m ?? last.m;

  const modeSeg = seg([
    ['all', 'All time', 'range=all'],
    ['year', 'Year', `range=y${curY}`],
    ['month', 'Month', `range=m${monthParam(curY, range.mode === 'year' ? (months.filter(x => x.y === curY).pop()?.m ?? curM) : curM)}`],
    ['custom', 'Custom', `range=c${isoDate(range.mode === 'all' ? new Date(last.y, 0, 1).getTime() : range.from)}~${isoDate(range.mode === 'all' ? ds.last : range.to - 1)}`],
  ], range.mode);

  let picker = '';
  if (range.mode === 'year') {
    picker = `<label>Year <select data-param="range">${years.map(y => `<option value="y${y}"${y === range.y ? ' selected' : ''}>${y}</option>`).join('')}</select></label>`;
  } else if (range.mode === 'month') {
    picker = `<label>Month <select data-param="range">${[...months].reverse().map(x => `<option value="m${monthParam(x.y, x.m)}"${x.y === range.y && x.m === range.m ? ' selected' : ''}>${fmtMonth(x.y, x.m)}</option>`).join('')}</select></label>`;
  } else if (range.mode === 'custom') {
    picker = `<label>From <input type="date" data-range="from" value="${range.fromStr}" min="${isoDate(ds.first)}" max="${isoDate(ds.last)}"></label>
      <label>To <input type="date" data-range="to" value="${range.toStr}" min="${isoDate(ds.first)}" max="${isoDate(ds.last)}"></label>`;
  }
  const metricSeg = seg([['plays', 'By plays', 'metric=plays'], ['ms', 'By time', 'metric=ms']], metric);

  const tot = ds.totals(range.from, range.to);
  const artists = ds.top('artists', { from: range.from, to: range.to, metric, limit: n });
  const tracks = ds.top('tracks', { from: range.from, to: range.to, metric, limit: n });

  let chart = '';
  if (range.mode === 'year' || range.mode === 'all' || (range.mode === 'custom' && range.to - range.from > 62 * 86400000)) {
    const series = ds.monthly({ from: range.mode === 'all' ? undefined : range.from, to: range.mode === 'all' ? undefined : range.to });
    const data = series.map(s => ({
      label: MONTHS_SHORT[s.m], value: s.ms / 3600000,
      tip: `${fmtMonth(s.y, s.m)} · ${fmtHours(s.ms)} h · ${plural(s.plays, 'play')}`,
      href: monthHref(s.y, s.m),
    }));
    const spanYears = series.length > 30;
    chart = `<div class="card" style="margin-bottom:16px"><div class="section-head"><h3 style="margin:0">Hours per month</h3><span class="faint" style="font-size:13px">Click a month to drill in</span></div>
      ${barChart(data, { height: 140, axisFmt: v => `${fmtNum(v)}h`, ariaLabel: 'Hours per month in range',
        tickEvery: spanYears ? 12 : Math.max(1, Math.ceil(series.length / 12)),
        tickLabel: (d, i) => (spanYears ? String(series[i].y) : MONTHS_SHORT[series[i].m]) })}</div>`;
  } else if (range.mode === 'month') {
    const daysIn = new Date(range.y, range.m + 1, 0).getDate();
    const daily = ds.dailyForYear(range.y);
    const data = Array.from({ length: daysIn }, (_, i) => {
      const k = range.y * 10000 + (range.m + 1) * 100 + (i + 1);
      const v = daily.get(k) ?? 0;
      return { label: String(i + 1), value: v / 3600000, tip: `${fmtDate(new Date(range.y, range.m, i + 1).getTime(), { weekday: 'short', month: 'short', day: 'numeric' })} · ${fmtDuration(v)}` };
    });
    chart = `<div class="card" style="margin-bottom:16px"><h3>Hours per day</h3>${barChart(data, { height: 120, tickEvery: 5, axisFmt: v => `${v.toFixed(v < 2 ? 1 : 0)}h`, ariaLabel: 'Hours per day' })}</div>`;
  }

  return `<div class="page-head"><div><h1>Top charts</h1>
      <p class="muted">${esc(range.label)} · ${plural(tot.plays, 'play')} · ${fmtHours(tot.ms)} hours · ${plural(tot.artists, 'artist')}</p></div></div>
    <div class="controls" style="margin-bottom:16px">${modeSeg}${picker}<span style="flex:1"></span>${metricSeg}</div>
    ${chart}
    <div class="grid grid-2">
      <div class="card"><h3>Top artists</h3>${rankList('artists', artists, metric)}</div>
      <div class="card"><h3>Top songs</h3>${rankList('tracks', tracks, metric)}</div>
    </div>
    <div class="table-foot"><button class="btn btn-sm" type="button" data-set="n=${n === 50 ? '100' : ''}">${n === 50 ? 'Show top 100' : 'Show top 50'}</button></div>`;
}

// ------------------------------------------------------------------ years

function viewYears(params) {
  const ds = state.ds;
  const kind = params.get('kind') === 'songs' ? 'songs' : 'artists';
  const order = params.get('order') === 'asc' ? 'asc' : 'desc';
  const metric = params.get('metric') === 'ms' ? 'ms' : 'plays';
  const years = ds.years();
  const list = order === 'desc' ? [...years].reverse() : years;

  const cards = list.map(y => {
    const from = new Date(y, 0, 1).getTime(), to = new Date(y + 1, 0, 1).getTime();
    const tot = ds.totals(from, to);
    if (!tot.plays) {
      return `<article class="card year-card" id="year-${y}"><div><div class="year-title"><h2>${y}</h2><span class="year-stats">No listening recorded</span></div></div></article>`;
    }
    const top = ds.top(kind === 'artists' ? 'artists' : 'tracks', { from, to, metric, limit: 5 });
    const newCount = ds.discoveries(from, to).length;
    const months = ds.monthly({ from, to });
    const items = top.map((r, i) => {
      const val = metric === 'ms' ? `${fmtHours(r.ms)} h` : plural(r.plays, 'play');
      const main = kind === 'artists'
        ? `<a href="${esc(artistHref(r.item))}">${esc(r.item.name)}</a><span>Since ${fmtDate(r.item.first, { month: 'short', year: 'numeric' })}</span>`
        : `<a href="${esc(trackHref(r.item))}">${esc(r.item.name)}</a><span>${esc(ds.artists[r.item.artistId].name)}</span>`;
      return `<li><span class="r">${i + 1}</span><span class="t">${main}</span><span class="v">${val}</span></li>`;
    }).join('');
    const strip = months.map(s => `<a href="${esc(monthHref(s.y, s.m))}" data-tip="${esc(`${fmtMonth(s.y, s.m)} · ${fmtHours(s.ms)} h`)}">${MONTHS_SHORT[s.m].slice(0, 1)}<b>${s.ms ? fmtNum(s.ms / 3600000) : '·'}</b></a>`).join('');
    return `<article class="card year-card" id="year-${y}">
      <div>
        <div class="year-title"><h2>${y}</h2>
          <span class="year-stats">${fmtNum(tot.ms / 3600000)} h · ${plural(tot.plays, 'play')} · ${plural(newCount, 'new artist')}</span></div>
        <ol class="top5">${items}</ol>
        <div style="margin-top:10px"><a class="btn-link" href="${esc(href('top', [], { range: `y${y}`, metric }))}">Full ${y} chart →</a></div>
      </div>
      <div style="min-width:0">
        ${yearHeatmap(y, ds.dailyForYear(y), monthHref)}
        <div class="month-strip" aria-label="Hours per month">${strip}</div>
      </div>
    </article>`;
  }).join('');

  return `<div class="page-head"><div><h1>Year by year</h1><p class="muted">Your top 5 for every year, with a day-by-day calendar of how much you listened.</p></div>
      <div class="controls">
        ${seg([['artists', 'Top artists', 'kind=artists'], ['songs', 'Top songs', 'kind=songs']], kind)}
        ${seg([['plays', 'Plays', 'metric=plays'], ['ms', 'Time', 'metric=ms']], metric)}
        ${seg([['desc', 'Newest first', 'order=desc'], ['asc', 'Oldest first', 'order=asc']], order)}
      </div></div>
    <div class="year-jump" style="margin-bottom:16px">${list.map(y => `<button class="btn btn-sm" type="button" data-action="jump" data-year="${y}">${y}</button>`).join('')}</div>
    ${cards}`;
}

// ------------------------------------------------------------------ dialogs & toasts

const dialog = () => document.getElementById('dialog');

function openDialog(html, { closable = true } = {}) {
  const d = dialog();
  d.innerHTML = html;
  d.dataset.closable = closable ? '1' : '';
  if (!d.open) d.showModal();
}
function closeDialog() {
  const d = dialog();
  if (d.open) d.close();
}

function toast(msg, { action, onAction, timeout = 6000 } = {}) {
  const wrap = document.getElementById('toasts');
  const el = document.createElement('div');
  el.className = 'toast';
  el.innerHTML = `<span>${esc(msg)}</span>${action ? `<button type="button">${esc(action)}</button>` : ''}`;
  if (action) el.querySelector('button').addEventListener('click', () => { onAction?.(); el.remove(); });
  wrap.appendChild(el);
  if (timeout) setTimeout(() => el.remove(), timeout);
  return el;
}

function openSettings() {
  const ds = state.ds;
  const s = state.settings;
  const minOpts = [[0, 'Count every play'], [10000, '10 seconds or more'], [30000, '30 seconds or more (Spotify’s definition of a stream)'], [60000, '1 minute or more']];
  const sources = state.meta.sources ?? [];
  openDialog(`<form method="dialog">
    <div class="d-body">
      <h2>Settings &amp; data</h2>
      <p class="muted" style="margin:0">${state.meta.demo ? 'Sample data loaded. ' : ''}${fmtNum(state.raw.length)} plays stored in this browser${ds.n ? `, ${fmtDate(ds.first)} – ${fmtDate(ds.last)}` : ''}.</p>
      ${sources.length ? `<div class="report" style="margin-top:10px">${sources.map(x => `<div><span>${esc(x.name)}</span><span class="faint nowrap">${x.plays ? plural(x.plays, 'play') : esc(x.kind)}</span></div>`).join('')}</div>` : ''}
      <fieldset>
        <legend>What counts as a play?</legend>
        ${minOpts.map(([v, l]) => `<label class="opt"><input type="radio" name="minMs" value="${v}"${s.minMs === v ? ' checked' : ''}> ${l}</label>`).join('')}
        <div class="faint" style="font-size:13px">Shorter plays are ignored everywhere, including “first listened” dates.</div>
      </fieldset>
      <fieldset>
        <legend>Theme</legend>
        ${[['auto', 'Match system'], ['light', 'Light'], ['dark', 'Dark']].map(([v, l]) => `<label class="opt"><input type="radio" name="theme" value="${v}"${s.theme === v ? ' checked' : ''}> ${l}</label>`).join('')}
      </fieldset>
      ${LASTFM_API_KEY ? `<fieldset>
        <legend>Last.fm</legend>
        <div class="muted" style="font-size:14px">${state.meta.lastfm ? `Imported from <b>${esc(state.meta.lastfm.user)}</b>, last updated ${fmtDate(state.meta.lastfm.syncedAt)}.` : 'Import your full scrobble history with just a username.'}</div>
        <div class="btn-row" style="margin-top:10px">
          ${state.meta.lastfm ? `<button class="btn btn-sm" type="button" data-action="lastfm-update">Get new scrobbles</button>` : ''}
          <button class="btn btn-sm" type="button" data-action="add-data">${state.meta.lastfm ? 'Import another account' : 'Import from Last.fm'}</button>
        </div>
      </fieldset>` : ''}
      ${SPOTIFY_CLIENT_ID ? `<fieldset>
        <legend>Spotify live</legend>
        <div class="muted" style="font-size:14px">${isConnected() ? 'Connected in this tab.' : 'Not connected.'} Shows your current top artists and songs.</div>
        <div class="btn-row" style="margin-top:10px">
          ${isConnected()
            ? '<a class="btn btn-sm" href="#/live" data-action="close-dialog">Open Spotify live</a><button class="btn btn-sm" type="button" data-action="spotify-disconnect">Disconnect</button>'
            : '<button class="btn btn-sm" type="button" data-action="spotify-connect">Connect Spotify</button>'}
        </div>
      </fieldset>` : ''}
      <fieldset>
        <legend>Genres</legend>
        <div class="muted" style="font-size:14px">${Object.entries(state.genres).filter(([k, v]) => v && !k.startsWith('__miss:')).length} artists have a genre. Spotify exports have none, so Rewind can look up your top artists on MusicBrainz.</div>
        <button class="btn btn-sm" type="button" data-action="genres" style="margin-top:8px">Look up genres for top artists</button>
      </fieldset>
    </div>
    <div class="d-foot">
      <button class="btn btn-danger" type="button" data-action="clear">Delete all data</button>
      <span style="flex:1"></span>
      <button class="btn btn-primary" value="close">Done</button>
    </div></form>`);
  dialog().querySelectorAll('input[name="minMs"]').forEach(r => r.addEventListener('change', () => {
    state.settings.minMs = +r.value; saveSettings(); rebuild(); render();
  }));
  dialog().querySelectorAll('input[name="theme"]').forEach(r => r.addEventListener('change', () => {
    state.settings.theme = r.value; saveSettings(); applyTheme();
  }));
}

// ------------------------------------------------------------------ import

let importing = false;
async function importFiles(files) {
  if (importing || !files?.length) return;
  importing = true;
  const progress = text => {
    const el = dialog().querySelector('[data-progress]');
    if (el) el.textContent = text;
  };
  openDialog(`<div class="d-body" style="text-align:center"><div class="spinner"></div><h2>Importing your history</h2>
    <div class="muted" data-progress>Starting…</div></div>`, { closable: false });
  try {
    const { sources, skipped } = await collectSources([...files], progress);
    progress('Parsing…');
    await new Promise(r => setTimeout(r, 30));
    const parsed = parseSources(sources);
    const base = state.meta.demo ? [] : state.raw;
    const merged = mergePlays(base, parsed.plays);

    if (!parsed.plays.length) {
      openDialog(`<form method="dialog"><div class="d-body"><h2>No listening history found</h2>
        <p class="muted">Rewind couldn't find plays in ${files.length === 1 ? 'that file' : 'those files'}. It looks for:</p>
        <ul class="muted"><li>Spotify: <code>Streaming_History_Audio_*.json</code> or <code>StreamingHistory*.json</code></li>
        <li>Apple Music: <code>Apple Music Play Activity.csv</code> or <code>Play History Daily Tracks.csv</code></li></ul>
        ${reportList(parsed.report, skipped)}</div>
        <div class="d-foot"><button class="btn btn-primary" value="close">OK</button></div></form>`);
      return;
    }

    if (state.meta.demo) { state.genres = {}; state.meta = { sources: [], demo: false }; }
    state.raw = merged.plays;
    Object.assign(state.genres, parsed.genres);
    state.meta.sources = [...(state.meta.sources ?? []), ...parsed.report];
    state.meta.demo = false;
    progress('Building your stats…');
    await new Promise(r => setTimeout(r, 30));
    rebuild();
    await persist();
    location.hash = '#/';
    render();
    openDialog(`<form method="dialog"><div class="d-body"><h2>Imported ${plural(merged.added, 'play')}</h2>
      <p class="muted" style="margin-top:0">${merged.duplicates ? `${plural(merged.duplicates, 'duplicate')} skipped. ` : ''}You now have ${fmtNum(state.ds.n)} plays from ${fmtDate(state.ds.first)} to ${fmtDate(state.ds.last)}${state.settings.minMs ? ` (counting plays of ${state.settings.minMs / 1000}s or more)` : ''}.</p>
      ${reportList(parsed.report, skipped)}</div>
      <div class="d-foot"><button class="btn btn-primary" value="close">Let's go</button></div></form>`);
  } catch (e) {
    console.error(e);
    openDialog(`<form method="dialog"><div class="d-body"><h2>Import failed</h2><p class="muted">${esc(e.message)}</p></div>
      <div class="d-foot"><button class="btn btn-primary" value="close">OK</button></div></form>`);
  } finally {
    importing = false;
  }
}

function progressDialog(title) {
  openDialog(`<div class="d-body" style="text-align:center"><div class="spinner"></div><h2>${esc(title)}</h2>
    <div class="muted" data-progress>Starting…</div>
    <div class="progress" data-bar hidden><span style="width:0%"></span></div></div>
    <div class="d-foot" style="justify-content:center"><button class="btn" type="button" data-action="cancel-import">Cancel</button></div>`, { closable: false });
  return (text, fraction) => {
    const el = dialog().querySelector('[data-progress]');
    if (el) el.textContent = text;
    const bar = dialog().querySelector('[data-bar]');
    if (bar && fraction != null) { bar.hidden = false; bar.firstElementChild.style.width = `${Math.round(fraction * 100)}%`; }
  };
}

let importCtrl = null;
async function importLastfm(rawUser) {
  const user = String(rawUser ?? '').trim();
  if (importing || !user || !LASTFM_API_KEY) return;
  importing = true;
  const ctrl = (importCtrl = new AbortController());
  const progress = progressDialog('Importing from Last.fm');
  try {
    progress('Checking your Last.fm account…');
    const info = await getUserInfo(user, LASTFM_API_KEY, ctrl.signal);
    const prev = state.meta.lastfm;
    const sameUser = !state.meta.demo && prev && normalize(prev.user) === normalize(info.name);
    const fromMs = sameUser ? prev.lastTs : 0;
    const { plays } = await fetchScrobbles({
      user: info.name, apiKey: LASTFM_API_KEY, fromMs, signal: ctrl.signal,
      onProgress: ({ done, totalPages, total }) => progress(
        `Downloaded ${fmtNum(Math.min(done * 200, total))} of ${fmtNum(total)} scrobbles…`, done / totalPages),
    });
    if (!plays.length) {
      openDialog(`<form method="dialog"><div class="d-body"><h2>${sameUser ? 'You’re up to date' : 'No scrobbles found'}</h2>
        <p class="muted">${sameUser ? `There are no new scrobbles for ${esc(info.name)} since the last import.` : `Last.fm has no recorded plays for ${esc(info.name)} yet.`}</p></div>
        <div class="d-foot"><button class="btn btn-primary" value="close">OK</button></div></form>`);
      return;
    }
    progress('Building your stats…', 1);
    await new Promise(r => setTimeout(r, 30));
    if (state.meta.demo) { state.raw = []; state.genres = {}; state.meta = { sources: [], demo: false }; }
    const merged = mergePlays(state.raw, plays);
    let lastTs = fromMs || 0;
    for (const p of plays) if (p.t > lastTs) lastTs = p.t;
    state.raw = merged.plays;
    state.meta.lastfm = { user: info.name, lastTs, syncedAt: Date.now() };
    const srcName = `Last.fm · ${info.name}`;
    const sources = (state.meta.sources ?? []).filter(x => x.name !== srcName);
    const prevCount = (state.meta.sources ?? []).find(x => x.name === srcName)?.plays ?? 0;
    sources.push({ name: srcName, kind: 'Last.fm scrobbles', plays: prevCount + plays.length });
    state.meta.sources = sources;
    rebuild();
    await persist();
    location.hash = '#/';
    render();
    const matched = merged.duplicates;
    openDialog(`<form method="dialog"><div class="d-body"><h2>Imported ${plural(merged.added, 'play')} from Last.fm</h2>
      <p class="muted" style="margin-top:0">${matched ? `${plural(matched, 'scrobble')} ${matched === 1 ? 'was' : 'were'} already in your history (for example from your Spotify export) and counted once. ` : ''}You now have ${fmtNum(state.ds.n)} plays from ${fmtDate(state.ds.first)} to ${fmtDate(state.ds.last)}.</p>
      <p class="fine">Last.fm doesn't record how long you listened, so listening time for these plays is estimated at ${LASTFM_EST_MS / 60000} minutes each. Use “Get new scrobbles” in settings to update later.</p></div>
      <div class="d-foot"><button class="btn btn-primary" value="close">Let's go</button></div></form>`);
  } catch (e) {
    if (e.name === 'AbortError') { closeDialog(); toast('Import cancelled. Nothing was changed.'); return; }
    console.error(e);
    openDialog(`<form method="dialog"><div class="d-body"><h2>Last.fm import failed</h2><p class="muted">${esc(lastfmErrorMessage(e, user))}</p></div>
      <div class="d-foot"><button class="btn btn-primary" value="close">OK</button></div></form>`);
  } finally {
    importing = false;
    importCtrl = null;
  }
}

/** "Upload data" chooser: files or Last.fm. */
function openAddData() {
  if (!LASTFM_API_KEY) { document.getElementById('file-input').click(); return; }
  const prev = state.meta.lastfm;
  openDialog(`<div class="d-body">
      <h2>Add listening data</h2>
      <p class="muted" style="margin-top:0">New plays are merged with what you already have. Duplicates are counted once.</p>
      <section class="add-option">
        <h3>Upload your data export</h3>
        <p class="muted">The .zip from Spotify or Apple, or the files inside it.</p>
        <div class="btn-row"><button class="btn btn-primary" type="button" data-action="upload-files">${UPLOAD_ICON} Choose files</button></div>
        <p class="fine">Don't have it yet? <a href="${SPOTIFY_PRIVACY_URL}" target="_blank" rel="noopener noreferrer">Request from Spotify</a> · <a href="${APPLE_PRIVACY_URL}" target="_blank" rel="noopener noreferrer">Request from Apple</a></p>
      </section>
      <section class="add-option">
        <h3>Import from Last.fm</h3>
        <p class="muted">Your whole scrobble history, no download needed.</p>
        ${lastfmForm('dialog', { prefill: prev?.user ?? '', submitLabel: prev ? 'Import / update' : 'Import' })}
      </section>
    </div>
    <div class="d-foot"><button class="btn" type="button" data-action="close-dialog">Close</button></div>`);
}

function reportList(report, skipped = []) {
  if (!report.length && !skipped.length) return '';
  return `<div class="report">${report.map(r => `<div><span>${esc(r.name)}<br><span class="faint">${esc(r.kind)}</span></span><span class="nowrap num">${r.plays ? fmtNum(r.plays) : '—'}</span></div>`).join('')}
    ${skipped.map(s => `<div><span class="faint">${esc(s)}</span><span></span></div>`).join('')}</div>`;
}

async function loadDemo() {
  const { plays, genres } = generateDemo();
  state.raw = plays;
  state.genres = genres;
  state.meta = { sources: [{ name: 'Sample data', kind: 'Generated', plays: plays.length }], demo: true };
  rebuild();
  await persist();
  location.hash = '#/';
  render();
}

async function clearAll() {
  if (!confirm('Delete all imported listening data from this browser?')) return;
  await dbClear();
  state.raw = [];
  state.genres = {};
  state.meta = { sources: [], demo: false };
  rebuild();
  closeDialog();
  location.hash = '#/';
  render();
}

// ------------------------------------------------------------------ genres

let genreJob = null;
async function runGenreLookup() {
  if (genreJob) { toast('Genre lookup is already running.'); return; }
  const ds = state.ds;
  const todo = ds.top('artists', { metric: 'ms', limit: 150 }).map(r => r.item).filter(a => !state.genres[a.key] && !state.genres[`__miss:${a.key}`]).slice(0, 100);
  closeDialog();
  if (!todo.length) { toast('Your top artists already have genres.'); return; }
  const ctrl = new AbortController();
  genreJob = ctrl;
  const el = toast(`Looking up genres… 0 / ${todo.length}`, { action: 'Stop', onAction: () => ctrl.abort(), timeout: 0 });
  const label = el.querySelector('span');
  let unsaved = 0;
  try {
    const res = await lookupGenres(todo, {
      signal: ctrl.signal,
      onResult: (key, genre) => {
        if (genre) state.genres[key] = genre; else state.genres[`__miss:${key}`] = '';
        if (++unsaved >= 10) { unsaved = 0; dbSet('genres', state.genres).catch(() => {}); }
      },
      onProgress: p => { label.textContent = `Looking up genres… ${p.done} / ${p.total} (${p.found} found) · ${p.current}`; },
    });
    toast(`Found genres for ${res.found} of ${res.done} artists.`);
  } catch (e) {
    toast(e.message);
  } finally {
    el.remove();
    genreJob = null;
    await dbSet('genres', state.genres).catch(() => {});
    render();
  }
}

// ------------------------------------------------------------------ wiring

function wire() {
  const fileInput = document.getElementById('file-input');
  fileInput.addEventListener('change', () => { importFiles(fileInput.files); fileInput.value = ''; });

  document.addEventListener('click', e => {
    const set = e.target.closest('[data-set]');
    if (set) {
      e.preventDefault();
      const patch = {};
      for (const pair of set.dataset.set.split('&')) {
        const i = pair.indexOf('=');
        patch[pair.slice(0, i)] = pair.slice(i + 1);
      }
      // Changing sort/range resets "show more" style params
      if (!('n' in patch) && !('all' in patch) && !('tall' in patch) && !('m' in patch)) patch.n = '';
      setParams(patch, { replace: true });
      return;
    }
    const act = e.target.closest('[data-action]');
    if (!act) return;
    const a = act.dataset.action;
    if (a === 'upload') openAddData();
    else if (a === 'upload-files') { closeDialog(); fileInput.click(); }
    else if (a === 'add-data') openAddData();
    else if (a === 'close-dialog') closeDialog();
    else if (a === 'cancel-import') importCtrl?.abort();
    else if (a === 'lastfm-update') { if (state.meta.lastfm) importLastfm(state.meta.lastfm.user); }
    else if (a === 'spotify-connect') startLogin(SPOTIFY_CLIENT_ID).catch(err => toast(spotifyErrorMessage(err)));
    else if (a === 'spotify-disconnect') { disconnect(); live.cache = {}; live.error = null; closeDialog(); render(); toast('Disconnected from Spotify.'); }
    else if (a === 'spotify-retry') { live.error = null; live.cache = {}; render(); }
    else if (a === 'demo') loadDemo();
    else if (a === 'genres') runGenreLookup();
    else if (a === 'clear') clearAll();
    else if (a === 'jump') document.getElementById(`year-${act.dataset.year}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  document.addEventListener('change', e => {
    const el = e.target;
    if (el.matches('select[data-param]')) {
      setParams({ [el.dataset.param]: el.value, n: '' }, { replace: el.dataset.param !== 'range' });
    } else if (el.matches('input[data-range]')) {
      const fromEl = document.querySelector('input[data-range="from"]');
      const toEl = document.querySelector('input[data-range="to"]');
      if (fromEl.value && toEl.value) {
        const [f, t] = fromEl.value <= toEl.value ? [fromEl.value, toEl.value] : [toEl.value, fromEl.value];
        setParams({ range: `c${f}~${t}` }, { replace: true });
      }
    }
  });

  document.getElementById('upload-btn').addEventListener('click', openAddData);
  document.addEventListener('submit', e => {
    const form = e.target.closest('form[data-lastfm-form]');
    if (!form) return;
    e.preventDefault();
    importLastfm(form.elements.user.value);
  });
  document.getElementById('settings-btn').addEventListener('click', openSettings);
  dialog().addEventListener('cancel', e => { if (!dialog().dataset.closable) e.preventDefault(); });
  dialog().addEventListener('click', e => { if (e.target === dialog() && dialog().dataset.closable) closeDialog(); });

  // Search box: live results
  const search = document.getElementById('search');
  const go = debounce(() => {
    const q = search.value.trim();
    const r = parseRoute();
    if (r.name === 'search') {
      setParams({ q, sort: '', tsort: '', asort: '', all: '', tall: '' }, { replace: true });
    } else if (q) {
      location.hash = href('search', [], { q });
    }
  }, 180);
  search.addEventListener('input', go);
  search.addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      const q = search.value.trim();
      if (q) location.hash = href('search', [], { q });
    }
  });
  document.addEventListener('keydown', e => {
    if (e.key === '/' && !/INPUT|SELECT|TEXTAREA/.test(document.activeElement?.tagName)) { e.preventDefault(); search.focus(); }
  });

  // Drag & drop anywhere
  const dz = document.getElementById('dropzone');
  let depth = 0;
  window.addEventListener('dragenter', e => { if (e.dataTransfer?.types?.includes('Files')) { depth++; dz.classList.add('on'); } });
  window.addEventListener('dragleave', () => { depth = Math.max(0, depth - 1); if (!depth) dz.classList.remove('on'); });
  window.addEventListener('dragover', e => e.preventDefault());
  window.addEventListener('drop', e => {
    e.preventDefault(); depth = 0; dz.classList.remove('on');
    if (e.dataTransfer?.files?.length) importFiles(e.dataTransfer.files);
  });

  window.addEventListener('hashchange', render);
}

async function boot() {
  loadSettings();
  applyTheme();
  initTooltips();
  wire();
  if (SPOTIFY_CLIENT_ID) {
    document.querySelector('[data-nav="live"]')?.removeAttribute('hidden');
    try {
      if (await completeLogin(SPOTIFY_CLIENT_ID)) toast('Connected to Spotify.');
    } catch (e) {
      live.error = e;
    }
  }
  const [plays, genres, meta] = await Promise.all([dbGet('plays'), dbGet('genres'), dbGet('meta')]);
  if (Array.isArray(plays)) state.raw = plays;
  if (genres && typeof genres === 'object') state.genres = genres;
  if (meta && typeof meta === 'object') state.meta = { sources: [], demo: false, ...meta };
  rebuild();
  render();
}

boot();
