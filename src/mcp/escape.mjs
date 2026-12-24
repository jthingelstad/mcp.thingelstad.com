// Escaping Things, this server's own tools: escape_rooms, escape_room and
// escape_stats read the family escape room team's log from
// escape.thingelstad.com/rooms.json, a public file escape keeps as a contract
// (its AGENTS.md, "/rooms.json is a contract"). Plan:
// docs/PLAN-2026-12-06-escaping-things.md.
//
// The file is kept in memory 15 minutes. A version this server does not know
// is refused, never guessed at. As with view_photo and the Librarian's tools,
// refused arguments are `invalid_arguments` and escape out of reach is
// `unavailable`, both refunded; a room that is not there is `tool_error`.
//
// escape_stats reproduces escape's stats page (src/_data/stats.js), its player
// pages' win rates (playerPages.js) and its room pages' averages
// (roomDetail.js): test/escape.test.mjs holds it to numbers escape's own code
// computed (tools/pin-escape-rooms.mjs).
import { RESULT_MAX_CHARS } from '../config.mjs';
import { readBounded } from '../bounded.mjs';

export const ESCAPE_ROOMS_URL = 'https://escape.thingelstad.com/rooms.json';
export const ESCAPE_STATS_URL = 'https://escape.thingelstad.com/stats/';
export const ESCAPE_CACHE_MS = 15 * 60_000;
export const ESCAPE_VERSIONS = new Set([1]);
const MAX_FILE_BYTES = 5_000_000;
const FETCH_MS = 8_000;

const STATUSES = ['Escaped', 'Completed', 'Try again'];
const WIN_STATUSES = new Set(['Escaped', 'Completed']);
const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December'
];

// ── Declarations ─────────────────────────────────────────────────────────
// Argument names and wording follow the Librarian's tools (year, year_range,
// limit, offset, sort), so an agent reads them as one set.

const text = (description) => ({ type: 'string', maxLength: 200, description });

const FILTERS = {
  player: text("A player's first name as the site shows it (Jamie, Tammy, Tyler, Mazie): rooms that player played."),
  country: text('A country as the site writes it (United States, France).'),
  region: text('A state, province or region (Minnesota, Tennessee).'),
  city: text('A city (Minneapolis, Nashville).'),
  company: text('An escape room company, by name.'),
  year: {
    type: 'integer',
    minimum: 2000,
    maximum: 2100,
    description: 'One year: shorthand for year_range [year, year].'
  },
  year_range: {
    type: 'array',
    items: { type: 'integer', minimum: 2000, maximum: 2100 },
    minItems: 2,
    maxItems: 2,
    description: '[start_year, end_year]; the same year twice for one year.'
  },
  status: {
    type: 'string',
    enum: STATUSES,
    description:
      'The result: Escaped (out in time), Completed (finished, sometimes over time; counted as a win) or Try again (time ran out).'
  },
  award: text(
    'An award a room holds, with or without its year ("Morty: Best of Morty (2025)" or "Morty: Best of Morty"), or its organization (TERPECA).'
  ),
  trip: text('A trip the team played rooms on, by name.'),
  list: text("One of the team's lists of rooms, by name."),
  theme: text('A room theme (Heist, Horror).'),
  min_rating: {
    type: 'number',
    minimum: 0,
    maximum: 5,
    description: 'Only rooms whose average team rating (out of 5) is at least this; unrated rooms drop out.'
  }
};
const TEXT_FILTERS = ['player', 'country', 'region', 'city', 'company', 'award', 'trip', 'list', 'theme'];

const ROOM_ROW = {
  type: 'object',
  description:
    'id (pass it to escape_room), number (the public room number, which shifts when an earlier room is added: never an id), game, date, status, time_left_minutes, company, city, region, country, players, themes, rating_average, review_count, url, blog_url.'
};

export const ESCAPE_DECLARATIONS = [
  {
    name: 'escape_rooms',
    title: 'Find escape rooms',
    annotations: { title: 'Find escape rooms', readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    description:
      "Find rooms in Escaping Things, the log of every escape room Jamie Thingelstad's family team has played since 2016, with each result, the players, the place and the team's ratings. Filter by player, place, company, year or year_range, status, award, trip, list, theme or min_rating; sort newest (default), oldest, rating or time_left. Returns short rows, paged with limit and offset; escape_room reads one room whole, with its commentary and every review. Played rooms only.",
    inputSchema: {
      type: 'object',
      properties: {
        ...FILTERS,
        sort: {
          type: 'string',
          enum: ['newest', 'oldest', 'rating', 'time_left'],
          default: 'newest',
          description:
            'newest (default) or oldest by date; rating: highest team average first; time_left: most time on the clock first. Unrated or untimed rooms come last.'
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 120,
          default: 40,
          description: 'Most results, 1 to 120 (default 40).'
        },
        offset: {
          type: 'integer',
          minimum: 0,
          default: 0,
          description:
            "Skip this many before the first one returned (default 0), to page through the whole list in the order above. A cut list's truncated.next_offset is the value for the next page."
        }
      },
      additionalProperties: false
    },
    outputSchema: {
      type: 'object',
      properties: {
        applied: { type: 'object' },
        total_count: { type: 'integer' },
        results: { type: 'array', items: ROOM_ROW },
        note: { type: 'string' },
        truncated: { type: 'object' },
        server_version: { type: 'string' }
      },
      required: ['applied', 'total_count', 'results', 'server_version']
    }
  },
  {
    name: 'escape_room',
    title: 'Read one escape room',
    annotations: { title: 'Read one escape room', readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    description:
      "Read one Escaping Things room whole: the result and time left, company and place, players, trips, lists, awards, themes, the team's commentary and notes, the rating summary, every player's review (rating, the gameplay, atmosphere and experience scales, best thing, comments), and links to the room's page, the company, Morty and Jamie's blog post. Take the id escape_rooms returns, or the room's page address. A blog_url on www.thingelstad.com is a post the archive holds: get_source reads it.",
    inputSchema: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          maxLength: 300,
          description:
            "The room's id from escape_rooms (escape-2026-08-18/zone-51), or its page address (https://escape.thingelstad.com/room/2026-08-18/zone-51/). The public room number is not an id."
        }
      },
      required: ['id'],
      additionalProperties: false
    },
    outputSchema: {
      type: 'object',
      properties: {
        applied: { type: 'object' },
        room: {
          type: 'object',
          description:
            'id, number, game, date, status, time_left_minutes (negative: the team ran over), company, location {name, city, region, country, lat, lng}, players, trips [{name, url}], lists [{name, url}], awards [{name, organization, year, url}], themes, url, official_url, blog_url, morty_url, notes and commentary (Markdown as written), rating {average, count, best_things}, reviews [{player, rating, gameplay, atmosphere, experience, best_thing, comments}].'
        },
        hint: { type: 'string' },
        server_version: { type: 'string' }
      },
      required: ['applied', 'room', 'server_version']
    }
  },
  {
    name: 'escape_stats',
    title: 'Escaping Things statistics',
    annotations: {
      title: 'Escaping Things statistics',
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: false
    },
    description:
      "The numbers escape.thingelstad.com/stats/ shows, computed the same way, over every played room or the rooms a filter keeps (the same filters as escape_rooms): rooms and results, the win rate, (Escaped + Completed) / (Escaped + Completed + Try again) as a whole percent, rooms and results by year, the month-of-year spread, time left (best, worst, average), the longest and current win streaks, players by rooms with each one's win rate, team size, themes, awards, ratings (average, distribution, best-thing votes), countries and U.S. states ranked, and companies ranked.",
    inputSchema: { type: 'object', properties: { ...FILTERS }, additionalProperties: false },
    outputSchema: {
      type: 'object',
      properties: {
        applied: { type: 'object' },
        rooms: { type: 'integer' },
        by_status: { type: 'object' },
        wins: { type: 'integer' },
        win_rate_percent: { type: 'integer' },
        first_date: { type: ['string', 'null'] },
        latest_date: { type: ['string', 'null'] },
        years_active: { type: 'integer' },
        by_year: { type: 'array' },
        by_month: { type: 'array' },
        time_left: { type: 'object' },
        streaks: { type: 'object' },
        players: { type: 'object' },
        team_size: { type: 'object' },
        themes: { type: 'object' },
        awards: { type: 'object' },
        ratings: { type: 'object' },
        places: { type: 'object' },
        companies: { type: 'object' },
        trips: { type: 'object' },
        lists: { type: 'object' },
        stats_page: { type: 'string' },
        note: { type: 'string' },
        server_version: { type: 'string' }
      },
      required: ['applied', 'rooms', 'win_rate_percent', 'server_version']
    }
  }
];

const DECLARED = new Map(ESCAPE_DECLARATIONS.map((tool) => [tool.name, tool]));
export const isEscapeTool = (name) => DECLARED.has(name);

// ── The file ─────────────────────────────────────────────────────────────

export class EscapeUnavailable extends Error {}

const ROOM_PATH = /^https:\/\/escape\.thingelstad\.com\/room\/(\d{4}-\d{2}-\d{2})\/([^/?#]+)\/?$/;

/** escape-<date>/<slug> from a room's page address, or null. */
export function roomIdFromUrl(url) {
  const match = ROOM_PATH.exec(String(url || '').trim());
  return match ? `escape-${match[1]}/${match[2].toLowerCase()}` : null;
}

const fold = (value) =>
  String(value ?? '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .trim()
    .toLowerCase();
const awardLabel = (name) => String(name).replace(/\s*\(\d{4}\)$/, '');

// escape trims what it writes (lib/open-data.js, since 2026-12-06, after the
// theme "Middle East " came through with a trailing space), and this server
// trims again on reading, so a stray space in the file never splits a value,
// shows in a row or a list of known values, or counts twice in escape_stats.
// Structured strings are trimmed; free text loses trailing whitespace only,
// since leading spaces can be Markdown.
const clean = (value) => (typeof value === 'string' ? value.trim() : value);
const prose = (value) => (typeof value === 'string' ? value.trimEnd() : value);
const each = (items, tidy) => (Array.isArray(items) ? items.map(tidy) : items);
const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const tidyLink = (item) => (isObject(item) ? { ...item, name: clean(item.name), url: clean(item.url) } : clean(item));

export function tidyRoom(room) {
  if (!isObject(room)) return room;
  const location = room.location;
  return {
    ...room,
    url: clean(room.url),
    game: clean(room.game),
    date: clean(room.date),
    status: clean(room.status),
    company: clean(room.company),
    location: isObject(location)
      ? {
          ...location,
          name: clean(location.name),
          city: clean(location.city),
          region: clean(location.region),
          country: clean(location.country)
        }
      : location,
    players: each(room.players, clean),
    themes: each(room.themes, clean),
    trips: each(room.trips, tidyLink),
    lists: each(room.lists, tidyLink),
    awards: each(room.awards, (award) =>
      isObject(award)
        ? { ...award, name: clean(award.name), organization: clean(award.organization), url: clean(award.url) }
        : clean(award)
    ),
    official_url: clean(room.official_url),
    blog_url: clean(room.blog_url),
    morty_url: clean(room.morty_url),
    notes: prose(room.notes),
    commentary: prose(room.commentary),
    reviews: each(room.reviews, (review) =>
      isObject(review)
        ? {
            ...review,
            player: clean(review.player),
            gameplay: clean(review.gameplay),
            atmosphere: clean(review.atmosphere),
            experience: clean(review.experience),
            comments: prose(review.comments)
          }
        : review
    )
  };
}

const LISTS = ['players', 'themes', 'trips', 'lists', 'awards', 'reviews'];
const lists = (room) => Object.fromEntries(LISTS.map((key) => [key, Array.isArray(room[key]) ? room[key] : []]));

function indexFile(file) {
  const rooms = file.rooms
    .map(tidyRoom)
    .filter((room) => room && typeof room.date === 'string' && room.status !== 'Scheduled')
    // A row missing one of its lists reads as having none, so one short row
    // cannot fail every escape tool.
    .map((room) => ({ ...room, ...lists(room), id: roomIdFromUrl(room.url) }))
    .filter((room) => room.id);
  const byId = new Map(rooms.map((room) => [room.id, room]));
  const values = (pick) => [...new Set(rooms.flatMap(pick).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  const known = {
    player: values((room) => room.players),
    country: values((room) => [room.location?.country]),
    region: values((room) => [room.location?.region]),
    city: values((room) => [room.location?.city]),
    company: values((room) => [room.company]),
    award: values((room) => room.awards.map((award) => awardLabel(award.name))),
    trip: values((room) => room.trips.map((trip) => trip.name)),
    list: values((room) => room.lists.map((list) => list.name)),
    theme: values((room) => room.themes)
  };
  return { version: file.version, updated: file.updated ?? null, rooms, byId, known };
}

async function fetchFile(fetchImpl, deadline) {
  const timeoutMs = Math.min(FETCH_MS, deadline - Date.now());
  if (timeoutMs < 1000) throw new EscapeUnavailable('out of time for this call');
  let response;
  try {
    response = await fetchImpl(ESCAPE_ROOMS_URL, {
      redirect: 'error',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch {
    throw new EscapeUnavailable('escape.thingelstad.com did not answer');
  }
  if (!response.ok) throw new EscapeUnavailable(`escape.thingelstad.com answered ${response.status}`);
  const body = await readBounded(response, MAX_FILE_BYTES).catch(() => null);
  if (!body) throw new EscapeUnavailable('the rooms file could not be read');
  let file;
  try {
    file = JSON.parse(body.toString('utf8'));
  } catch {
    throw new EscapeUnavailable('the rooms file is not JSON');
  }
  if (!file || !ESCAPE_VERSIONS.has(file.version)) {
    const version = file && file.version !== undefined ? `version ${JSON.stringify(file.version)}` : 'no version';
    throw new EscapeUnavailable(
      `escape.thingelstad.com/rooms.json is ${version}, and this server reads version ${[...ESCAPE_VERSIONS].join(', ')}. It will not guess at a contract it does not know; the server needs an update first`
    );
  }
  if (!Array.isArray(file.rooms)) throw new EscapeUnavailable('the rooms file has no rooms list');
  return file;
}

// One cache per fetch function: production has one, and each test its own.
const caches = new WeakMap();

/** The indexed rooms file, fetched at most every 15 minutes. */
export async function loadEscape({ fetchImpl = fetch, deadline = Infinity, now = Date.now } = {}) {
  let cache = caches.get(fetchImpl);
  if (!cache) caches.set(fetchImpl, (cache = {}));
  if (cache.index && now() - cache.at < ESCAPE_CACHE_MS) return cache.index;
  cache.pending ||= fetchFile(fetchImpl, deadline)
    .then((file) => {
      cache.index = indexFile(file);
      cache.at = now();
      return cache.index;
    })
    .finally(() => {
      cache.pending = null;
    });
  return cache.pending;
}

// ── Arguments ────────────────────────────────────────────────────────────
// The Librarian's rules: an unknown argument, a wrong type, a value outside
// its enum or bounds, a blank text, an inverted year_range, or year with
// year_range is refused before anything is read. "12" reads as 12.

function coerce(value, schema) {
  if ((schema.type === 'integer' || schema.type === 'number') && typeof value === 'string' && value.trim() !== '') {
    const number = Number(value);
    if (Number.isFinite(number)) return number;
  }
  return value;
}

function checkValue(path, value, schema, problems) {
  const type = schema.type;
  const ok =
    (type === 'string' && typeof value === 'string') ||
    (type === 'integer' && Number.isInteger(value)) ||
    (type === 'number' && typeof value === 'number' && Number.isFinite(value)) ||
    (type === 'array' && Array.isArray(value));
  if (!ok) {
    problems.push(`${path} must be ${type === 'integer' ? 'a whole number' : `a ${type}`}`);
    return;
  }
  if (type === 'string') {
    if (!value.trim())
      problems.push(`${path} is blank: give it a value, or leave ${path} out to apply no ${path} filter`);
    else if (value.length > schema.maxLength) problems.push(`${path} takes at most ${schema.maxLength} characters`);
    if (schema.enum && !schema.enum.includes(value)) {
      problems.push(`${path} must be one of ${schema.enum.map((option) => JSON.stringify(option)).join(', ')}`);
    }
  }
  if (typeof value === 'number') {
    const { minimum, maximum } = schema;
    if ((minimum !== undefined && value < minimum) || (maximum !== undefined && value > maximum)) {
      problems.push(
        maximum === undefined ? `${path} must be at least ${minimum}` : `${path} must be from ${minimum} to ${maximum}`
      );
    }
  }
  if (Array.isArray(value)) {
    if (value.length < schema.minItems || value.length > schema.maxItems) {
      problems.push(`${path} takes exactly ${schema.minItems} items`);
      return;
    }
    value.forEach((item, index) => checkValue(`${path}[${index}]`, coerce(item, schema.items), schema.items, problems));
  }
}

/** { args, problems }: the arguments as read, or what is wrong with them. */
export function readArguments(name, raw) {
  const schema = DECLARED.get(name).inputSchema;
  const problems = [];
  const args = {};
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { args, problems: ['arguments must be an object'] };
  }
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined || value === null) continue;
    const property = schema.properties[key];
    if (!property) {
      problems.push(`unknown argument "${key}"`);
      continue;
    }
    // A text value is trimmed before it is checked, so "Escaped " meets the
    // status enum and "Middle East " matches the theme.
    const coerced = Array.isArray(value)
      ? value.map((item) => coerce(item, property.items || {}))
      : coerce(value, property);
    const read = typeof coerced === 'string' ? coerced.trim() : coerced;
    if ((schema.required || []).includes(key) && typeof read === 'string' && !read) continue;
    checkValue(key, read, property, problems);
    args[key] = read;
  }
  for (const key of schema.required || []) {
    if (args[key] === undefined && !problems.some((problem) => problem.startsWith(`${key} `))) {
      problems.push(`${key} is required`);
    }
  }
  if (Array.isArray(args.year_range) && args.year_range[0] > args.year_range[1]) {
    const [a, b] = args.year_range;
    problems.push(`year_range runs backwards: [${a}, ${b}] should be [${b}, ${a}]`);
  }
  if (args.year !== undefined && args.year_range !== undefined) problems.push('pass year or year_range, not both');
  return { args, problems };
}

// ── Filters ──────────────────────────────────────────────────────────────

function matcher(args) {
  const want = Object.fromEntries(TEXT_FILTERS.filter((key) => args[key] !== undefined).map((k) => [k, fold(args[k])]));
  const [from, to] = args.year !== undefined ? [args.year, args.year] : args.year_range || [null, null];
  return (room) => {
    const year = Number(room.date.slice(0, 4));
    if (from !== null && (year < from || year > to)) return false;
    if (args.status !== undefined && room.status !== args.status) return false;
    if (args.min_rating !== undefined && !(room.rating?.average != null && room.rating.average >= args.min_rating)) {
      return false;
    }
    if (want.player !== undefined && !room.players.some((player) => fold(player) === want.player)) return false;
    if (want.country !== undefined && fold(room.location?.country) !== want.country) return false;
    if (want.region !== undefined && fold(room.location?.region) !== want.region) return false;
    if (want.city !== undefined && fold(room.location?.city) !== want.city) return false;
    if (want.company !== undefined && fold(room.company) !== want.company) return false;
    if (
      want.award !== undefined &&
      !room.awards.some((award) =>
        [award.name, awardLabel(award.name), award.organization].some((value) => fold(value) === want.award)
      )
    ) {
      return false;
    }
    if (want.trip !== undefined && !room.trips.some((trip) => fold(trip.name) === want.trip)) return false;
    if (want.list !== undefined && !room.lists.some((list) => fold(list.name) === want.list)) return false;
    if (want.theme !== undefined && !room.themes.some((theme) => fold(theme) === want.theme)) return false;
    return true;
  };
}

// A text filter that names nothing in the whole log says so, with the names it could be.
function unknownValues(index, args) {
  const notes = [];
  for (const key of TEXT_FILTERS) {
    if (args[key] === undefined) continue;
    const want = fold(args[key]);
    const known = index.known[key];
    const found =
      key === 'award'
        ? index.rooms.some((room) => room.awards.some((award) => fold(award.organization) === want)) ||
          known.some((value) => fold(value) === want) ||
          index.rooms.some((room) => room.awards.some((award) => fold(award.name) === want))
        : known.some((value) => fold(value) === want);
    if (found) continue;
    const listed =
      known.length > 60 ? `${known.slice(0, 60).join(', ')} and ${known.length - 60} more` : known.join(', ');
    notes.push(`No room has ${key} "${args[key]}"; the ${key} values are: ${listed}.`);
  }
  return notes;
}

// ── The tools ────────────────────────────────────────────────────────────

function row(room) {
  return {
    id: room.id,
    number: room.number,
    game: room.game,
    date: room.date,
    status: room.status,
    time_left_minutes: room.time_left_minutes ?? null,
    company: room.company ?? null,
    city: room.location?.city ?? null,
    region: room.location?.region ?? null,
    country: room.location?.country ?? null,
    players: room.players,
    themes: room.themes,
    rating_average: room.rating?.average ?? null,
    review_count: room.reviews.length,
    url: room.url,
    blog_url: room.blog_url ?? null
  };
}

// Highest first, rooms without a value last; a stable sort keeps newest first among ties.
const highestFirst = (pick) => (a, b) => {
  const [left, right] = [pick(a), pick(b)];
  if (left == null || right == null) return (left == null) - (right == null);
  return right - left;
};
const SORTS = {
  newest: () => 0,
  rating: highestFirst((room) => room.rating?.average),
  time_left: highestFirst((room) => room.time_left_minutes)
};

function findRooms(index, args, serverVersion) {
  const sort = args.sort || 'newest';
  const limit = args.limit ?? 40;
  const offset = args.offset ?? 0;
  // The file is newest first; every other order keeps newest first among ties.
  let rooms = index.rooms.filter(matcher(args));
  rooms = sort === 'oldest' ? rooms.toReversed() : rooms.toSorted(SORTS[sort]);
  const applied = { ...args, sort, limit, offset };
  const result = { applied, total_count: rooms.length, results: rooms.slice(offset, offset + limit).map(row) };
  const notes = rooms.length ? [] : unknownValues(index, args);
  if (offset > 0 && offset >= rooms.length && rooms.length) {
    notes.push(`offset ${offset} is past the last of ${rooms.length} rooms; pass a smaller offset.`);
  }
  if (notes.length) result.note = notes.join(' ');
  let shown = result.results.length;
  const cut = () => {
    const next = offset + shown;
    if (next >= rooms.length) return;
    result.truncated = {
      omitted: { results: rooms.length - next },
      next_offset: next,
      hint: `${shown} of ${rooms.length} shown; call escape_rooms again with offset ${next} for the next page.`
    };
  };
  cut();
  result.server_version = serverVersion;
  // Fit the result to the cap whole rows at a time, so it always parses.
  while (JSON.stringify(result).length > RESULT_MAX_CHARS && result.results.length > 1) {
    result.results.pop();
    shown -= 1;
    cut();
    result.truncated.max_chars = RESULT_MAX_CHARS;
  }
  return result;
}

function wholeRoom(room) {
  return {
    id: room.id,
    number: room.number,
    game: room.game,
    date: room.date,
    status: room.status,
    time_left_minutes: room.time_left_minutes ?? null,
    company: room.company ?? null,
    location: room.location ?? null,
    players: room.players,
    trips: room.trips,
    lists: room.lists,
    awards: room.awards,
    themes: room.themes,
    url: room.url,
    official_url: room.official_url ?? null,
    blog_url: room.blog_url ?? null,
    morty_url: room.morty_url ?? null,
    notes: room.notes ?? null,
    commentary: room.commentary ?? null,
    rating: room.rating,
    reviews: room.reviews.map((review) => ({
      player: review.player ?? null,
      rating: review.rating ?? null,
      gameplay: review.gameplay ?? null,
      atmosphere: review.atmosphere ?? null,
      experience: review.experience ?? null,
      best_thing: Boolean(review.best_thing),
      comments: review.comments ?? null
    }))
  };
}

function archivePost(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === 'thingelstad.com' || host === 'www.thingelstad.com' || host === 'micro.thingelstad.com';
  } catch {
    return false;
  }
}

/** The room id names: escape-<date>/<slug>, <date>/<slug>, or the page address. */
function roomKey(value) {
  const raw = value.trim();
  const fromUrl = roomIdFromUrl(raw.replace(/^http:\/\//i, 'https://').replace(/[?#].*$/, ''));
  if (fromUrl) return fromUrl;
  const bare = /^(?:escape-)?(\d{4}-\d{2}-\d{2})\/([^/\s]+)\/?$/i.exec(raw);
  return bare ? `escape-${bare[1]}/${bare[2].toLowerCase()}` : null;
}

// ── escape_stats: escape's src/_data/stats.js over the export ────────────

function increment(map, label) {
  if (!label) return;
  map[label] = (map[label] || 0) + 1;
}

// stats.js sortCounts: most first, then by name.
function sortCounts(counts, key) {
  return Object.entries(counts)
    .map(([label, count]) => ({ label, count }))
    .sort((left, right) => right.count - left.count || left.label.localeCompare(right.label))
    .map(({ label, count }) => ({ [key]: label, rooms: count }));
}

const percent = (wins, of) => (of > 0 ? Math.round((wins / of) * 100) : 0);

/** escape_stats over rooms (newest first, as the file has them). */
export function computeStats(newestFirst) {
  // stats.js walks the catalog oldest first; the file is newest first by
  // date then room number, so its reverse is the catalog's order.
  const played = newestFirst.toReversed();
  const byStatus = { escaped: 0, completed: 0, try_again: 0 };
  const yearData = {};
  const monthly = Array(12).fill(0);
  const stateCounts = {};
  const countryCounts = {};
  const playerCounts = {};
  const playerWins = {};
  const themeCounts = {};
  const awardCounts = {};
  const teamSizeCounts = {};
  const companyCounts = {};
  const companyWins = {};
  const regions = new Set();
  const countries = new Set();
  const companies = new Set();
  const players = new Set();
  const trips = new Set();
  const lists = new Set();
  const themes = new Set();
  const awards = new Set();
  let currentWinStreak = 0;
  let longestWinStreak = 0;
  let ratedRoomCount = 0;
  let totalRatings = 0;
  let ratedReviews = 0;
  let totalRatingValue = 0;
  let favoriteVoteCount = 0;
  let roomsWithTrips = 0;
  let roomsWithLists = 0;
  let roomsWithAwards = 0;
  let totalPlayerCount = 0;
  let playerCountSamples = 0;
  const timed = [];
  const ratingBuckets = Array(10).fill(0);

  for (const room of played) {
    const year = room.date.slice(0, 4);
    const month = Number.parseInt(room.date.slice(5, 7), 10) - 1;
    const won = WIN_STATUSES.has(room.status);
    yearData[year] ||= { escaped: 0, completed: 0, try_again: 0 };
    if (room.status === 'Escaped') {
      byStatus.escaped += 1;
      yearData[year].escaped += 1;
      currentWinStreak += 1;
    } else if (room.status === 'Completed') {
      byStatus.completed += 1;
      yearData[year].completed += 1;
      currentWinStreak += 1;
    } else if (room.status === 'Try again') {
      byStatus.try_again += 1;
      yearData[year].try_again += 1;
      currentWinStreak = 0;
    }
    longestWinStreak = Math.max(longestWinStreak, currentWinStreak);

    if (month >= 0 && month < 12) monthly[month] += 1;
    const location = room.location;
    if (location?.region) regions.add(location.region);
    if (location?.country === 'United States' && location?.region) increment(stateCounts, location.region);
    if (location?.country) {
      countries.add(location.country);
      increment(countryCounts, location.country);
    }
    if (room.company) {
      companies.add(room.company);
      increment(companyCounts, room.company);
      if (won) increment(companyWins, room.company);
    }
    for (const player of room.players) {
      players.add(player);
      increment(playerCounts, player);
      if (won) increment(playerWins, player);
    }
    for (const theme of room.themes) {
      themes.add(theme);
      increment(themeCounts, theme);
    }
    const seenAwardLabels = new Set();
    for (const award of room.awards) {
      awards.add(award.name);
      const label = awardLabel(award.name);
      if (!seenAwardLabels.has(label)) {
        seenAwardLabels.add(label);
        increment(awardCounts, label);
      }
    }
    room.trips.forEach((trip) => trips.add(trip.url));
    room.lists.forEach((list) => lists.add(list.url));
    if (room.trips.length) roomsWithTrips += 1;
    if (room.lists.length) roomsWithLists += 1;
    if (room.awards.length) roomsWithAwards += 1;

    const teamSize = room.players.length;
    increment(teamSizeCounts, teamSize === 0 ? 'Unknown' : `${teamSize} players`);
    if (teamSize > 0) {
      totalPlayerCount += teamSize;
      playerCountSamples += 1;
    }

    const rating = room.rating || {};
    if (rating.count > 0) {
      ratedRoomCount += 1;
      totalRatings += rating.count;
      favoriteVoteCount += rating.best_things;
      if (rating.average != null) {
        // The room's average is over the reviews that gave a rating, so weigh it by those.
        const rated = room.reviews.filter((review) => review?.rating != null).length || rating.count;
        ratedReviews += rated;
        totalRatingValue += rating.average * rated;
        ratingBuckets[Math.min(Math.max(Math.round(rating.average * 2) - 1, 0), 9)] += 1;
      }
    }
    if (room.time_left_minutes != null) timed.push(room);
  }

  const wins = byStatus.escaped + byStatus.completed;
  const years = Object.keys(yearData).sort();
  const point = (room) =>
    room && { minutes: Number(room.time_left_minutes.toFixed(2)), id: room.id, game: room.game, date: room.date };
  const best = timed.reduce((top, room) => (!top || room.time_left_minutes > top.time_left_minutes ? room : top), null);
  const worst = timed.reduce(
    (low, room) => (!low || room.time_left_minutes < low.time_left_minutes ? room : low),
    null
  );
  const average = timed.length ? timed.reduce((sum, room) => sum + room.time_left_minutes, 0) / timed.length : null;

  return {
    rooms: played.length,
    by_status: byStatus,
    wins,
    win_rate_percent: percent(wins, wins + byStatus.try_again),
    first_date: played[0]?.date ?? null,
    latest_date: played.at(-1)?.date ?? null,
    years_active: years.length,
    by_year: years.map((year) => {
      const { escaped, completed, try_again: tryAgain } = yearData[year];
      const decided = escaped + completed + tryAgain;
      return {
        year: Number(year),
        rooms: decided,
        escaped,
        completed,
        try_again: tryAgain,
        win_rate_percent: decided > 0 ? Math.round(((escaped + completed) / decided) * 100) : null
      };
    }),
    by_month: MONTHS.map((month, index) => ({ month, rooms: monthly[index] })),
    time_left: {
      timed_rooms: timed.length,
      best: point(best),
      worst: point(worst),
      average_minutes: average === null ? null : Number(average.toFixed(2))
    },
    streaks: { longest_win_streak: longestWinStreak, current_win_streak: currentWinStreak },
    players: {
      count: players.size,
      by_rooms: sortCounts(playerCounts, 'player').map((entry) => {
        const won = playerWins[entry.player] || 0;
        return { ...entry, wins: won, win_rate_percent: percent(won, entry.rooms) };
      })
    },
    team_size: {
      average: playerCountSamples > 0 ? Number((totalPlayerCount / playerCountSamples).toFixed(1)) : null,
      by_size: sortCounts(teamSizeCounts, 'size')
    },
    themes: { count: themes.size, by_rooms: sortCounts(themeCounts, 'theme') },
    awards: { count: awards.size, rooms_with_awards: roomsWithAwards, by_rooms: sortCounts(awardCounts, 'award') },
    ratings: {
      rated_rooms: ratedRoomCount,
      reviews: totalRatings,
      average: ratedReviews > 0 ? Number((totalRatingValue / ratedReviews).toFixed(1)) : null,
      best_thing_votes: favoriteVoteCount,
      distribution: ratingBuckets.map((rooms, index) => ({ rating: ((index + 1) / 2).toFixed(1), rooms }))
    },
    places: {
      countries: countries.size,
      regions: regions.size,
      by_country: sortCounts(countryCounts, 'country'),
      us_states: sortCounts(stateCounts, 'state')
    },
    companies: {
      count: companies.size,
      by_rooms: sortCounts(companyCounts, 'company').map((entry) => {
        const won = companyWins[entry.company] || 0;
        return { ...entry, wins: won, win_rate_percent: percent(won, entry.rooms) };
      })
    },
    trips: { count: trips.size, rooms_with_trips: roomsWithTrips },
    lists: { count: lists.size, rooms_with_lists: roomsWithLists }
  };
}

const STATS_NOTE =
  "Computed as escape.thingelstad.com/stats/ computes it, over the rooms counted here. win_rate_percent is (Escaped + Completed) / (Escaped + Completed + Try again), rounded to a whole percent. Streaks run in date order over these rooms. The ratings average weighs each room by its review count. A player's or a company's win rate is its wins over its rooms. The site's charts show the top 10 players and themes and the top 15 awards; these lists are whole.";

// ── Running a call ───────────────────────────────────────────────────────

const NEXT = {
  bad_request: "Check the arguments against this tool's input schema and call it again.",
  not_found: 'Find the room with escape_rooms and pass the id it returns.',
  upstream_error: 'Nothing was counted against your allowance; try again shortly, or answer from the archive tools.'
};

function failure(outcome, error, code, serverVersion, extra = {}) {
  const payload = { error, code, next: NEXT[code], ...extra, server_version: serverVersion };
  return { outcome, isError: true, text: JSON.stringify(payload), truncated: false };
}

/**
 * Runs one escape tool: { outcome, isError, text, structured?, truncated }.
 * outcome is ok, invalid_arguments, unavailable (both refunded) or tool_error.
 */
export async function runEscapeTool(
  name,
  rawArgs,
  { fetchImpl = fetch, deadline = Infinity, serverVersion, now } = {}
) {
  const { args, problems } = readArguments(name, rawArgs ?? {});
  if (problems.length) {
    return failure(
      'invalid_arguments',
      `Invalid arguments for ${name}: ${problems.join('; ')}.`,
      'bad_request',
      serverVersion,
      {
        accepted_arguments: Object.keys(DECLARED.get(name).inputSchema.properties)
      }
    );
  }
  let key = null;
  if (name === 'escape_room') {
    key = roomKey(args.id);
    if (!key) {
      const number = /^#?\d+$/.test(args.id);
      return failure(
        'invalid_arguments',
        number
          ? `"${args.id}" is a room number, and room numbers are not ids: they shift when an earlier room is added. Find the room with escape_rooms and pass its id (escape-<date>/<slug>).`
          : `"${args.id.slice(0, 120)}" is not a room id: pass the id escape_rooms returns (escape-2026-08-18/zone-51) or the room's page address (https://escape.thingelstad.com/room/2026-08-18/zone-51/).`,
        'bad_request',
        serverVersion
      );
    }
  }
  let index;
  try {
    index = await loadEscape({ fetchImpl, deadline, ...(now ? { now } : {}) });
  } catch (error) {
    if (!(error instanceof EscapeUnavailable)) throw error;
    return failure(
      'unavailable',
      `Escaping Things could not be read: ${error.message}.`,
      'upstream_error',
      serverVersion
    );
  }

  let payload;
  if (name === 'escape_rooms') {
    payload = findRooms(index, args, serverVersion);
  } else if (name === 'escape_room') {
    const room = index.byId.get(key);
    if (!room) {
      return failure(
        'tool_error',
        `No played room has the id ${key}. Rooms are played rooms only, and an id is the date and name in the room's page address.`,
        'not_found',
        serverVersion
      );
    }
    payload = { applied: { id: args.id }, room: wholeRoom(room) };
    if (room.blog_url && archivePost(room.blog_url)) {
      payload.hint =
        "blog_url is Jamie's post about this room, and the archive holds it: get_source with id set to blog_url reads it.";
    }
    payload.server_version = serverVersion;
  } else {
    const rooms = index.rooms.filter(matcher(args));
    const notes = rooms.length ? [STATS_NOTE] : [...unknownValues(index, args), 'No room matches these filters.'];
    payload = {
      applied: { ...args },
      ...computeStats(rooms),
      stats_page: ESCAPE_STATS_URL,
      note: notes.join(' '),
      server_version: serverVersion
    };
  }
  const textOut = JSON.stringify(payload);
  return { outcome: 'ok', isError: false, text: textOut, structured: payload, truncated: Boolean(payload.truncated) };
}
