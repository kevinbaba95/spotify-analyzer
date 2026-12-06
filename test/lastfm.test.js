import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseRecentTracks, LASTFM_EST_MS, lastfmErrorMessage, LastfmError } from '../js/lastfm.js';
import { mergePlays } from '../js/parsers.js';

const page = {
  recenttracks: {
    track: [
      { artist: { '#text': 'Tool' }, name: 'Schism', album: { '#text': 'Lateralus' }, '@attr': { nowplaying: 'true' } },
      { artist: { '#text': 'Tool' }, name: 'Sober', album: { '#text': 'Undertow' }, date: { uts: '1400000000' } },
      { artist: { '#text': '' }, name: 'No artist', date: { uts: '1400000100' } },
      { artist: { '#text': 'System Of A Down' }, name: 'Aerials', album: { '#text': '' }, date: { uts: '1400000300' } },
    ],
    '@attr': { page: '1', totalPages: '1', total: '3' },
  },
};

test('parseRecentTracks skips now-playing and incomplete scrobbles', () => {
  const plays = parseRecentTracks(page);
  assert.equal(plays.length, 2);
  assert.deepEqual(plays[0], { t: 1400000000000, ms: LASTFM_EST_MS, track: 'Sober', artist: 'Tool', album: 'Undertow', src: 'l', skip: 0 });
});

test('parseRecentTracks accepts a single track object', () => {
  const plays = parseRecentTracks({ recenttracks: { track: { artist: { '#text': 'Tool' }, name: 'Sober', date: { uts: '1' } } } });
  assert.equal(plays.length, 1);
});

test('Last.fm error messages explain the fix', () => {
  assert.match(lastfmErrorMessage(new LastfmError(6, 'User not found'), 'nobody'), /no user called “nobody”/);
  assert.match(lastfmErrorMessage(new LastfmError(17, 'Login required'), 'x'), /Hide recent listening/);
});

const minutes = m => m * 60000;
const sp = (t, track = 'Sober', ms = 300000) => ({ t, ms, track, artist: 'Tool', album: '', src: 's', skip: 0 });
const lf = (t, track = 'Sober') => ({ t, ms: LASTFM_EST_MS, track, artist: 'Tool', album: '', src: 'l', skip: 0 });

test('Last.fm scrobble pairs with the matching Spotify play (start vs end time)', () => {
  const T = Date.UTC(2020, 0, 1, 12);
  // Spotify logs the end (T+5min); Last.fm logs the start (T)
  const r = mergePlays([sp(T + minutes(5))], [lf(T)]);
  assert.equal(r.added, 0);
  assert.equal(r.plays.length, 1);
  assert.equal(r.plays[0].src, 's');
});

test('back-to-back repeats are kept as separate plays', () => {
  const T = Date.UTC(2020, 0, 1, 12);
  const spotify = [sp(T + minutes(5)), sp(T + minutes(10)), sp(T + minutes(15))];
  const lastfm = [lf(T), lf(T + minutes(5)), lf(T + minutes(10))];
  const r = mergePlays(spotify, lastfm);
  assert.equal(r.plays.length, 3);
  // a 4th Last.fm play with no Spotify partner is added
  const r2 = mergePlays(r.plays, [lf(T + minutes(40))]);
  assert.equal(r2.added, 1);
});

test('importing an export after Last.fm upgrades scrobbles to real durations', () => {
  const T = Date.UTC(2020, 0, 1, 12);
  const r = mergePlays([lf(T)], [sp(T + minutes(4), 'Sober', 123456)]);
  assert.equal(r.added, 0);
  assert.equal(r.upgraded, 1);
  assert.equal(r.plays.length, 1);
  assert.equal(r.plays[0].ms, 123456);
});

test('different songs or far-apart times are not paired', () => {
  const T = Date.UTC(2020, 0, 1, 12);
  const r = mergePlays([sp(T + minutes(5), 'Schism')], [lf(T, 'Sober'), lf(T - minutes(60), 'Schism')]);
  assert.equal(r.added, 2);
});

test('re-importing the same Last.fm data adds nothing', () => {
  const T = Date.UTC(2020, 0, 1, 12);
  const first = mergePlays([], [lf(T), lf(T + minutes(4))]);
  const again = mergePlays(first.plays, [lf(T), lf(T + minutes(4))]);
  assert.equal(again.added, 0);
});
