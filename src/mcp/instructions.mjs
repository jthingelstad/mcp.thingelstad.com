// What a client is told about this server on connect (initialize, or
// server/discover on 2026-07-28). Most tools are the Librarian's and their
// descriptions travel with them; view_photo and the Escaping Things tools
// are this server's own. This says how they fit together.
//
// Claude's clients keep the first 2,048 characters and drop the rest without
// a word (seen 2026-12: the text ended mid-sentence at view_photo, losing
// Escaping Things, the resources and the version rule). So this holds only
// what no tool description says: which tool does what, the resource
// addresses and the prompts' names are in tools/list, resources/templates/list
// and prompts/list. A test holds the length.
export const INSTRUCTIONS_MAX = 2048;
export const INSTRUCTIONS = [
  "The thingelstad.com MCP reads Jamie Thingelstad's public archive: The Weekly Thing newsletter, the",
  "thingelstad.com blog, the Another Thing podcast, Things I've built (Jamie's projects), Linking",
  "Things (every public link Jamie has saved) and Escaping Things (the escape rooms Jamie's family",
  'has played). Read only.',
  'Start with search_archive; go deep with get_source. voice "jamie" keeps only words Jamie',
  "wrote, never passages Jamie quoted. A cut result's truncated block names the call that reads the",
  'rest.',
  'Every source has one id (wt-351, blog-<id>, page-<id>, ep-<n>, thing-<id>, doc-<name>, link-<id>)',
  'that get_source and source_neighborhood take back. Cite a source as a markdown link to its url:',
  '[WT351](url) for an issue, the title for anything else.',
  'Pages, things and the reference documents about Jamie are undated. A search with no source_kind',
  'mixes them in; with source_kind weekly_thing, blog or podcast they come back apart, in reference.',
  "A thing's status is Jamie's call and its dates are facts. When using a document, say its",
  'document_source and document_date: where it came from and when.',
  'Saved links are read only when a call names source_kind "link"; cite one by title, linked to',
  "its Linking Things page. A saved link's title and excerpts are the saved page's words; only a note",
  "whose note_voice is jamie is Jamie's (agent marks an agent's summary).",
  'Photos: media_search reads alt text (authoritative), or a vision description where there is',
  'none; view_photo shows up to three.',
  "Escaping Things: a room's id is escape-<date>/<slug>; its number is not an id. The reviews are each",
  "player's own words, not Jamie's: say whose they are. A room's blog_url on www.thingelstad.com is",
  "Jamie's post about it: pass it to get_source as id. Cite a room by game name, linked to its url.",
  'Resources (thingelstad://wt/{n} and the rest in resources/templates/list) attach one thing as',
  'context; prompts lay out the big questions. serverInfo.version changes whenever',
  'the tools do: when it differs from the one you saw, fetch tools/list again.'
].join(' ');
