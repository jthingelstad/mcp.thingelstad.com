// Pins Escaping Things for the tests: test/support/escape-rooms.json is the
// /rooms.json escape's own code builds from its checkout beside this one, and
// test/support/escape-stats-expected.json is what escape's own code computes
// for the stats page (src/_data/stats.js), the player pages
// (src/_data/playerPages.js) and the room pages (src/_data/roomDetail.js) from
// the same catalog. test/escape.test.mjs holds escape_stats to those numbers,
// so the tool and the site cannot drift apart unseen.
//
// Before writing anything it runs escape's buildStats a second time, on rooms
// rebuilt from the pinned file alone, and stops if the two differ: the file
// has to carry everything the stats page counts.
//
//   node tools/pin-escape-rooms.mjs   (from this checkout, ../escape.thingelstad.com beside it)
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ESCAPE = path.resolve(ROOT, '../escape.thingelstad.com');
if (!fs.existsSync(path.join(ESCAPE, 'lib/open-data.js'))) {
  console.error('pin-escape-rooms: ../escape.thingelstad.com is not here.');
  process.exit(1);
}
const require = createRequire(path.join(ESCAPE, 'package.json'));
const catalog = require('./src/_data/catalog.js')();
const { buildRoomsExport } = require('./lib/open-data.js');
const { buildStats } = require('./src/_data/stats.js');
const { buildPlayerPages } = require('./src/_data/playerPages.js');
const roomDetail = require('./src/_data/roomDetail.js')();

const file = JSON.parse(JSON.stringify(buildRoomsExport(catalog)));
if (file.version !== 1) {
  console.error(`pin-escape-rooms: escape's /rooms.json is version ${file.version}; this server reads version 1.`);
  process.exit(1);
}

// The stats page's numbers, without the room objects it also carries.
function pageNumbers(stats) {
  const omit = new Set(['totalRooms', 'scheduledRooms', 'planned', 'latestCompleted', 'recentCompleted', 'charts']);
  const numbers = Object.fromEntries(Object.entries(stats).filter(([key]) => !omit.has(key)));
  const { timeLeft, cumulativeStreak, ...charts } = stats.charts;
  numbers.charts = {
    ...charts,
    timeLeft: timeLeft.map(({ x, raw }) => ({ x, raw })),
    cumulativeLength: cumulativeStreak.length
  };
  return numbers;
}

// Catalog-shaped rooms from the file alone, oldest first as the catalog has them.
// Names stand in for Airtable ids, so a count of distinct names has to equal the site's.
function fromFile(rooms) {
  const named = (name) => ({ airtableId: name, name });
  return rooms.toReversed().map((room) => ({
    number: room.number,
    slug: room.url.replace(/^.*\/room\//, '').replace(/\/$/, ''),
    game: room.game,
    date: room.date,
    status: room.status,
    timeLeft: room.time_left_minutes,
    location: room.location ? { region: room.location.region, country: room.location.country } : null,
    company: room.company ? { airtableId: room.company, name: room.company } : null,
    players: room.players.map(named),
    themes: room.themes.map(named),
    awards: room.awards.map((award) => named(award.name)),
    trips: room.trips.map((trip) => ({ airtableId: trip.url, name: trip.name })),
    lists: room.lists.map((list) => ({ airtableId: list.url, name: list.name })),
    ratingSummary: { count: room.rating.count, average: room.rating.average, bestThingsCount: room.rating.best_things }
  }));
}

const played = catalog.rooms.filter((room) => room.status !== 'Scheduled');
const site = pageNumbers(buildStats(played));
const rebuilt = pageNumbers(buildStats(fromFile(file.rooms)));
const differ = Object.keys(site).filter((key) => !isDeepStrictEqual(site[key], rebuilt[key]));
if (differ.length) {
  console.error(`pin-escape-rooms: /rooms.json cannot reproduce the stats page: ${differ.join(', ')} differ.`);
  process.exit(1);
}

// Filtered sets, each the predicate escape_stats applies, run through the site's own code.
const year = (room) => room.date.startsWith('2024');
const filtered = {
  'year 2024': { args: { year: 2024 }, stats: pageNumbers(buildStats(played.filter(year))) },
  'player Tyler': {
    args: { player: 'Tyler' },
    stats: pageNumbers(buildStats(played.filter((room) => room.players.some((player) => player.name === 'Tyler'))))
  },
  'country United States, status Escaped': {
    args: { country: 'United States', status: 'Escaped' },
    stats: pageNumbers(
      buildStats(played.filter((room) => room.location?.country === 'United States' && room.status === 'Escaped'))
    )
  }
};

// Every player's rooms and win rate, as a featured player's page computes them.
const everyone = buildPlayerPages({ ...catalog, featured: { ...catalog.featured, players: catalog.players } })
  .filter((player) => player.rooms.length > 0)
  .map((player) => ({ name: player.name, rooms: player.rooms.length, wins: player.wins, winRate: player.winRate }));

// Each company's rooms and wins, as a room page counts them.
const companies = {};
for (const room of roomDetail) {
  if (room.status === 'Scheduled' || !room.company) continue;
  companies[room.company.name] = { rooms: room.stats.companyTotal, wins: room.stats.companyWins };
}

const commit = execFileSync('git', ['-C', ESCAPE, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
const expected = {
  note: "Computed by escape.thingelstad.com's own code (src/_data/stats.js, playerPages.js, roomDetail.js) by tools/pin-escape-rooms.mjs. Regenerate with it; never edit by hand.",
  escape_commit: commit,
  stats: site,
  filtered,
  players: everyone,
  companies,
  avgTimeLeft: roomDetail[0]?.stats.avgTimeLeft ?? null
};

const support = path.join(ROOT, 'test/support');
fs.writeFileSync(path.join(support, 'escape-rooms.json'), `${JSON.stringify(file, null, 2)}\n`);
fs.writeFileSync(path.join(support, 'escape-stats-expected.json'), `${JSON.stringify(expected, null, 2)}\n`);
console.log(
  `pin-escape-rooms: ${file.rooms.length} rooms from escape ${commit}; the stats page reproduces from the file.`
);
