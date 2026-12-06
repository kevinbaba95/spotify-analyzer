// Import full listening history from Last.fm (user.getRecentTracks). Read-only, needs only a username.
//
// Last.fm records when a scrobbled song *started* and not how long it played, so each
// scrobble gets an estimated duration (LASTFM_EST_MS) for listening-time stats.

export const LASTFM_EST_MS = 210000; // 3.5 minutes
const API = 'https://ws.audioscrobbler.com/2.0/';
const PAGE_SIZE = 200;

export class LastfmError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** Human-friendly message for a Last.fm failure. */
export function lastfmErrorMessage(e, user) {
  switch (e?.code) {
    case 6: return `Last.fm has no user called “${user}”. Check the spelling of the username.`;
    case 17: return `${user} keeps their listening history private. Turn off “Hide recent listening information” under Last.fm → Settings → Privacy, then try again.`;
    case 10: case 26: return 'This site’s Last.fm API key isn’t valid. The site owner needs to update it.';
    case 29: return 'Last.fm is rate-limiting requests right now. Wait a minute and try again.';
    case 'network': return 'Couldn’t reach Last.fm. Check your connection and try again.';
    default: return e?.message || 'Last.fm import failed.';
  }
}

let useJsonp = false; // switched on if the browser blocks direct (CORS) requests

function jsonp(url, signal) {
  return new Promise((resolve, reject) => {
    const cb = `__lfm${Date.now()}${Math.floor(Math.random() * 1e6)}`;
    const script = document.createElement('script');
    let done = false;
    const cleanup = () => {
      done = true;
      delete window[cb];
      script.remove();
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => { if (!done) { cleanup(); reject(new DOMException('Aborted', 'AbortError')); } };
    const timer = setTimeout(() => { if (!done) { cleanup(); reject(new LastfmError('network', 'Last.fm took too long to answer.')); } }, 30000);
    window[cb] = data => { cleanup(); resolve(data); };
    script.onerror = () => { if (!done) { cleanup(); reject(new LastfmError('network', 'Couldn’t reach Last.fm.')); } };
    signal?.addEventListener('abort', onAbort);
    script.src = `${url}&callback=${cb}`;
    document.head.appendChild(script);
  });
}

async function callOnce(params, apiKey, signal) {
  const qs = new URLSearchParams({ ...params, api_key: apiKey, format: 'json' });
  const url = `${API}?${qs}`;
  let data = null;
  if (!useJsonp) {
    try {
      const res = await fetch(url, { signal });
      data = await res.json().catch(() => null);
      if (!data) throw new LastfmError(res.status >= 500 ? 'network' : res.status, `Last.fm answered with HTTP ${res.status}`);
    } catch (e) {
      if (e instanceof LastfmError || e.name === 'AbortError') throw e;
      useJsonp = true; // network error or CORS block: fall back to JSONP
    }
  }
  if (useJsonp) data = await jsonp(url, signal);
  if (data?.error) throw new LastfmError(data.error, data.message);
  return data;
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const id = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(id); reject(new DOMException('Aborted', 'AbortError')); }, { once: true });
});

/** Call with retries for temporary failures (rate limit, backend hiccups, network). */
async function call(params, apiKey, signal) {
  const RETRYABLE = new Set([8, 11, 16, 29, 'network']);
  for (let attempt = 0; ; attempt++) {
    try {
      return await callOnce(params, apiKey, signal);
    } catch (e) {
      if (e.name === 'AbortError' || !RETRYABLE.has(e.code) || attempt >= 4) throw e;
      await sleep((e.code === 29 ? 5000 : 1000) * 2 ** attempt, signal);
    }
  }
}

export async function getUserInfo(user, apiKey, signal) {
  const data = await call({ method: 'user.getinfo', user }, apiKey, signal);
  const u = data.user ?? {};
  return {
    name: u.name || user,
    playcount: +u.playcount || 0,
    registered: (+(u.registered?.unixtime ?? u.registered?.['#text']) || 0) * 1000,
  };
}

/** Turn one getRecentTracks response into plays. */
export function parseRecentTracks(json) {
  let tracks = json?.recenttracks?.track ?? [];
  if (!Array.isArray(tracks)) tracks = [tracks];
  const plays = [];
  for (const t of tracks) {
    if (!t || t['@attr']?.nowplaying === 'true') continue;
    const uts = +(t.date?.uts ?? 0);
    const artist = (t.artist?.['#text'] ?? t.artist?.name ?? '').trim();
    const track = String(t.name ?? '').trim();
    if (!uts || !artist || !track) continue;
    plays.push({
      t: uts * 1000,
      ms: LASTFM_EST_MS,
      track,
      artist,
      album: (t.album?.['#text'] ?? '').trim(),
      src: 'l',
      skip: 0,
    });
  }
  return plays;
}

/**
 * Download a user's scrobbles (newest first from Last.fm), optionally only those after `fromMs`.
 * Returns { plays, total }.
 */
export async function fetchScrobbles({ user, apiKey, fromMs, signal, onProgress }) {
  const base = { method: 'user.getrecenttracks', user, limit: PAGE_SIZE, to: Math.floor(Date.now() / 1000) };
  if (fromMs) base.from = Math.floor(fromMs / 1000) + 1;
  const first = await call({ ...base, page: 1 }, apiKey, signal);
  const attr = first?.recenttracks?.['@attr'] ?? {};
  const totalPages = Math.max(1, +attr.totalPages || 1);
  const total = +attr.total || 0;
  const pages = new Array(totalPages);
  pages[0] = parseRecentTracks(first);
  let done = 1;
  onProgress?.({ done, totalPages, total });

  let next = 2;
  const worker = async () => {
    while (next <= totalPages) {
      const page = next++;
      const json = await call({ ...base, page }, apiKey, signal);
      pages[page - 1] = parseRecentTracks(json);
      done++;
      onProgress?.({ done, totalPages, total });
      await sleep(250, signal); // stay well under Last.fm's rate limit
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  return { plays: pages.flat(), total };
}
