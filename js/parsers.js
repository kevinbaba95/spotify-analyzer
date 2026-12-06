// Turns uploaded export files into a flat list of plays.
//
// Play shape: { t, ms, track, artist, album, src, skip, genre? }
//   t      end time of the play, epoch ms (UTC)
//   ms     milliseconds actually played
//   src    's' = Spotify, 'a' = Apple Music
//   skip   1 if the service reported the play as skipped, else 0
//
// Supported inputs (loose files, or anywhere inside a .zip, including zips nested in zips):
//   Spotify Extended Streaming History  Streaming_History_Audio_*.json / endsong_*.json
//   Spotify Account Data                StreamingHistory_music_*.json / StreamingHistory*.json
//   Apple Music (privacy.apple.com)     Apple Music Play Activity.csv
//                                       Apple Music - Play History Daily Tracks.csv
//                                       Apple Music Library Tracks.json (artist + genre lookup)

import { parseCSVTable } from './csv.js';
import { isZip, listZip, readEntry } from './zip.js';
import { normalize } from './util.js';

const RELEVANT_NAME = /(streaming_?history|endsong|play activity|play history daily tracks|library tracks|track play history)/i;
const DATA_EXT = /\.(json|csv)$/i;

/** Read uploaded File objects (and zips) into [{ name, text }] of candidate data files. */
export async function collectSources(files, onProgress = () => {}) {
  const out = [];
  const skipped = [];

  async function visit(blob, name, depth) {
    if (await isZip(blob)) {
      if (depth > 3) return;
      onProgress(`Opening ${baseName(name)}…`);
      const entries = await listZip(blob);
      for (const e of entries) {
        if (e.isDir || /(^|\/)(__MACOSX|\._)/.test(e.name)) continue;
        const isNestedZip = /\.zip$/i.test(e.name);
        if (!isNestedZip && !(DATA_EXT.test(e.name) && RELEVANT_NAME.test(baseName(e.name)))) continue;
        onProgress(`Reading ${baseName(e.name)}…`);
        try {
          const inner = await readEntry(blob, e);
          await visit(inner, `${name}/${e.name}`, depth + 1);
        } catch (err) {
          skipped.push(`${baseName(e.name)}: ${err.message}`);
        }
      }
      return;
    }
    if (DATA_EXT.test(name)) {
      onProgress(`Reading ${baseName(name)}…`);
      out.push({ name, text: await blob.text() });
    } else {
      skipped.push(`${baseName(name)}: not a .zip, .json or .csv file`);
    }
  }

  for (const f of files) {
    await visit(f, f.webkitRelativePath || f.name, 0);
  }
  return { sources: out, skipped };
}

export function baseName(p) {
  return String(p).split('/').pop();
}

// ---------------------------------------------------------------- Spotify

/** Identify and parse a Spotify JSON array. Returns { kind, plays } or null if not Spotify. */
export function parseSpotifyJSON(data) {
  if (!Array.isArray(data)) return null;
  const sample = data.find(x => x && typeof x === 'object');
  if (!sample) return null;

  if ('ts' in sample && ('ms_played' in sample || 'master_metadata_track_name' in sample)) {
    const plays = [];
    for (const r of data) {
      if (!r) continue;
      const track = r.master_metadata_track_name;
      const artist = r.master_metadata_album_artist_name;
      if (!track || !artist) continue; // podcast episodes, audiobooks, unavailable tracks
      const t = Date.parse(r.ts);
      if (!Number.isFinite(t)) continue;
      plays.push({
        t,
        ms: +r.ms_played || 0,
        track: String(track),
        artist: String(artist),
        album: r.master_metadata_album_album_name ? String(r.master_metadata_album_album_name) : '',
        src: 's',
        skip: r.skipped === true || r.reason_end === 'fwdbtn' ? 1 : 0,
      });
    }
    return { kind: 'Spotify extended streaming history', plays };
  }

  if ('endTime' in sample && 'trackName' in sample && 'artistName' in sample) {
    const plays = [];
    for (const r of data) {
      if (!r || !r.trackName || !r.artistName) continue;
      const t = parseSpotifyEndTime(r.endTime);
      if (!Number.isFinite(t)) continue;
      plays.push({
        t,
        ms: +r.msPlayed || 0,
        track: String(r.trackName),
        artist: String(r.artistName),
        album: '',
        src: 's',
        skip: 0,
      });
    }
    return { kind: 'Spotify account data (last year)', plays };
  }

  if ('endTime' in sample && 'podcastName' in sample) {
    return { kind: 'Spotify podcasts (ignored)', plays: [] };
  }
  return null;
}

function parseSpotifyEndTime(s) {
  // "2023-01-05 14:32" in UTC
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(String(s));
  if (!m) return Date.parse(s);
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] ?? 0));
}

// ---------------------------------------------------------------- Apple Music

function colIndex(header, ...names) {
  const lower = header.map(h => h.toLowerCase());
  for (const n of names) {
    const i = lower.indexOf(n.toLowerCase());
    if (i >= 0) return i;
  }
  return -1;
}

/** Library Tracks JSON → lookups to recover artist/genre for play activity rows. */
export function isAppleLibrary(data) {
  if (!Array.isArray(data)) return false;
  const s = data.find(x => x && typeof x === 'object');
  return !!s && 'Title' in s && ('Artist' in s || 'Album Artist' in s);
}

export function newAppleLookups() {
  return {
    byTitleAlbum: new Map(), // norm(title)|norm(album) -> artist
    byTitle: new Map(),      // norm(title) -> artist | null (ambiguous)
    genreVotes: new Map(),   // artistKey -> Map(genre -> weight)
  };
}

function addTitleArtist(lk, title, album, artist) {
  if (!title || !artist) return;
  const nt = normalize(title);
  if (album) lk.byTitleAlbum.set(`${nt}|${normalize(album)}`, artist);
  const prev = lk.byTitle.get(nt);
  if (prev === undefined) lk.byTitle.set(nt, artist);
  else if (prev !== null && normalize(prev) !== normalize(artist)) lk.byTitle.set(nt, null);
}

export function voteGenre(votes, artist, genre, weight = 1) {
  if (!artist || !genre) return;
  const g = String(genre).trim();
  if (!g || /^(music|unknown)$/i.test(g)) return;
  const k = normalize(artist);
  let m = votes.get(k);
  if (!m) votes.set(k, m = new Map());
  m.set(g, (m.get(g) ?? 0) + weight);
}

export function addAppleLibrary(lk, data) {
  for (const r of data) {
    if (!r) continue;
    const artist = r['Artist'] || r['Album Artist'];
    addTitleArtist(lk, r['Title'], r['Album'], artist);
    voteGenre(lk.genreVotes, artist, r['Genre']);
  }
}

/** "Play History Daily Tracks" rows give "Artist - Song" descriptions; harvest them as lookups. */
function splitDescription(desc) {
  const s = String(desc ?? '');
  const i = s.indexOf(' - ');
  if (i <= 0) return null;
  return { artist: s.slice(0, i).trim(), track: s.slice(i + 3).trim() };
}

export function addAppleDailyLookups(lk, table) {
  const di = colIndex(table.header, 'Track Description', 'Track Name');
  if (di < 0) return;
  for (const r of table.rows) {
    const d = splitDescription(r[di]);
    if (d) addTitleArtist(lk, d.track, '', d.artist);
  }
}

/** Apple Music Play Activity.csv → plays */
export function parseApplePlayActivity(table, lk) {
  const h = table.header;
  const iArtist = colIndex(h, 'Artist Name', 'Container Artist Name', 'Artist');
  const iTitle = colIndex(h, 'Song Name', 'Content Name', 'Track Name', 'Title');
  const iAlbum = colIndex(h, 'Album Name', 'Container Album Name', 'Container Name');
  const iStart = colIndex(h, 'Event Start Timestamp', 'Event Timestamp');
  const iEnd = colIndex(h, 'Event End Timestamp');
  const iRecv = colIndex(h, 'Event Received Timestamp');
  const iDur = colIndex(h, 'Play Duration Milliseconds');
  const iGenre = colIndex(h, 'Genre');
  const iMedia = colIndex(h, 'Media Type');
  const iEndReason = colIndex(h, 'End Reason Type');
  const iEventType = colIndex(h, 'Event Type');
  if (iTitle < 0) return { plays: [], unknownArtist: 0 };

  const plays = [];
  let unknownArtist = 0;
  for (const r of table.rows) {
    const title = (r[iTitle] ?? '').trim();
    if (!title) continue;
    if (iMedia >= 0 && /video/i.test(r[iMedia] ?? '')) continue;
    const ms = iDur >= 0 ? parseFloat(r[iDur]) : NaN;
    if (iDur >= 0 && !(ms > 0)) continue; // PLAY_START rows and zero-length events
    if (iEventType >= 0 && r[iEventType] && !/END|PLAY/i.test(r[iEventType])) continue;

    let t = NaN;
    const startT = iStart >= 0 ? Date.parse(r[iStart]) : NaN;
    if (Number.isFinite(startT)) t = startT + (ms > 0 ? ms : 0);
    if (!Number.isFinite(t) && iEnd >= 0) t = Date.parse(r[iEnd]);
    if (!Number.isFinite(t) && iRecv >= 0) t = Date.parse(r[iRecv]);
    if (!Number.isFinite(t)) continue;

    const album = iAlbum >= 0 ? (r[iAlbum] ?? '').trim() : '';
    let artist = iArtist >= 0 ? (r[iArtist] ?? '').trim() : '';
    if (!artist) {
      const nt = normalize(title);
      artist = (album && lk.byTitleAlbum.get(`${nt}|${normalize(album)}`)) || lk.byTitle.get(nt) || '';
    }
    if (!artist) { artist = 'Unknown artist'; unknownArtist++; }

    const genre = iGenre >= 0 ? (r[iGenre] ?? '').trim() : '';
    if (genre && artist !== 'Unknown artist') voteGenre(lk.genreVotes, artist, genre, ms > 0 ? ms : 1);

    plays.push({
      t,
      ms: ms > 0 ? ms : 0,
      track: title,
      artist,
      album,
      src: 'a',
      skip: iEndReason >= 0 && /SKIP/i.test(r[iEndReason] ?? '') ? 1 : 0,
    });
  }
  return { plays, unknownArtist };
}

/** Apple Music - Play History Daily Tracks.csv → plays (one row = one track on one day). */
export function parseAppleDailyTracks(table) {
  const h = table.header;
  const iDesc = colIndex(h, 'Track Description');
  const iDate = colIndex(h, 'Date Played');
  const iHours = colIndex(h, 'Hours');
  const iDur = colIndex(h, 'Play Duration Milliseconds');
  const iCount = colIndex(h, 'Play Count');
  const iSkip = colIndex(h, 'Skip Count');
  const iMedia = colIndex(h, 'Media type', 'Media Type');
  if (iDesc < 0 || iDate < 0) return [];

  const plays = [];
  for (const r of table.rows) {
    if (iMedia >= 0 && /video/i.test(r[iMedia] ?? '')) continue;
    const d = splitDescription(r[iDesc]);
    if (!d) continue;
    const ds = String(r[iDate] ?? '').replace(/\D/g, '');
    if (ds.length !== 8) continue;
    const hour = iHours >= 0 ? parseInt(String(r[iHours]).split(/[,\s]+/)[0], 10) : 12;
    const base = new Date(+ds.slice(0, 4), +ds.slice(4, 6) - 1, +ds.slice(6, 8), Number.isFinite(hour) ? hour : 12).getTime();
    const total = iDur >= 0 ? Math.max(0, parseFloat(r[iDur]) || 0) : 0;
    const count = Math.max(1, iCount >= 0 ? parseInt(r[iCount], 10) || 0 : 1);
    const skips = Math.min(count, iSkip >= 0 ? parseInt(r[iSkip], 10) || 0 : 0);
    for (let k = 0; k < count; k++) {
      plays.push({
        t: base + (k + 1) * 4 * 60000,
        ms: total / count,
        track: d.track,
        artist: d.artist,
        album: '',
        src: 'a',
        skip: k < skips ? 1 : 0,
      });
    }
  }
  return plays;
}

// ---------------------------------------------------------------- Pipeline

/**
 * Parse collected sources into plays + genre hints.
 * Returns { plays, genres: { artistKey: genre }, report: [{ name, kind, plays }] }
 */
export function parseSources(sources) {
  const report = [];
  const plays = [];
  const lk = newAppleLookups();
  const applePlayActivity = [];
  const appleDaily = [];

  // Pass 1: JSON (Spotify + Apple library) and classify CSVs.
  for (const src of sources) {
    const name = baseName(src.name);
    if (/\.json$/i.test(name)) {
      let data;
      try { data = JSON.parse(src.text); } catch { report.push({ name, kind: 'Unreadable JSON', plays: 0 }); continue; }
      const sp = parseSpotifyJSON(data);
      if (sp) {
        plays.push(...sp.plays);
        report.push({ name, kind: sp.kind, plays: sp.plays.length });
      } else if (isAppleLibrary(data)) {
        addAppleLibrary(lk, data);
        report.push({ name, kind: 'Apple Music library (used for artist + genre info)', plays: 0 });
      } else {
        report.push({ name, kind: 'Not recognised', plays: 0 });
      }
    } else if (/\.csv$/i.test(name)) {
      const table = parseCSVTable(src.text);
      const h = table.header.map(x => x.toLowerCase());
      if (h.includes('track description') && h.includes('date played')) {
        addAppleDailyLookups(lk, table);
        appleDaily.push({ name, table });
      } else if (h.includes('play duration milliseconds') && (h.includes('song name') || h.includes('content name'))) {
        applePlayActivity.push({ name, table });
      } else if (h.includes('track name') && h.some(x => x.includes('last played'))) {
        addAppleDailyLookups(lk, table);
        report.push({ name, kind: 'Apple Music track history (used for artist info)', plays: 0 });
      } else {
        report.push({ name, kind: 'Not recognised', plays: 0 });
      }
    }
  }

  // Pass 2: Apple. Play Activity is per-play and preferred; Daily Tracks is a fallback.
  for (const { name, table } of applePlayActivity) {
    const r = parseApplePlayActivity(table, lk);
    plays.push(...r.plays);
    report.push({
      name,
      kind: 'Apple Music play activity' + (r.unknownArtist ? ` (${r.unknownArtist} plays with unknown artist)` : ''),
      plays: r.plays.length,
    });
  }
  for (const { name, table } of appleDaily) {
    if (applePlayActivity.length) {
      report.push({ name, kind: 'Apple Music daily tracks (used for artist info; play activity preferred)', plays: 0 });
      continue;
    }
    const p = parseAppleDailyTracks(table);
    plays.push(...p);
    report.push({ name, kind: 'Apple Music daily play history', plays: p.length });
  }

  const genres = {};
  for (const [k, m] of lk.genreVotes) {
    let best = null, bw = -1;
    for (const [g, w] of m) if (w > bw) { best = g; bw = w; }
    if (best) genres[k] = best;
  }
  return { plays, genres, report };
}

/**
 * Merge new plays into existing ones, dropping duplicates.
 *
 * Same-source duplicates share the same minute + artist + track.
 * Last.fm ('l') records when a song *started*; Spotify/Apple record when it *ended*,
 * so a Last.fm scrobble and the matching export play are paired when the export
 * play ends between 2 minutes before and 20 minutes after the scrobble. When such a
 * pair is found the export play wins, because it knows how long you really listened.
 */
const CROSS_BEFORE = 2 * 60000;
const CROSS_AFTER = 20 * 60000;

export function mergePlays(existing, incoming) {
  const keyOf = p => `${Math.floor(p.t / 60000)}|${normalize(p.artist)}|${normalize(p.track)}`;
  const trackKey = p => `${normalize(p.artist)}|${normalize(p.track)}`;
  const exact = new Set();
  const byTrack = new Map(); // trackKey -> existing plays sorted by t
  const out = [];
  for (const p of existing) {
    const k = keyOf(p);
    if (exact.has(k)) continue;
    exact.add(k);
    out.push(p);
    const tk = trackKey(p);
    let list = byTrack.get(tk);
    if (!list) byTrack.set(tk, list = []);
    list.push(p);
  }
  for (const list of byTrack.values()) list.sort((a, b) => a.t - b.t);

  const paired = new Set();
  const replaced = new Map(); // existing play -> incoming replacement
  let added = 0, upgraded = 0;

  const findPartner = (p) => {
    const list = byTrack.get(trackKey(p));
    if (!list) return null;
    const isL = p.src === 'l';
    // Window on the existing play's time, relative to p
    const lo = isL ? p.t - CROSS_BEFORE : p.t - CROSS_AFTER;
    const hi = isL ? p.t + CROSS_AFTER : p.t + CROSS_BEFORE;
    let a = 0, b = list.length;
    while (a < b) { const m = (a + b) >>> 1; if (list[m].t < lo) a = m + 1; else b = m; }
    for (let i = a; i < list.length && list[i].t <= hi; i++) {
      const q = list[i];
      if (paired.has(q)) continue;
      if ((q.src === 'l') === isL) continue; // only pair across Last.fm <-> export
      return q;
    }
    return null;
  };

  for (const p of incoming) {
    const k = keyOf(p);
    if (exact.has(k)) continue;
    const partner = findPartner(p);
    if (partner) {
      paired.add(partner);
      if (partner.src === 'l' && p.src !== 'l') { replaced.set(partner, p); upgraded++; }
      continue;
    }
    exact.add(k);
    out.push(p);
    added++;
  }
  const plays = replaced.size ? out.map(p => replaced.get(p) ?? p) : out;
  plays.sort((a, b) => a.t - b.t);
  return { plays, added, duplicates: incoming.length - added, upgraded };
}
