// Synthetic sample data so people can try the app without an export.
// Artists and songs are invented; the listening patterns are randomly generated.

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s += 0x6d2b79f5;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ARTISTS = [
  ['Glass Harbor', 'Indie Rock'], ['Neon Tide', 'Synthpop'], ['The Quiet Orchard', 'Folk'],
  ['Velvet Static', 'Shoegaze'], ['Marrow & Moss', 'Progressive Metal'], ['Juniper Kites', 'Indie Pop'],
  ['Lowlight Choir', 'Ambient'], ['Copper Saints', 'Alternative Metal'], ['Sable Avenue', 'R&B'],
  ['Kilo Bravo', 'Hip Hop'], ['Paper Lanterns', 'Dream Pop'], ['Ivory Engine', 'Electronic'],
  ['Hollow Pines', 'Post-Rock'], ['Mina Okafor', 'Soul'], ['Delta Rook', 'Hip Hop'],
  ['Saltwater Radio', 'Indie Rock'], ['The Midnight Arcade', 'Synthwave'], ['Orbit Garden', 'Electronic'],
  ['Cassette Weather', 'Lo-Fi'], ['Atlas Undertow', 'Progressive Metal'], ['Rosa Vey', 'Jazz'],
  ['Northern Signal', 'Alternative Rock'], ['Little Comet', 'Indie Pop'], ['Brass Cathedral', 'Jazz'],
  ['Foxglove Union', 'Folk'], ['Echo Parlor', 'Post-Punk'], ['Ten Mile Fog', 'Shoegaze'], ['Halcyon Drift', 'Ambient'],
];
const WORDS = ['Night', 'Signal', 'Gold', 'River', 'Ghost', 'Satellite', 'Summer', 'Paper', 'Ocean', 'Glass', 'Hearts',
  'Static', 'Wires', 'Lantern', 'Echo', 'Fever', 'Atlas', 'Bloom', 'Northern', 'Lights', 'Machine', 'Velvet',
  'Weather', 'Silver', 'Tides', 'Window', 'Highway', 'Orbit', 'Honey', 'Thunder', 'Neon', 'Shadow', 'Garden'];

export function generateDemo({ years = 4, seed = 7 } = {}) {
  const r = rng(seed);
  const pick = arr => arr[Math.floor(r() * arr.length)];
  const end = new Date();
  end.setHours(23, 0, 0, 0);
  const start = new Date(end.getFullYear() - years, end.getMonth(), 1).getTime();
  const span = end.getTime() - start;

  const artists = ARTISTS.map(([name, genre], i) => {
    const nTracks = 6 + Math.floor(r() * 14);
    const tracks = [];
    const used = new Set();
    while (tracks.length < nTracks) {
      const title = r() < 0.5 ? `${pick(WORDS)} ${pick(WORDS)}` : `The ${pick(WORDS)}`;
      if (used.has(title)) continue;
      used.add(title);
      tracks.push({ title, len: 150000 + r() * 180000, weight: Math.pow(r(), 2.2) + 0.05 });
    }
    const albums = [`${pick(WORDS)} ${pick(WORDS)}`, `${pick(WORDS)}`];
    return {
      name, genre, tracks, albums,
      discovered: start + (i < 6 ? r() * 0.1 : r() * 0.9) * span,
      peak: start + r() * span,
      base: 0.3 + r(),
      fade: 0.2 + r() * 0.8,
    };
  });

  const plays = [];
  for (let day = start; day < end.getTime(); day += 86400000) {
    const d = new Date(day);
    const weekend = d.getDay() === 0 || d.getDay() === 6;
    if (r() < 0.12) continue; // days off
    const sessions = 1 + Math.floor(r() * (weekend ? 4 : 3));
    for (let s = 0; s < sessions; s++) {
      const hourPool = [8, 9, 12, 13, 17, 18, 19, 20, 21, 22, 23, 0, 1];
      let t = day + pick(hourPool) * 3600000 + r() * 3600000;
      const len = 4 + Math.floor(r() * 18);
      // weight artists by time-varying popularity
      const weights = artists.map(a => {
        if (day < a.discovered) return 0;
        const dist = Math.abs(day - a.peak) / span;
        return a.base * Math.exp(-dist * dist * 8 * a.fade) + 0.02;
      });
      const totalW = weights.reduce((x, y) => x + y, 0);
      for (let k = 0; k < len; k++) {
        let x = r() * totalW, ai = 0;
        while (x > weights[ai]) { x -= weights[ai]; ai++; if (ai >= artists.length - 1) break; }
        const a = artists[ai];
        const tw = a.tracks.reduce((s2, tr) => s2 + tr.weight, 0);
        let y = r() * tw, ti = 0;
        while (y > a.tracks[ti].weight && ti < a.tracks.length - 1) { y -= a.tracks[ti].weight; ti++; }
        const tr = a.tracks[ti];
        const skipped = r() < 0.14;
        const ms = skipped ? 2000 + r() * 40000 : tr.len * (0.85 + r() * 0.15);
        t += ms + 2000;
        plays.push({ t, ms: Math.round(ms), track: tr.title, artist: a.name, album: a.albums[ti % 2], src: 's', skip: skipped ? 1 : 0 });
      }
    }
  }
  const genres = {};
  for (const a of artists) genres[a.name.toLowerCase()] = a.genre;
  return { plays, genres };
}
