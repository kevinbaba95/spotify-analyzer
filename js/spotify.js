// "Spotify live": read the visitor's current top artists/tracks and last 50 plays via the
// Spotify Web API. Browser-only Authorization Code flow with PKCE (no server, no secret).
// The access token lives in sessionStorage and is gone when the tab closes.

const AUTH_URL = 'https://accounts.spotify.com/authorize';
const TOKEN_URL = 'https://accounts.spotify.com/api/token';
const API = 'https://api.spotify.com/v1';
const SCOPES = 'user-top-read user-read-recently-played';
const PENDING = 'rewind.spotify.pending';
const TOKEN = 'rewind.spotify.token';

export class SpotifyError extends Error {
  constructor(kind, message) { super(message); this.kind = kind; }
}

export function spotifyErrorMessage(e) {
  switch (e?.kind) {
    case 'forbidden':
      return 'Spotify didn’t allow this account. Rewind’s Spotify connection is in Spotify’s development mode, where only accounts the site owner has added (max. 5) can connect, and some data may not be available.';
    case 'expired': return 'Your Spotify session ended. Connect again to refresh.';
    case 'denied': return 'You cancelled the Spotify login.';
    case 'state': return 'The Spotify login couldn’t be verified. Please try again.';
    case 'network': return 'Couldn’t reach Spotify. Check your connection and try again.';
    default: return e?.message || 'Something went wrong talking to Spotify.';
  }
}

const store = {
  get(k) { try { return JSON.parse(sessionStorage.getItem(k) || 'null'); } catch { return null; } },
  set(k, v) { try { sessionStorage.setItem(k, JSON.stringify(v)); } catch { /* ignore */ } },
  del(k) { try { sessionStorage.removeItem(k); } catch { /* ignore */ } },
};

export function redirectUri() {
  return `${location.origin}${location.pathname}`;
}

function randomString(len) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~';
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  return Array.from(bytes, b => chars[b % chars.length]).join('');
}

async function challengeFor(verifier) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return btoa(String.fromCharCode(...new Uint8Array(hash))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function startLogin(clientId) {
  const verifier = randomString(64);
  const state = randomString(16);
  store.set(PENDING, { verifier, state });
  const p = new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: redirectUri(),
    code_challenge_method: 'S256',
    code_challenge: await challengeFor(verifier),
    scope: SCOPES,
    state,
  });
  location.assign(`${AUTH_URL}?${p}`);
}

/** If the page was opened by Spotify's redirect, finish the login. Returns true when it did. */
export async function completeLogin(clientId) {
  const q = new URLSearchParams(location.search);
  if (!q.has('code') && !q.has('error')) return false;
  history.replaceState(null, '', `${location.pathname}#/live`);
  const pending = store.get(PENDING);
  store.del(PENDING);
  if (q.has('error')) throw new SpotifyError('denied', q.get('error'));
  if (!pending || pending.state !== q.get('state')) throw new SpotifyError('state', 'State mismatch');
  await tokenRequest({
    grant_type: 'authorization_code',
    code: q.get('code'),
    redirect_uri: redirectUri(),
    client_id: clientId,
    code_verifier: pending.verifier,
  });
  return true;
}

async function tokenRequest(body) {
  let res;
  try {
    res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(body),
    });
  } catch {
    throw new SpotifyError('network', 'Network error');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new SpotifyError(res.status === 400 ? 'expired' : 'http', data.error_description || `Spotify login failed (HTTP ${res.status})`);
  }
  const prev = store.get(TOKEN);
  store.set(TOKEN, {
    access: data.access_token,
    refresh: data.refresh_token || prev?.refresh || null,
    expires: Date.now() + (data.expires_in ?? 3600) * 1000 - 60000,
  });
}

export function isConnected() {
  return !!store.get(TOKEN);
}

export function disconnect() {
  store.del(TOKEN);
}

async function accessToken(clientId) {
  const t = store.get(TOKEN);
  if (!t) throw new SpotifyError('expired', 'Not connected');
  if (Date.now() < t.expires) return t.access;
  if (!t.refresh) { disconnect(); throw new SpotifyError('expired', 'Session expired'); }
  try {
    await tokenRequest({ grant_type: 'refresh_token', refresh_token: t.refresh, client_id: clientId });
  } catch (e) {
    disconnect();
    throw e.kind === 'network' ? e : new SpotifyError('expired', 'Session expired');
  }
  return store.get(TOKEN).access;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

export async function spotifyGet(path, clientId, { attempt = 0, refreshed = false } = {}) {
  const token = await accessToken(clientId);
  let res;
  try {
    res = await fetch(`${API}${path}`, { headers: { Authorization: `Bearer ${token}` } });
  } catch {
    if (attempt < 2) { await sleep(800 * (attempt + 1)); return spotifyGet(path, clientId, { attempt: attempt + 1, refreshed }); }
    throw new SpotifyError('network', 'Network error');
  }
  if (res.status === 401 && !refreshed) {
    const t = store.get(TOKEN);
    if (t) store.set(TOKEN, { ...t, expires: 0 });
    return spotifyGet(path, clientId, { attempt, refreshed: true });
  }
  if (res.status === 429 && attempt < 2) {
    const wait = Math.min(10, +res.headers.get('Retry-After') || 2);
    await sleep(wait * 1000);
    return spotifyGet(path, clientId, { attempt: attempt + 1, refreshed });
  }
  // Spotify's API returns the odd 500/502/503; a short retry usually fixes it.
  if (res.status >= 500 && attempt < 2) {
    await sleep(700 * (attempt + 1));
    return spotifyGet(path, clientId, { attempt: attempt + 1, refreshed });
  }
  if (res.status === 401) { disconnect(); throw new SpotifyError('expired', 'Session expired'); }
  const body = res.ok ? null : await res.json().catch(() => ({}));
  const detail = body?.error?.message ? ` (${body.error.message})` : '';
  if (res.status === 403) throw new SpotifyError('forbidden', body?.error?.message || 'Forbidden');
  if (!res.ok) {
    const err = new SpotifyError('http', `Spotify answered with HTTP ${res.status}${detail}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

/** GET a list endpoint, retrying with smaller page sizes if Spotify rejects the large one. */
async function getList(path, clientId) {
  let lastErr;
  for (const limit of [50, 20, 10]) {
    try {
      return await spotifyGet(`${path}${path.includes('?') ? '&' : '?'}limit=${limit}`, clientId);
    } catch (e) {
      lastErr = e;
      if (e.kind !== 'http' || !(e.status === 400 || e.status >= 500)) throw e;
    }
  }
  throw lastErr;
}

/** Everything the live page shows, for one time range. */
export async function loadLive(clientId, range) {
  // Each part loads on its own, so one failing endpoint doesn't hide the rest.
  const settled = await Promise.allSettled([
    spotifyGet('/me', clientId),
    getList(`/me/top/artists?time_range=${range}`, clientId),
    getList(`/me/top/tracks?time_range=${range}`, clientId),
    getList('/me/player/recently-played', clientId),
  ]);
  const [me, artists, tracks, recent] = settled.map(r => (r.status === 'fulfilled' ? r.value : null));
  const errors = settled.filter(r => r.status === 'rejected').map(r => r.reason);
  const fatal = errors.find(e => e.kind === 'expired' || e.kind === 'network');
  if (fatal) throw fatal;
  if (!artists && !tracks && !recent) throw errors.find(e => e.kind === 'forbidden') || errors[1] || errors[0];
  const failed = ['top artists', 'top songs', 'recently played'].filter((_, i) => settled[i + 1].status === 'rejected');
  return {
    failed,
    failedReason: failed.length ? spotifyErrorMessage(errors[errors.length - 1]) : '',
    me: me ? { name: me.display_name || me.id, image: me.images?.[me.images.length - 1]?.url || null } : null,
    artists: artists == null ? null : (artists.items ?? []).map(a => ({
      name: a.name,
      genres: a.genres ?? [],
      image: a.images?.[a.images.length - 1]?.url || null,
      url: a.external_urls?.spotify || null,
    })),
    tracks: tracks == null ? null : (tracks.items ?? []).map(t => ({
      name: t.name,
      artists: (t.artists ?? []).map(a => a.name),
      album: t.album?.name || '',
      image: t.album?.images?.[t.album.images.length - 1]?.url || null,
      url: t.external_urls?.spotify || null,
    })),
    recent: recent ? (recent.items ?? []).map(it => ({
      playedAt: Date.parse(it.played_at),
      name: it.track?.name || '',
      artists: (it.track?.artists ?? []).map(a => a.name),
      url: it.track?.external_urls?.spotify || null,
    })) : null,
  };
}
