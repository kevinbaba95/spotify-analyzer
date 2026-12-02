# Rewind: explore your listening history

A browser app for digging through your **Spotify** or **Apple Music** export.
Find out when you first listened to an artist, see your top 5 for every year, and
browse a dashboard of fun stats.

All processing happens in your browser. Your files are never uploaded anywhere;
imported plays are kept in the browser's IndexedDB so they're still there next visit
(delete them anytime from the ⋯ menu).

## Features

- **Upload data**: drop the `.zip` from Spotify or Apple (nested zips are fine), or the
  `.json` / `.csv` files inside it. Uploads merge and de-duplicate, so you can combine
  Spotify + Apple Music, or an old export with a new one.
- **Search**: type `tool` or `system of a down` to get the artist, the date and song
  you first heard them with, a month-by-month chart, every song you've played by them
  (sortable by first/last listened, plays, time, A–Z) and the full play log
  (newest or oldest first).
- **Top charts**: top artists and songs for all time, a year, a month or a custom
  date range, by plays or listening time.
- **Years**: one card per year with your top 5 artists (or songs), and a
  day-by-day calendar heatmap. Newest or oldest first.
- **Dashboard**: "You listened to 25 hours of music in November", top artist/song of
  the month, new discoveries, top genre, biggest day, longest streak, night-owl
  stats, skip rate, listening by hour/weekday, and more.
- **Genres**: Apple Music exports include genres. Spotify exports don't, so the app can
  optionally look up your top artists on [MusicBrainz](https://musicbrainz.org)
  (only artist names are sent).
- Sample data button so anyone can try it without an export.

## Getting your data

**Spotify:** spotify.com → Account → Privacy settings → *Download your data*.
Request **Extended streaming history** for your whole history (can take up to 30 days).
*Account data* arrives sooner but only covers the past year.
Files used: `Streaming_History_Audio_*.json` (extended), `StreamingHistory_music_*.json` (account data).

**Apple Music:** privacy.apple.com → *Request a copy of your data* → **Apple Media Services information**.
Files used: `Apple Music Play Activity.csv` (per play), `Apple Music - Play History Daily Tracks.csv`
(fallback), and `Apple Music Library Tracks.json` (fills in missing artist names and genres).

By default a play counts if it lasted **30 seconds or more** (Spotify's definition of a
stream). You can change that in settings.

## Running it

There's no build step and no dependencies. It's plain HTML, CSS and ES modules. Serve the folder
with any static file server:

```bash
npm start            # npx http-server on http://localhost:8080
# or
python3 -m http.server 8080
```

(Opening `index.html` directly from disk won't work because browsers block ES modules on `file://`.)

### Deploying

The site is hosted on Cloudflare Pages: no build command, output directory `/`.
Every push to the production branch goes live automatically.
`.github/workflows/test.yml` runs the unit tests on every push.

### Tests

```bash
npm test             # node --test: CSV, zip, Spotify/Apple parsers, aggregation
```

## Code map

| File | What it does |
| --- | --- |
| `js/zip.js` | Small ZIP reader (deflate via `DecompressionStream`, ZIP64, nested zips) |
| `js/csv.js` | RFC 4180 CSV parser |
| `js/parsers.js` | Detects and parses Spotify / Apple Music files into plays; de-duplication |
| `js/model.js` | `Dataset`: indexes plays; top lists, ranges, search, streaks and other stats |
| `js/app.js` | Hash router, views, upload flow, settings |
| `js/charts.js` | Bar charts, calendar heatmap, tooltips |
| `js/genres.js` | Optional MusicBrainz genre lookup |
| `js/demo.js` | Generated sample data (fictional artists) |
