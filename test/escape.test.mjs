// Escaping Things: escape_rooms, escape_room and escape_stats over a pinned
// /rooms.json (test/support/escape-rooms.json), with escape_stats held to the
// numbers escape's own code computed from the same catalog
// (test/support/escape-stats-expected.json, by tools/pin-escape-rooms.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { connect, makeClient, makeDeps, rpc } from './support/harness.mjs';
import {
  computeStats,
  ESCAPE_CACHE_MS,
  ESCAPE_DECLARATIONS,
  ESCAPE_ROOMS_URL,
  readArguments,
  runEscapeTool
} from '../src/mcp/escape.mjs';

const PINNED = fs.readFileSync(new URL('./support/escape-rooms.json', import.meta.url), 'utf8');
const FILE = JSON.parse(PINNED);
const EXPECTED = JSON.parse(fs.readFileSync(new URL('./support/escape-stats-expected.json', import.meta.url), 'utf8'));

/** A fetch that serves the pinned file (or body) and counts its calls. */
function escapeFetch(body = PINNED, status = 200) {
  const served = async (url) => {
    served.calls += 1;
    assert.equal(url, ESCAPE_ROOMS_URL);
    return new Response(body, { status, headers: { 'content-type': 'application/json' } });
  };
  served.calls = 0;
  return served;
}

async function run(name, args, fetchImpl = escapeFetch()) {
  const result = await runEscapeTool(name, args, { fetchImpl, serverVersion: '1.2.0+tools.test' });
  return { ...result, payload: JSON.parse(result.text) };
}

// ── escape_stats against escape's own numbers ────────────────────────────

// The stats page's numbers (escape's stats.js names) from escape_stats.
function asSite(stats) {
  const rows = (list, key) => list.map((entry) => ({ label: entry[key], count: entry.rooms }));
  return {
    totalPlayed: stats.rooms,
    totalWins: stats.wins,
    winRate: stats.win_rate_percent,
    regionCount: stats.places.regions,
    countryCount: stats.places.countries,
    companyCount: stats.companies.count,
    yearsActive: stats.years_active,
    uniquePlayerCount: stats.players.count,
    tripCount: stats.trips.count,
    listCount: stats.lists.count,
    themeCount: stats.themes.count,
    awardCount: stats.awards.count,
    currentWinStreak: stats.streaks.current_win_streak,
    longestWinStreak: stats.streaks.longest_win_streak,
    averageTeamSize: stats.team_size.average,
    ratedRoomCount: stats.ratings.rated_rooms,
    averageRating: stats.ratings.average,
    favoriteVoteCount: stats.ratings.best_thing_votes,
    roomsWithTrips: stats.trips.rooms_with_trips,
    roomsWithLists: stats.lists.rooms_with_lists,
    roomsWithAwards: stats.awards.rooms_with_awards,
    firstYear: stats.first_date?.slice(0, 4),
    lastYear: stats.latest_date?.slice(0, 4),
    charts: {
      roomsPerYear: {
        labels: stats.by_year.map((entry) => String(entry.year)),
        escaped: stats.by_year.map((entry) => entry.escaped),
        tryAgain: stats.by_year.map((entry) => entry.try_again),
        completed: stats.by_year.map((entry) => entry.completed)
      },
      monthly: stats.by_month.map((entry) => entry.rooms),
      states: rows(stats.places.us_states, 'state'),
      countries: rows(stats.places.by_country, 'country'),
      // The site charts the top 10 players and themes and the top 15 awards.
      players: rows(stats.players.by_rooms, 'player').slice(0, 10),
      themes: rows(stats.themes.by_rooms, 'theme').slice(0, 10),
      awards: rows(stats.awards.by_rooms, 'award').slice(0, 15),
      ratingDistribution: {
        labels: stats.ratings.distribution.map((entry) => entry.rating),
        counts: stats.ratings.distribution.map((entry) => entry.rooms)
      }
    }
  };
}

function siteNumbers(expected) {
  const numbers = structuredClone(expected);
  delete numbers.charts.timeLeft;
  delete numbers.charts.cumulativeLength;
  return numbers;
}

test('the pinned file is the version 1 contract, newest first, played rooms only', () => {
  assert.equal(FILE.version, 1);
  assert.ok(FILE.rooms.length > 100);
  assert.ok(FILE.rooms.every((room) => room.status !== 'Scheduled'));
  for (let index = 1; index < FILE.rooms.length; index += 1) {
    assert.ok(FILE.rooms[index - 1].date >= FILE.rooms[index].date, `rooms[${index}] is newest first`);
  }
});

test('escape_stats over every room matches what escape computes for the stats page', async () => {
  const { outcome, payload } = await run('escape_stats', {});
  assert.equal(outcome, 'ok');
  assert.deepEqual(asSite(payload), siteNumbers(EXPECTED.stats));
  assert.equal(payload.rooms, FILE.counts.rooms);
  assert.deepEqual(payload.by_status, {
    escaped: FILE.counts.escaped,
    completed: FILE.counts.completed,
    try_again: FILE.counts.try_again
  });
  // The time-left chart's points are the rooms timed; the room pages' average is over them all.
  assert.equal(payload.time_left.timed_rooms, EXPECTED.stats.charts.timeLeft.length);
  assert.equal(payload.time_left.average_minutes, EXPECTED.avgTimeLeft);
  const minutes = EXPECTED.stats.charts.timeLeft.map((point) => point.raw);
  assert.equal(payload.time_left.best.minutes, Math.max(...minutes));
  assert.equal(payload.time_left.worst.minutes, Math.min(...minutes));
  assert.match(payload.time_left.best.id, /^escape-\d{4}-\d{2}-\d{2}\/[^/]+$/);
  assert.equal(payload.stats_page, 'https://escape.thingelstad.com/stats/');
});

test("escape_stats gives every player's rooms and win rate as escape's player pages compute them", async () => {
  const { payload } = await run('escape_stats', {});
  const byName = Object.fromEntries(payload.players.by_rooms.map((entry) => [entry.player, entry]));
  assert.equal(payload.players.by_rooms.length, EXPECTED.players.length);
  for (const player of EXPECTED.players) {
    const got = byName[player.name];
    assert.ok(got, player.name);
    assert.deepEqual(
      { rooms: got.rooms, wins: got.wins, winRate: got.win_rate_percent },
      { rooms: player.rooms, wins: player.wins, winRate: player.winRate },
      player.name
    );
  }
});

test("escape_stats ranks companies with the rooms and wins escape's room pages count", async () => {
  const { payload } = await run('escape_stats', {});
  assert.equal(payload.companies.by_rooms.length, Object.keys(EXPECTED.companies).length);
  for (const entry of payload.companies.by_rooms) {
    assert.deepEqual({ rooms: entry.rooms, wins: entry.wins }, EXPECTED.companies[entry.company], entry.company);
  }
  const counts = payload.companies.by_rooms.map((entry) => entry.rooms);
  assert.deepEqual(
    counts,
    counts.toSorted((a, b) => b - a)
  );
});

for (const [label, { args, stats }] of Object.entries(EXPECTED.filtered)) {
  test(`escape_stats filtered (${label}) matches escape's stats over the same rooms`, async () => {
    const { outcome, payload } = await run('escape_stats', args);
    assert.equal(outcome, 'ok');
    assert.deepEqual(payload.applied, args);
    assert.deepEqual(asSite(payload), siteNumbers(stats));
  });
}

test('escape_stats follows the site on its edge cases: streaks, Completed as a win, unrated rooms', () => {
  const room = (date, status, extra = {}) => ({
    id: `escape-${date}/r`,
    game: date,
    date,
    status,
    time_left_minutes: null,
    company: 'Co',
    location: null,
    players: ['A'],
    themes: [],
    awards: [],
    trips: [],
    lists: [],
    rating: { average: null, count: 0, best_things: 0 },
    reviews: [],
    ...extra
  });
  const stats = computeStats([
    room('2024-05-01', 'Escaped', { rating: { average: 4, count: 2, best_things: 1 } }),
    room('2024-04-01', 'Completed', { time_left_minutes: -3.5 }),
    room('2024-03-01', 'Try again', { time_left_minutes: 0 }),
    room('2024-02-01', 'Escaped', { rating: { average: 5, count: 1, best_things: 0 }, time_left_minutes: 12 })
  ]);
  assert.equal(stats.win_rate_percent, 75);
  assert.deepEqual(stats.streaks, { longest_win_streak: 2, current_win_streak: 2 });
  assert.equal(stats.ratings.average, 4.3, 'weighted by review count: (4*2 + 5) / 3');
  assert.equal(stats.ratings.rated_rooms, 2);
  const unrated = computeStats([
    room('2024-05-01', 'Escaped', {
      rating: { average: 2, count: 3, best_things: 0 },
      reviews: [{ rating: 2 }, { rating: null }, { rating: null }]
    }),
    room('2024-02-01', 'Escaped', { rating: { average: 5, count: 1, best_things: 0 }, reviews: [{ rating: 5 }] })
  ]);
  assert.equal(unrated.ratings.average, 3.5, 'a review with no rating carries no weight');
  assert.equal(unrated.ratings.reviews, 4);
  assert.deepEqual(stats.time_left.best, {
    minutes: 12,
    id: 'escape-2024-02-01/r',
    game: '2024-02-01',
    date: '2024-02-01'
  });
  assert.equal(stats.time_left.worst.minutes, -3.5);
  assert.equal(stats.time_left.average_minutes, 2.83);
  assert.equal(computeStats([]).win_rate_percent, 0, 'the site shows 0% with nothing decided');
});

// ── escape_rooms and escape_room ─────────────────────────────────────────

test('escape_rooms lists short rows newest first with escape-<date>/<slug> ids, paged like the Librarian', async () => {
  const { outcome, payload } = await run('escape_rooms', { limit: 5 });
  assert.equal(outcome, 'ok');
  assert.equal(payload.total_count, FILE.rooms.length);
  assert.equal(payload.results.length, 5);
  assert.deepEqual(payload.applied, { limit: 5, sort: 'newest', offset: 0 });
  const first = payload.results[0];
  const newest = FILE.rooms[0];
  assert.equal(first.id, `escape-${newest.url.split('/room/')[1].replace(/\/$/, '')}`);
  assert.equal(first.number, newest.number);
  assert.equal(first.url, newest.url);
  assert.equal(payload.truncated.next_offset, 5);
  assert.match(payload.truncated.hint, /offset 5/);
  const next = await run('escape_rooms', { limit: 5, offset: 5 });
  assert.equal(next.payload.results[0].id, `escape-${FILE.rooms[5].url.split('/room/')[1].replace(/\/$/, '')}`);
  // A page too long for one result is cut whole rows at a time, and next_offset reads on.
  const all = await run('escape_rooms', { limit: 120 });
  assert.ok(all.text.length <= 48000);
  const shown = all.payload.results.length;
  assert.equal(all.payload.truncated.next_offset, shown);
  assert.equal(all.payload.truncated.max_chars, 48000);
  const rest = await run('escape_rooms', { limit: 120, offset: shown });
  assert.equal(shown + rest.payload.results.length, FILE.rooms.length);
  assert.equal(rest.payload.truncated, undefined);
});

test('escape_rooms filters by player, place, year, status, award, theme and rating, case ignored', async () => {
  const count = async (args) => (await run('escape_rooms', { ...args, limit: 120 })).payload;
  const tyler = await count({ player: 'tyler' });
  assert.equal(tyler.total_count, FILE.rooms.filter((room) => room.players.includes('Tyler')).length);
  const year = await count({ year: 2024 });
  assert.ok(year.results.every((room) => room.date.startsWith('2024')));
  const range = await count({ year_range: [2023, '2024'] });
  assert.equal(range.total_count, FILE.rooms.filter((room) => room.date >= '2023' && room.date < '2025').length);
  const lost = await count({ status: 'Try again', country: 'united states' });
  assert.ok(lost.results.every((room) => room.status === 'Try again' && room.country === 'United States'));
  const morty = await count({ award: 'Morty: Best of Morty' });
  assert.equal(
    morty.total_count,
    FILE.rooms.filter((room) => room.awards.some((award) => award.name.startsWith('Morty: Best of Morty'))).length
  );
  const terpeca = await count({ award: 'TERPECA' });
  assert.ok(terpeca.total_count > 0);
  const rated = await count({ min_rating: 4.5, sort: 'rating' });
  assert.ok(rated.results.every((room) => room.rating_average >= 4.5));
  const ratings = rated.results.map((room) => room.rating_average);
  assert.deepEqual(
    ratings,
    ratings.toSorted((a, b) => b - a)
  );
  const oldest = await count({ sort: 'oldest', limit: 1 });
  assert.equal(oldest.results[0].date, FILE.first_room_date);
  const timed = await count({ sort: 'time_left' });
  assert.equal(timed.results.at(-1).time_left_minutes, null, 'untimed rooms come last');
});

test('a filter that names nothing says what the values are', async () => {
  const { outcome, payload } = await run('escape_rooms', { player: 'Bob' });
  assert.equal(outcome, 'ok');
  assert.equal(payload.total_count, 0);
  assert.match(payload.note, /No room has player "Bob"; the player values are: .*Jamie/);
  const stats = await run('escape_stats', { country: 'Atlantis' });
  assert.equal(stats.payload.rooms, 0);
  assert.match(stats.payload.note, /No room has country "Atlantis"/);
});

test('stray spaces in the file or the arguments never split a value', async () => {
  // escape trims what it writes; this server trims again on reading, in case.
  const file = structuredClone(FILE);
  const [first, second] = file.rooms;
  first.themes = ['Middle East ', ...first.themes.filter((theme) => !theme.startsWith('Middle East'))];
  second.themes = [' Middle East', ...second.themes.filter((theme) => !theme.startsWith('Middle East'))];
  for (const room of file.rooms.slice(2)) room.themes = room.themes.filter((theme) => !theme.startsWith('Middle East'));
  first.players = first.players.map((player) => `${player} `);
  first.notes = 'A note with a trailing newline.\n';
  first.commentary = '  Leading spaces stay; the trailing ones go.  ';
  const fetchImpl = escapeFetch(JSON.stringify(file));

  for (const theme of ['Middle East', 'Middle East ', ' middle east']) {
    const { payload } = await run('escape_rooms', { theme }, fetchImpl);
    assert.equal(payload.total_count, 2, `theme ${JSON.stringify(theme)}`);
    assert.ok(payload.results.every((room) => room.themes.includes('Middle East')));
    assert.equal(payload.applied.theme, theme.trim(), 'the filter is read trimmed');
  }
  const { payload: row } = await run('escape_rooms', { theme: 'Middle East', limit: 1 }, fetchImpl);
  assert.deepEqual(row.results[0].players, FILE.rooms[0].players, 'players are trimmed');

  const { payload: stats } = await run('escape_stats', {}, fetchImpl);
  const middleEast = stats.themes.by_rooms.filter((entry) => entry.theme.includes('Middle East'));
  assert.deepEqual(middleEast, [{ ...middleEast[0], theme: 'Middle East', rooms: 2 }], 'one theme, counted twice');

  const { payload: none } = await run('escape_rooms', { theme: 'Atlantis' }, fetchImpl);
  assert.equal(none.note.match(/Middle East/g).length, 1, 'the known values list it once');
  assert.doesNotMatch(none.note, /Middle East /);

  const { payload: room } = await run(
    'escape_room',
    { id: ` escape-${first.url.split('/room/')[1].replace(/\/$/, '')} ` },
    fetchImpl
  );
  assert.equal(room.room.notes, 'A note with a trailing newline.');
  assert.equal(room.room.commentary, '  Leading spaces stay; the trailing ones go.');

  assert.deepEqual(readArguments('escape_rooms', { status: 'Escaped ' }), {
    args: { status: 'Escaped' },
    problems: []
  });
});

test('escape_room reads one room whole by its id or page address, and points to the blog post', async () => {
  const withPost = FILE.rooms.find((room) => room.blog_url?.startsWith('https://www.thingelstad.com/'));
  const id = `escape-${withPost.url.split('/room/')[1].replace(/\/$/, '')}`;
  const byId = await run('escape_room', { id });
  assert.equal(byId.outcome, 'ok');
  assert.equal(byId.payload.room.id, id);
  assert.equal(byId.payload.room.game, withPost.game);
  assert.deepEqual(
    byId.payload.room.reviews.map((review) => review.player),
    withPost.reviews.map((review) => review.player)
  );
  assert.equal(byId.payload.room.blog_url, withPost.blog_url);
  assert.match(byId.payload.hint, /get_source/);
  const byUrl = await run('escape_room', { id: withPost.url });
  assert.deepEqual(byUrl.payload.room, byId.payload.room);
  const bare = await run('escape_room', { id: id.replace(/^escape-/, '') });
  assert.equal(bare.payload.room.id, id);

  const elsewhere = FILE.rooms.find(
    (room) => room.blog_url && !room.blog_url.startsWith('https://www.thingelstad.com/')
  );
  if (elsewhere) {
    const other = await run('escape_room', { id: elsewhere.url });
    assert.equal(other.payload.hint, undefined, 'a post off thingelstad.com is not in the archive');
  }
});

test('escape_room refuses a room number, and a missing room is a tool error', async () => {
  const number = await run('escape_room', { id: '42' });
  assert.equal(number.outcome, 'invalid_arguments');
  assert.equal(number.isError, true);
  assert.equal(number.payload.code, 'bad_request');
  assert.match(number.payload.error, /room numbers are not ids/);
  const missing = await run('escape_room', { id: 'escape-1999-01-01/nowhere' });
  assert.equal(missing.outcome, 'tool_error');
  assert.equal(missing.payload.code, 'not_found');
  assert.match(missing.payload.next, /escape_rooms/);
  const blank = await run('escape_room', { id: '  ' });
  assert.equal(blank.outcome, 'invalid_arguments');
  assert.match(blank.payload.error, /id is required/);
});

test('arguments are checked the way the Librarian checks them, before anything is read', () => {
  const problems = (name, args) => readArguments(name, args).problems;
  assert.deepEqual(problems('escape_rooms', { year: '2024', limit: '10' }), []);
  assert.deepEqual(readArguments('escape_rooms', { year: '2024' }).args, { year: 2024 });
  assert.deepEqual(problems('escape_rooms', { colour: 'red' }), ['unknown argument "colour"']);
  assert.deepEqual(problems('escape_rooms', { year: 2024, year_range: [2023, 2024] }), [
    'pass year or year_range, not both'
  ]);
  assert.deepEqual(problems('escape_rooms', { year_range: [2025, 2023] }), [
    'year_range runs backwards: [2025, 2023] should be [2023, 2025]'
  ]);
  assert.deepEqual(problems('escape_rooms', { status: 'Won' }), [
    'status must be one of "Escaped", "Completed", "Try again"'
  ]);
  assert.deepEqual(problems('escape_rooms', { limit: 500 }), ['limit must be from 1 to 120']);
  assert.deepEqual(problems('escape_rooms', { player: ' ' }), [
    'player is blank: give it a value, or leave player out to apply no player filter'
  ]);
  assert.deepEqual(problems('escape_stats', { sort: 'rating' }), ['unknown argument "sort"']);
  assert.deepEqual(problems('escape_room', {}), ['id is required']);
});

// ── The file: cache, version, outages ────────────────────────────────────

test('the file is fetched once and kept 15 minutes', async () => {
  const fetchImpl = escapeFetch();
  let clock = 1_000_000;
  const now = () => clock;
  const call = () => runEscapeTool('escape_stats', {}, { fetchImpl, serverVersion: 'v', now });
  await call();
  await call();
  assert.equal(fetchImpl.calls, 1);
  clock += ESCAPE_CACHE_MS - 1;
  await call();
  assert.equal(fetchImpl.calls, 1);
  clock += 2;
  await call();
  assert.equal(fetchImpl.calls, 2);
});

test('a version this server does not know is refused and said, never guessed at', async () => {
  const fetchImpl = escapeFetch(JSON.stringify({ ...FILE, version: 2 }));
  const { outcome, isError, payload } = await run('escape_stats', {}, fetchImpl);
  assert.equal(outcome, 'unavailable');
  assert.equal(isError, true);
  assert.equal(payload.code, 'upstream_error');
  assert.match(payload.error, /rooms\.json is version 2, and this server reads version 1/);
  const none = await run('escape_rooms', {}, escapeFetch(JSON.stringify({ rooms: [] })));
  assert.match(none.payload.error, /no version/);
});

test('escape out of reach is unavailable, with a plain next step', async () => {
  const offline = async () => {
    throw new TypeError('fetch failed');
  };
  for (const fetchImpl of [offline, escapeFetch('oops', 503), escapeFetch('not json')]) {
    const { outcome, payload } = await run('escape_rooms', {}, fetchImpl);
    assert.equal(outcome, 'unavailable');
    assert.match(payload.error, /^Escaping Things could not be read: /);
    assert.match(payload.next, /Nothing was counted/);
  }
});

// ── Through the server ───────────────────────────────────────────────────

async function connected(fetchImpl) {
  const deps = makeDeps({ fetchImpl });
  const client = makeClient(deps);
  const { tokens } = await connect(deps, client);
  return { deps, client, token: tokens.access_token };
}

const counters = (deps) =>
  [...deps.store.items.values()].filter((item) => /^count#(hour|day)#/.test(String(item.pk))).map((item) => item.count);

test('the escape tools are listed beside the Librarian tools, read-only', async () => {
  const { client, token } = await connected(escapeFetch());
  const list = await rpc(client, token, { id: 1, method: 'tools/list' });
  const names = list.json.result.tools.map((tool) => tool.name);
  for (const name of ['search_archive', 'get_source', 'view_photo', 'escape_rooms', 'escape_room', 'escape_stats']) {
    assert.ok(names.includes(name), name);
  }
  for (const tool of ESCAPE_DECLARATIONS) {
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.ok(tool.outputSchema.required.includes('server_version'));
  }
});

test('a call is charged, refused arguments and outages are refunded, and a missing room is charged', async () => {
  const { deps, client, token } = await connected(escapeFetch());
  const call = (id, name, args) =>
    rpc(client, token, { id, method: 'tools/call', params: { name, arguments: args } }).then(
      (reply) => reply.json.result
    );
  const stats = await call(1, 'escape_stats', { player: 'Jamie' });
  assert.equal(stats.isError, false);
  assert.equal(stats.structuredContent.applied.player, 'Jamie');
  assert.match(stats.structuredContent.server_version, /^1\.3\.0\+tools\.abcdef01$/);
  assert.deepEqual(counters(deps), [1, 1]);
  const bad = await call(2, 'escape_rooms', { year: 'soon' });
  assert.equal(bad.isError, true);
  assert.equal(bad.structuredContent, undefined);
  assert.deepEqual(counters(deps), [1, 1], 'refused arguments are refunded');
  const missing = await call(3, 'escape_room', { id: 'escape-1999-01-01/nowhere' });
  assert.equal(missing.isError, true);
  assert.deepEqual(counters(deps), [2, 2], 'a room that is not there is charged, as a tool error');

  const down = await connected(escapeFetch('nope', 502));
  const outage = await rpc(down.client, down.token, {
    id: 4,
    method: 'tools/call',
    params: { name: 'escape_stats', arguments: {} }
  });
  assert.equal(outage.json.result.isError, true);
  assert.deepEqual(counters(down.deps), [0, 0], 'an outage is refunded');
});

test('the escape tools answer while the Librarian is down', async () => {
  const deps = makeDeps({ fetchImpl: escapeFetch() });
  const client = makeClient(deps);
  const { tokens } = await connect(deps, client);
  deps.librarian.down = true;
  const reply = await rpc(client, tokens.access_token, {
    id: 1,
    method: 'tools/call',
    params: { name: 'escape_rooms', arguments: { limit: 1 } }
  });
  assert.equal(reply.json.result.isError, false);
  assert.match(reply.json.result.structuredContent.server_version, /^1\.3\.0$/);

  // A client that connects in the outage still finds them; the Librarian's
  // tools and view_photo, which need it, come back with it.
  const listed = await rpc(client, tokens.access_token, { id: 2, method: 'tools/list' });
  assert.deepEqual(
    listed.json.result.tools.map((tool) => tool.name),
    ['escape_rooms', 'escape_room', 'escape_stats']
  );
  deps.librarian.down = false;
  const back = await rpc(client, tokens.access_token, { id: 3, method: 'tools/list' });
  assert.ok(back.json.result.tools.some((tool) => tool.name === 'search_archive'));
  assert.ok(back.json.result.tools.some((tool) => tool.name === 'view_photo'));
});

test('without a token an escape tool is refused, not served', async () => {
  const fetchImpl = escapeFetch();
  const client = makeClient(makeDeps({ fetchImpl }));
  const reply = await client.request('POST', '/mcp', {
    json: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'escape_stats', arguments: {} } }
  });
  assert.equal(reply.status, 401);
  assert.equal(fetchImpl.calls, 0);
});

test('a row missing its lists reads as having none, and every tool still answers', async () => {
  const file = JSON.parse(PINNED);
  for (const key of ['players', 'themes', 'trips', 'lists', 'awards', 'reviews']) delete file.rooms[0][key];
  const fetchImpl = escapeFetch(JSON.stringify(file));
  const rooms = await run('escape_rooms', { limit: 1 }, fetchImpl);
  assert.equal(rooms.outcome, 'ok');
  const stats = await run('escape_stats', {}, fetchImpl);
  assert.equal(stats.outcome, 'ok');
  const room = await run('escape_room', { id: rooms.payload.results[0].id }, fetchImpl);
  assert.equal(room.outcome, 'ok');
});
