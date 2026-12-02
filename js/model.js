// Indexed, query-friendly view over a list of plays.
// Built once per (plays, settings); every view queries it.

import { normalize, dayKeyOf } from './util.js';

const DAY = 86400000;

export class Dataset {
  /**
   * @param {Array} raw  plays sorted or unsorted: { t, ms, track, artist, album, src, skip }
   * @param {{ minMs?: number, genres?: Record<string,string> }} opts
   */
  constructor(raw, { minMs = 30000, genres = {} } = {}) {
    this.minMs = minMs;
    this.genres = genres; // artistKey -> genre
    const plays = raw.filter(p => p.ms >= minMs).sort((a, b) => a.t - b.t);
    const n = (this.n = plays.length);

    this.t = new Float64Array(n);
    this.ms = new Float64Array(n);
    this.aid = new Int32Array(n);
    this.tid = new Int32Array(n);
    this.year = new Uint16Array(n);
    this.month = new Uint8Array(n);
    this.hour = new Uint8Array(n);
    this.dow = new Uint8Array(n);
    this.day = new Int32Array(n); // local YYYYMMDD
    this.skip = new Uint8Array(n);
    this.hasSkipData = false;
    this.sources = new Set();

    this.artists = [];
    this.tracks = [];
    this.artistByKey = new Map();
    this.trackByKey = new Map();

    const d = new Date();
    for (let i = 0; i < n; i++) {
      const p = plays[i];
      this.t[i] = p.t;
      this.ms[i] = p.ms;
      this.skip[i] = p.skip ? 1 : 0;
      if (p.src === 's') this.hasSkipData = true;
      this.sources.add(p.src);
      d.setTime(p.t);
      this.year[i] = d.getFullYear();
      this.month[i] = d.getMonth();
      this.hour[i] = d.getHours();
      this.dow[i] = d.getDay();
      this.day[i] = dayKeyOf(d);

      const ak = normalize(p.artist);
      let a = this.artistByKey.get(ak);
      if (!a) {
        a = { id: this.artists.length, key: ak, name: p.artist, plays: 0, ms: 0, first: p.t, last: p.t, firstIdx: i, trackIds: [] };
        this.artists.push(a);
        this.artistByKey.set(ak, a);
      }
      a.plays++; a.ms += p.ms; a.last = p.t;

      const tk = `${ak}\u0001${normalize(p.track)}`;
      let tr = this.trackByKey.get(tk);
      if (!tr) {
        tr = { id: this.tracks.length, key: tk, slug: normalize(p.track), name: p.track, album: p.album || '', artistId: a.id, plays: 0, ms: 0, first: p.t, last: p.t, firstIdx: i };
        this.tracks.push(tr);
        this.trackByKey.set(tk, tr);
        a.trackIds.push(tr.id);
      }
      if (!tr.album && p.album) tr.album = p.album;
      tr.plays++; tr.ms += p.ms; tr.last = p.t;

      this.aid[i] = a.id;
      this.tid[i] = tr.id;
    }

    this.totalMs = 0;
    for (let i = 0; i < n; i++) this.totalMs += this.ms[i];
    this.first = n ? this.t[0] : 0;
    this.last = n ? this.t[n - 1] : 0;

    // Rank by total listening time
    const byMs = [...this.artists].sort((a, b) => b.ms - a.ms);
    byMs.forEach((a, r) => { a.rank = r + 1; });
  }

  get empty() { return this.n === 0; }

  /** Index range [lo, hi) of plays with from <= t < to. */
  range(from = -Infinity, to = Infinity) {
    return [this.lowerBound(from), this.lowerBound(to)];
  }

  lowerBound(x) {
    let lo = 0, hi = this.n;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.t[mid] < x) lo = mid + 1; else hi = mid;
    }
    return lo;
  }

  years() {
    const ys = [];
    if (!this.n) return ys;
    for (let y = this.year[0]; y <= this.year[this.n - 1]; y++) ys.push(y);
    return ys;
  }

  /** Months that have data: [{ y, m }] ascending. */
  months() {
    const seen = new Set();
    const out = [];
    for (let i = 0; i < this.n; i++) {
      const k = this.year[i] * 12 + this.month[i];
      if (!seen.has(k)) { seen.add(k); out.push({ y: this.year[i], m: this.month[i] }); }
    }
    return out;
  }

  totals(from, to) {
    const [lo, hi] = this.range(from, to);
    let ms = 0, skips = 0;
    const a = new Set(), tr = new Set(), days = new Set();
    for (let i = lo; i < hi; i++) {
      ms += this.ms[i];
      skips += this.skip[i];
      a.add(this.aid[i]); tr.add(this.tid[i]); days.add(this.day[i]);
    }
    return { plays: hi - lo, ms, artists: a.size, tracks: tr.size, days: days.size, skips };
  }

  /**
   * Top artists or tracks in a range.
   * @param {'artists'|'tracks'} kind
   * @param {'plays'|'ms'} metric
   * @returns [{ item, plays, ms }]
   */
  top(kind, { from, to, metric = 'plays', limit = 50, artistId } = {}) {
    const [lo, hi] = this.range(from, to);
    const ids = kind === 'artists' ? this.aid : this.tid;
    const size = kind === 'artists' ? this.artists.length : this.tracks.length;
    const plays = new Uint32Array(size);
    const ms = new Float64Array(size);
    for (let i = lo; i < hi; i++) {
      if (artistId != null && this.aid[i] !== artistId) continue;
      plays[ids[i]]++;
      ms[ids[i]] += this.ms[i];
    }
    const out = [];
    for (let id = 0; id < size; id++) if (plays[id]) out.push(id);
    const primary = metric === 'ms' ? ms : plays;
    const secondary = metric === 'ms' ? plays : ms;
    out.sort((a, b) => primary[b] - primary[a] || secondary[b] - secondary[a]);
    const list = kind === 'artists' ? this.artists : this.tracks;
    return out.slice(0, limit).map(id => ({ item: list[id], plays: plays[id], ms: ms[id] }));
  }

  /** Continuous monthly series between two timestamps (defaults: whole dataset). */
  monthly({ from, to, artistId, trackId } = {}) {
    if (!this.n) return [];
    const [lo, hi] = this.range(from, to);
    const startT = from ?? this.first;
    const endT = to != null ? to - 1 : this.last;
    const s = new Date(startT), e = new Date(endT);
    const base = s.getFullYear() * 12 + s.getMonth();
    const count = e.getFullYear() * 12 + e.getMonth() - base + 1;
    const out = Array.from({ length: Math.max(0, count) }, (_, k) => ({
      y: Math.floor((base + k) / 12), m: (base + k) % 12, ms: 0, plays: 0,
    }));
    for (let i = lo; i < hi; i++) {
      if (artistId != null && this.aid[i] !== artistId) continue;
      if (trackId != null && this.tid[i] !== trackId) continue;
      const k = this.year[i] * 12 + this.month[i] - base;
      if (k >= 0 && k < out.length) { out[k].ms += this.ms[i]; out[k].plays++; }
    }
    return out;
  }

  /** Map local YYYYMMDD -> ms listened, for one calendar year. */
  dailyForYear(y) {
    const [lo, hi] = this.range(new Date(y, 0, 1).getTime(), new Date(y + 1, 0, 1).getTime());
    const m = new Map();
    for (let i = lo; i < hi; i++) m.set(this.day[i], (m.get(this.day[i]) ?? 0) + this.ms[i]);
    return m;
  }

  hourHistogram(from, to) {
    const [lo, hi] = this.range(from, to);
    const h = new Float64Array(24);
    for (let i = lo; i < hi; i++) h[this.hour[i]] += this.ms[i];
    return Array.from(h);
  }

  weekdayHistogram(from, to) {
    const [lo, hi] = this.range(from, to);
    const h = new Float64Array(7);
    for (let i = lo; i < hi; i++) h[this.dow[i]] += this.ms[i];
    return Array.from(h);
  }

  /** Indices of plays for an artist or track (ascending by time). */
  playIndices({ artistId, trackId }) {
    const out = [];
    for (let i = 0; i < this.n; i++) {
      if (artistId != null && this.aid[i] !== artistId) continue;
      if (trackId != null && this.tid[i] !== trackId) continue;
      out.push(i);
    }
    return out;
  }

  /**
   * Search artists and tracks. Exact > prefix > word-prefix > substring, then by listening time.
   * @returns {{ artists: Array, tracks: Array }}
   */
  search(query, { artistLimit = 25, trackLimit = 500 } = {}) {
    const q = normalize(query);
    if (!q) return { artists: [], tracks: [] };
    const score = (key) => {
      if (key === q) return 4;
      if (key.startsWith(q)) return 3;
      const i = key.indexOf(q);
      if (i < 0) return 0;
      return /[\s\-(/&,.]/.test(key[i - 1]) ? 2 : 1;
    };
    const altKey = q.startsWith('the ') ? q.slice(4) : null;
    const artists = [];
    for (const a of this.artists) {
      let s = score(a.key);
      if (!s && altKey && a.key === altKey) s = 4;
      if (!s && a.key.startsWith('the ') && a.key.slice(4) === q) s = 4;
      if (s) artists.push({ a, s });
    }
    artists.sort((x, y) => y.s - x.s || y.a.ms - x.a.ms);

    const tracks = [];
    for (const t of this.tracks) {
      const s = score(t.slug);
      if (s) tracks.push({ t, s });
    }
    tracks.sort((x, y) => y.s - x.s || y.t.ms - x.t.ms);

    return {
      artists: artists.slice(0, artistLimit).map(x => x.a),
      tracks: tracks.slice(0, trackLimit).map(x => x.t),
      trackTotal: tracks.length,
    };
  }

  genreOf(artist) {
    return this.genres[artist.key] ?? null;
  }

  get hasGenres() {
    return Object.keys(this.genres).length > 0;
  }

  /** [{ genre, ms, plays, artists }] for a range, sorted by ms. Only counts artists with a known genre. */
  topGenres(from, to) {
    const [lo, hi] = this.range(from, to);
    const m = new Map();
    let coveredMs = 0, totalMs = 0;
    for (let i = lo; i < hi; i++) {
      totalMs += this.ms[i];
      const g = this.genres[this.artists[this.aid[i]].key];
      if (!g) continue;
      coveredMs += this.ms[i];
      let e = m.get(g);
      if (!e) m.set(g, e = { genre: g, ms: 0, plays: 0, artists: new Set() });
      e.ms += this.ms[i]; e.plays++; e.artists.add(this.aid[i]);
    }
    const list = [...m.values()].sort((a, b) => b.ms - a.ms).map(e => ({ ...e, artists: e.artists.size }));
    return { list, coverage: totalMs ? coveredMs / totalMs : 0 };
  }

  /** Artists whose first-ever play falls in [from, to). */
  discoveries(from, to) {
    return this.artists.filter(a => a.first >= from && a.first < to);
  }

  /** Fun all-time / range stats. */
  funStats(from, to) {
    const [lo, hi] = this.range(from, to);
    const out = {};
    if (hi <= lo) return out;

    // Daily totals, biggest day, streak
    const dayMs = new Map();
    for (let i = lo; i < hi; i++) dayMs.set(this.day[i], (dayMs.get(this.day[i]) ?? 0) + this.ms[i]);
    let bigDay = null, bigMs = 0;
    for (const [k, v] of dayMs) if (v > bigMs) { bigMs = v; bigDay = k; }
    out.biggestDay = { day: bigDay, ms: bigMs };

    const dayNums = [...dayMs.keys()].map(k => Math.round(Date.UTC(Math.floor(k / 10000), Math.floor(k / 100) % 100 - 1, k % 100) / DAY)).sort((a, b) => a - b);
    let best = 1, cur = 1, bestEnd = dayNums[0];
    for (let i = 1; i < dayNums.length; i++) {
      cur = dayNums[i] === dayNums[i - 1] + 1 ? cur + 1 : 1;
      if (cur > best) { best = cur; bestEnd = dayNums[i]; }
    }
    out.streak = { days: best, endUTCDay: bestEnd, startUTCDay: bestEnd - best + 1 };
    out.activeDays = dayMs.size;

    // Same song most times in one day
    let obs = null;
    {
      const counts = new Map();
      let curDay = -1;
      for (let i = lo; i < hi; i++) {
        if (this.day[i] !== curDay) { counts.clear(); curDay = this.day[i]; }
        const c = (counts.get(this.tid[i]) ?? 0) + 1;
        counts.set(this.tid[i], c);
        if (!obs || c > obs.count) obs = { trackId: this.tid[i], day: curDay, count: c };
      }
    }
    out.obsession = obs;

    // Time of day
    const hours = this.hourHistogram(from, to);
    out.peakHour = hours.indexOf(Math.max(...hours));
    const total = hours.reduce((s, x) => s + x, 0);
    out.nightShare = total ? (hours[0] + hours[1] + hours[2] + hours[3] + hours[4]) / total : 0;
    const wd = this.weekdayHistogram(from, to);
    out.peakWeekday = wd.indexOf(Math.max(...wd));
    out.weekendShare = total ? (wd[0] + wd[6]) / total : 0;

    // Skips (Spotify only reports these reliably)
    if (this.hasSkipData) {
      let s = 0, n = 0;
      for (let i = lo; i < hi; i++) { s += this.skip[i]; n++; }
      out.skipRate = n ? s / n : 0;
    }

    // Loyalty: longest span between first and last play among artists with real presence
    let loyal = null;
    for (const a of this.artists) {
      if (a.plays < 10) continue;
      const span = a.last - a.first;
      if (!loyal || span > loyal.span) loyal = { artist: a, span };
    }
    out.loyal = loyal;

    out.firstPlay = lo;
    return out;
  }
}
