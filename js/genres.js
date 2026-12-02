// Optional genre lookup via the public MusicBrainz API (no key needed, ~1 request/second).
// Only artist names are sent. Spotify exports contain no genre information at all.

const NOT_GENRES = new Set([
  'seen live', 'favorites', 'favourite', 'favorite', 'awesome', 'love', 'beautiful', 'male vocalists',
  'female vocalists', 'male vocalist', 'female vocalist', 'composer', 'producer', 'singer', 'songwriter',
  'american', 'british', 'english', 'uk', 'usa', 'us', 'canadian', 'australian', 'german', 'french', 'swedish',
  'norwegian', 'finnish', 'danish', 'dutch', 'irish', 'scottish', 'japanese', 'korean', 'brazilian', 'mexican',
  'spanish', 'italian', 'icelandic', 'new zealand', 'polish', 'russian', 'belgian', 'south korean', 'swiss',
  'instrumental', 'vocal', 'band', 'duo', 'group', 'dj', 'rapper', 'multiple personas', 'actor', 'actress',
  'discography', 'unknown', 'misc', 'various artists', 'legendary', 'classic', 'catchy', 'chill', 'fixme',
]);

function isGenreTag(name) {
  const n = name.toLowerCase().trim();
  if (!n || NOT_GENRES.has(n)) return false;
  if (/^\d{2,4}s?$/.test(n)) return false;           // 90s, 2000s
  if (/^(born|died|deceased|death)\b/.test(n)) return false;
  if (/\b(records|label|recordings)\b/.test(n)) return false;
  return true;
}

export function titleCase(s) {
  return s.replace(/\b([a-z])/g, (m, c) => c.toUpperCase()).replace(/\bAnd\b/g, 'and').replace(/\bN\b/g, 'n');
}

/** Choose a genre from MusicBrainz tags [{ name, count }]. */
export function pickGenre(tags) {
  const sorted = [...(tags ?? [])].filter(t => isGenreTag(t.name)).sort((a, b) => (b.count ?? 0) - (a.count ?? 0));
  return sorted.length ? titleCase(sorted[0].name) : null;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

/**
 * Look up genres for artists (array of { key, name }).
 * Calls onResult(key, genre|null) as it goes. Stops when signal.aborted.
 */
export async function lookupGenres(artists, { onResult, onProgress, signal } = {}) {
  let done = 0, found = 0, failures = 0;
  for (const a of artists) {
    if (signal?.aborted) break;
    const started = Date.now();
    let genre = null;
    try {
      const q = `artist:"${a.name.replace(/"/g, '\\"')}"`;
      const res = await fetch(`https://musicbrainz.org/ws/2/artist/?query=${encodeURIComponent(q)}&fmt=json&limit=3`, {
        headers: { Accept: 'application/json' },
        signal,
      });
      if (res.status === 503 || res.status === 429) {
        failures++;
        await sleep(3000);
      } else if (res.ok) {
        const json = await res.json();
        const cands = (json.artists ?? []).filter(x => (x.score ?? 0) >= 90);
        for (const c of cands) {
          genre = pickGenre(c.tags);
          if (genre) break;
        }
      } else {
        failures++;
      }
    } catch (e) {
      if (signal?.aborted) break;
      failures++;
      if (failures >= 5 && found === 0) throw new Error('Could not reach MusicBrainz. Check your connection or try again later.');
    }
    done++;
    if (genre) found++;
    onResult?.(a.key, genre);
    onProgress?.({ done, total: artists.length, found, current: a.name });
    const wait = 1100 - (Date.now() - started);
    if (wait > 0) await sleep(wait);
  }
  return { done, found, failures };
}
