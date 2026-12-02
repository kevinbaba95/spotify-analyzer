import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import { parseCSVTable } from '../js/csv.js';
import { listZip, readEntry, isZip } from '../js/zip.js';
import { parseSpotifyJSON, parseSources, mergePlays, collectSources } from '../js/parsers.js';
import { Dataset } from '../js/model.js';

// --- helpers -------------------------------------------------------------
function makeZip(files) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name);
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const comp = deflateRawSync(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x800, 6); lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nameBuf.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x800, 8); ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(nameBuf.length, 28); ch.writeUInt32LE(offset, 42);
    locals.push(lh, nameBuf, comp);
    centrals.push(ch, nameBuf);
    offset += 30 + nameBuf.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  const count = Object.keys(files).length;
  eocd.writeUInt16LE(count, 8); eocd.writeUInt16LE(count, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

const extended = [
  { ts: '2014-03-03T20:00:00Z', ms_played: 400000, master_metadata_track_name: 'Schism', master_metadata_album_artist_name: 'Tool', master_metadata_album_album_name: 'Lateralus', skipped: false },
  { ts: '2014-03-03T20:07:00Z', ms_played: 5000, master_metadata_track_name: 'Parabola', master_metadata_album_artist_name: 'Tool', master_metadata_album_album_name: 'Lateralus', skipped: true },
  { ts: '2015-06-01T10:00:00Z', ms_played: 200000, master_metadata_track_name: 'Chop Suey!', master_metadata_album_artist_name: 'System Of A Down', master_metadata_album_album_name: 'Toxicity' },
  { ts: '2015-06-01T10:05:00Z', ms_played: 900000, master_metadata_track_name: null, master_metadata_album_artist_name: null, episode_name: 'Some podcast' },
  { ts: '2016-01-01T10:00:00Z', ms_played: 300000, master_metadata_track_name: 'Toolbox Blues', master_metadata_album_artist_name: 'Toolroom Kids', master_metadata_album_album_name: 'X' },
  { ts: '2016-02-01T10:00:00Z', ms_played: 300000, master_metadata_track_name: 'Lateralus', master_metadata_album_artist_name: 'Tool', master_metadata_album_album_name: 'Lateralus' },
];

// --- tests ---------------------------------------------------------------
test('CSV parser handles quotes, commas, newlines, BOM and CRLF', () => {
  const t = parseCSVTable('﻿a,b,c\r\n1,"x, y","he said ""hi"""\r\n2,"multi\nline",\n');
  assert.deepEqual(t.header, ['a', 'b', 'c']);
  assert.deepEqual(t.rows, [['1', 'x, y', 'he said "hi"'], ['2', 'multi\nline', '']]);
});

test('zip reader lists and inflates entries, including nested zips', async () => {
  const inner = makeZip({ 'Apple Music Activity/Apple Music Play Activity.csv': 'Song Name,Play Duration Milliseconds\nA,1' });
  const outer = makeZip({
    'Spotify Extended Streaming History/Streaming_History_Audio_2014-2016.json': JSON.stringify(extended),
    'Other/irrelevant.txt': 'nope',
    'Apple_Media_Services.zip': inner,
  });
  const blob = new Blob([outer]);
  assert.equal(await isZip(blob), true);
  const entries = await listZip(blob);
  assert.equal(entries.length, 3);
  const text = await (await readEntry(blob, entries[0])).text();
  assert.equal(JSON.parse(text).length, extended.length);

  const file = new File([outer], 'my_spotify_data.zip');
  const { sources } = await collectSources([file]);
  const names = sources.map(s => s.name.split('/').pop()).sort();
  assert.deepEqual(names, ['Apple Music Play Activity.csv', 'Streaming_History_Audio_2014-2016.json']);
});

test('Spotify extended history parse skips podcasts and keeps skip flag', () => {
  const r = parseSpotifyJSON(extended);
  assert.equal(r.plays.length, 5);
  assert.equal(r.plays[1].skip, 1);
  assert.equal(r.plays[0].t, Date.parse('2014-03-03T20:00:00Z'));
});

test('Spotify account data parse uses UTC endTime', () => {
  const r = parseSpotifyJSON([{ endTime: '2023-01-05 14:32', artistName: 'Tool', trackName: 'Sober', msPlayed: 300000 }]);
  assert.equal(r.kind, 'Spotify account data (last year)');
  assert.equal(r.plays[0].t, Date.UTC(2023, 0, 5, 14, 32));
});

test('Apple Music play activity recovers artist + genre from library', () => {
  const csv = [
    'Album Name,Song Name,Event Start Timestamp,Play Duration Milliseconds,End Reason Type,Genre,Media Type',
    'Toxicity,Aerials,2020-02-02T12:00:00.000Z,240000,NATURAL_END_OF_TRACK,Metal,AUDIO',
    'Toxicity,Aerials,2020-02-02T12:10:00.000Z,,,Metal,AUDIO',
    'Toxicity,Aerials,2020-02-02T12:20:00.000Z,10000,TRACK_SKIPPED_FORWARDS,Metal,AUDIO',
    'Some Album,Video Song,2020-02-02T12:30:00.000Z,10000,,Pop,VIDEO',
  ].join('\n');
  const lib = JSON.stringify([{ Title: 'Aerials', Artist: 'System Of A Down', Album: 'Toxicity', Genre: 'Metal' }]);
  const { plays, genres } = parseSources([
    { name: 'Apple Music Play Activity.csv', text: csv },
    { name: 'Apple Music Library Tracks.json', text: lib },
  ]);
  assert.equal(plays.length, 2);
  assert.equal(plays[0].artist, 'System Of A Down');
  assert.equal(plays[0].t, Date.parse('2020-02-02T12:00:00Z') + 240000);
  assert.equal(plays[1].skip, 1);
  assert.equal(genres['system of a down'], 'Metal');
});

test('Apple daily tracks expand play counts', () => {
  const csv = 'Country,Track Identifier,Media type,Date Played,Hours,Play Duration Milliseconds,Source Type,Play Count,Skip Count,Track Description\n' +
    'US,1,AUDIO,20210512,"14, 15",600000,IPHONE,2,0,Tool - Sober\n';
  const { plays } = parseSources([{ name: 'Apple Music - Play History Daily Tracks.csv', text: csv }]);
  assert.equal(plays.length, 2);
  assert.equal(plays[0].artist, 'Tool');
  assert.equal(plays[0].track, 'Sober');
  assert.equal(plays[0].ms, 300000);
});

test('mergePlays dedupes across Spotify exports', () => {
  const a = parseSpotifyJSON(extended).plays;
  const b = parseSpotifyJSON([{ endTime: '2014-03-03 20:00', artistName: 'Tool', trackName: 'Schism', msPlayed: 400000 }]).plays;
  const m = mergePlays(a, b);
  assert.equal(m.added, 0);
  assert.equal(m.plays.length, a.length);
});

test('Dataset: first listen, search ranking, top lists', () => {
  const ds = new Dataset(parseSpotifyJSON(extended).plays, { minMs: 30000 });
  assert.equal(ds.n, 4); // 5s skip filtered out
  const tool = ds.artistByKey.get('tool');
  assert.equal(tool.first, Date.parse('2014-03-03T20:00:00Z'));
  assert.equal(ds.tracks[tool.trackIds[0]].name, 'Schism');

  const r = ds.search('tool');
  assert.equal(r.artists[0].name, 'Tool');        // exact match wins
  assert.equal(r.artists[1].name, 'Toolroom Kids');
  assert.equal(ds.search('system of a down').artists[0].name, 'System Of A Down');
  assert.equal(ds.search('chop suey').tracks[0].name, 'Chop Suey!');

  const top = ds.top('artists', { metric: 'plays' });
  assert.equal(top[0].item.name, 'Tool');
  assert.equal(top[0].plays, 2);

  const y2015 = ds.top('tracks', { from: new Date(2015, 0, 1).getTime(), to: new Date(2016, 0, 1).getTime() });
  assert.deepEqual(y2015.map(x => x.item.name), ['Chop Suey!']);

  const all0 = new Dataset(parseSpotifyJSON(extended).plays, { minMs: 0 });
  assert.equal(all0.n, 5);
  assert.ok(all0.funStats().skipRate > 0);
});

test('Dataset.monthly fills gaps with zero months', () => {
  const ds = new Dataset(parseSpotifyJSON(extended).plays);
  const months = ds.monthly();
  const first = months[0], last = months[months.length - 1];
  assert.equal(first.plays >= 1, true);
  assert.equal(last.plays, 1);
  assert.ok(months.some(m => m.plays === 0));
  assert.equal(months.reduce((s, m) => s + m.plays, 0), ds.n);
});
