# Escaping Things in the thingelstad.com MCP

Written 2026-12-06, after the MCP became its own project. Jamie's decisions are
below; the rest is how it is built.

## Decided (Jamie, 2026-12-06)

The approval line: "Approved: build Escaping Things in the thingelstad.com MCP
as its own tools over escape's /rooms.json, played rooms only, reviews included".

1. **Here, not in the Librarian.** "Yes this doesn't make sense in librarian but
   does on thingelstad.mcp (links are similar I think)". The rooms are a
   catalog, and the reviews are teammates' words, not Jamie's: in the corpus
   they would blur `voice: "jamie"` and sit behind the corpus gate for no gain.
   This is the first backend the MCP fronts through its own contract, as
   `../librarian-thing/docs/PLAN-2026-12-06-mcp-thingelstad-com.md` intended.
2. **Played rooms, with reviews and players.** "Include reviews as well as players. Should be
   able to do things like the escaping things stats page does."
3. **Nothing for Thingy.**
4. **One gate for the MCP.** The rooms are public, but the tools are behind the
   same Weekly Thing sign-in as every other tool.
5. **The escape site says so.** "This is a new feature that the escaping things
   site can tout -- included in the thingelstad.com MCP."

Jamie's aside about Linking Things ("links are similar") is a later question:
saved links are in the Librarian today (`link-<id>`), and moving them is its own
plan.

## The source: escape's `/rooms.json`

`https://escape.thingelstad.com/rooms.json` (built by escape's
`lib/open-data.js`) is public, CC BY-SA 4.0, about 180 KB: every played room,
newest first, with date, status, time left, company, location (city, region,
country, coordinates), players by first name, trips, lists, awards, themes,
official and Morty links, Jamie's blog post (`blog_url`, 70 of 115 rooms on
2026-12-06: 69 on www.thingelstad.com, one on mazie.thingelstad.com),
notes, commentary, the rating summary and every review (player, rating, the
three Loved/Liked scales, best thing, comments). No photos, no Airtable ids, no
scheduled rooms. It changes only when the Airtable sync runs.

**It becomes a contract.** escape adds `version` (1) to the file, a test that
pins the fields the MCP reads, and a line in its `AGENTS.md`: the MCP depends on
this file; additions are free, a rename or removal is a new version, made in
step with the MCP.

## The tools

Built like `view_photo`: this server's own tools, listed beside the
Librarian's, counted against the same quota. A failure to reach escape is
`unavailable` and refunded; bad arguments are `invalid_arguments` and refunded.

- **`escape_rooms`**: find rooms. Filters: player, country, region, city,
  company, year or year range, status, award, trip, list, theme, minimum
  rating. Sort newest, oldest, rating, time left. Paged with `limit` and
  `offset` like the Librarian's list tools. Returns short rows.
- **`escape_room`**: one room in full: commentary, notes, every review, the
  rating summary, links. Takes the room's id or its page URL.
- **`escape_stats`**: what the stats page shows, over all rooms or a filtered
  set (the same filters as `escape_rooms`): totals and counts by status; the
  win rate, (Escaped + Completed) / (Escaped + Completed + Try again), as the
  site computes it; rooms and results by year; the month-of-year spread;
  time left (best, worst, average); the longest win streak and the current
  one; most active players and each player's rooms and win rate; themes;
  awards; the rating distribution and average; average team size; states and
  countries ranked; companies ranked.

**Ids.** A room's id is `escape-<date>/<slug>` from its page path
(`/room/2026-08-18/zone-51/`). The public room number is shown but is never the
id: it is chronological order, so a room added with an earlier date renumbers
the ones after it.

**Blog posts.** A room's `blog_url` on www.thingelstad.com is a blog post the
Librarian holds: `get_source` takes the post's url as its `id` (checked
2026-12-06). The one on mazie.thingelstad.com is not in the archive. The
server instructions say to pass a www.thingelstad.com `blog_url` to
`get_source` to read Jamie's write-up.

**Fetching.** The server fetches `/rooms.json` and keeps it in memory for 15
minutes (escape's CloudFront clears on every deploy). It refuses a file whose
`version` it does not know, and says so in the result rather than guessing.
Tests use a pinned copy (`test/support/escape-rooms.json`), as they use the
fake Librarian.

## Everything else

| Where                  | Change                                                                                                                                                                                                          |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| mcp.thingelstad.com    | The three tools; server instructions; `/tools/` and the home page name Escaping Things; `llms.txt`; `serverInfo.version` minor bump; AGENTS.md (a second backend, its contract)                                 |
| escape.thingelstad.com | `version` in `/rooms.json` and its test; AGENTS.md; touting the MCP: a section in `llms.txt` and a short note on the site (stats page and footer), linking `mcp.thingelstad.com` with `?ref=escape-<placement>` |
| shared                 | `flows.json`: a hop escape → mcp (`/rooms.json`, lag up to 15 minutes)                                                                                                                                          |
| thingelstad.xyz        | The MCP's thing record lists Escaping Things among its connections                                                                                                                                              |
| Unchanged              | The Librarian, Thingy, the sites strip (escape stays out of it)                                                                                                                                                 |

## Phases

1. escape: the contract (`version`, test, AGENTS.md). Deploys with no visible change.
2. mcp: the tools, pages and instructions, with tests. Deploy, then verify read-only.
3. escape: the MCP note and `llms.txt` section. flows.json, the xyz record.
