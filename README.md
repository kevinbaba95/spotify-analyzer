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

### Without downloading anything

Two optional connections, both off until you fill in `js/config.js`:

**Last.fm import (full history).** If someone's Last.fm account has been scrobbling their
Spotify or Apple Music plays, Rewind pulls the whole history by username, and *Get new
scrobbles* in settings fetches only what's new. Last.fm doesn't record listening time, so each
scrobble counts as an estimated 3.5 minutes; when you later upload a real export, the matching
plays are swapped for the exact ones.
Setup: create an API key at <https://www.last.fm/api/account/create> and set `LASTFM_API_KEY`.

**Spotify live (top artists, top songs, last 50 plays).** Spotify's API can't return full
history, so this is a live view next to the export. It uses the PKCE login flow entirely in the
browser, with no secret and no server.
Setup: create an app at <https://developer.spotify.com/dashboard>, add the site URL as a
redirect URI (for example `https://rewind.kstutz.ch/`, trailing slash included, plus
`http://127.0.0.1:8080/` for local testing), tick *Web API*, and set `SPOTIFY_CLIENT_ID`.
New Spotify apps run in development mode: only accounts added under *User Management* can
connect, and the app owner needs Spotify Premium.

Both values are public by design (they ship to every visitor's browser). Neither is a secret.

## Running it

There's no build step and no dependencies. It's plain HTML, CSS and ES modules. Serve the folder
with any static file server:

```bash
npm run dev          # npx http-server on http://localhost:8080
# or
python3 -m http.server 8080
```

(Opening `index.html` directly from disk won't work because browsers block ES modules on `file://`.)

### The publik version

`npm start` runs `server.js`, the version people install from [publik](https://publikhq.com). It shows
**Sign in with publik** before the app opens, and publik counts app opens and time in use (never
listening data). Set `PUBLIK_TELEMETRY=0` to turn the counting off. The hosted site has no publik login.
`publik-app-token.txt` is public by design: it only identifies the app.

### Deploying

The site is hosted on Cloudflare Pages: no build command, output directory `/`.
Every push to the production branch goes live automatically.
`.github/workflows/test.yml` runs the unit tests on every push.

### Tests

```bash
npm test             # node --test: CSV, zip, Spotify/Apple/Last.fm parsers, merging, aggregation
```

## Code map

| File | What it does |
| --- | --- |
| `server.js` | Local start server with the publik login (`npm start`) |
| `publik.js` | publik's module: sign-in and usage counting |
| `js/zip.js` | Small ZIP reader (deflate via `DecompressionStream`, ZIP64, nested zips) |
| `js/csv.js` | RFC 4180 CSV parser |
| `js/parsers.js` | Detects and parses Spotify / Apple Music files into plays; de-duplication |
| `js/model.js` | `Dataset`: indexes plays; top lists, ranges, search, streaks and other stats |
| `js/app.js` | Hash router, views, upload flow, settings |
| `js/charts.js` | Bar charts, calendar heatmap, tooltips |
| `js/lastfm.js` | Last.fm API client: user info, paged scrobble download, error messages |
| `js/spotify.js` | Spotify PKCE login, token refresh, top items and recently played |
| `js/config.js` | Last.fm API key and Spotify client ID (empty = feature hidden) |
| `js/genres.js` | Optional MusicBrainz genre lookup |
| `js/demo.js` | Generated sample data (fictional artists) |

## License

[MIT](LICENSE)
