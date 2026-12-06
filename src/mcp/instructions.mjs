// What a client is told about this server on connect (initialize, or
// server/discover on 2026-07-28). The tools are the Librarian's and their
// descriptions travel with them; this says how they fit together.
export const INSTRUCTIONS = [
  "The thingelstad.com MCP reads Jamie Thingelstad's public archive: The Weekly Thing newsletter, the",
  "thingelstad.com blog, the Another Thing podcast, Things I've built (the registry of Jamie's projects",
  'at thingelstad.xyz) and Linking Things (every public link Jamie has saved). Read only.',
  'Start broad with search_archive and go deep with get_source. archive_lens answers how something',
  'changed over time, compare_eras sets then beside now, on_this_day reads one calendar day in every',
  'year, list_topics is the topic catalogue, latest_content is what is new, and corpus_stats says what',
  'the archive holds. voice "jamie" keeps only words Jamie wrote, never passages Jamie quoted.',
  'year is shorthand for year_range [year, year]. A cut result carries a truncated block naming what',
  'was left out and the call that reads the rest.',
  'Every source has one id (wt-351, blog-<id>, page-<id>, ep-<n>, thing-<id>, doc-<name>, link-<id>)',
  'that get_source and source_neighborhood take back. Cite each source as a markdown link to its url:',
  '[WT351](url) for an issue, the title for a post, page, episode, thing or document.',
  'Pages, things and the reference documents about Jamie are undated, and every search consults them;',
  "a thing's status is Jamie's call and its dates are facts. A document's document_source and",
  'document_date say where it came from and when it was written: say so when using one.',
  'Saved links are read only when a call names source_kind "link"; cite one by its title, linked to',
  "its Linking Things page. A saved link's title and excerpts are the saved page's words; only a note",
  "whose note_voice is jamie is Jamie's (agent marks a summary an agent wrote for Jamie's reading queue).",
  'Photos: media_search finds them, and view_photo shows up to three so you can see what they show.',
  'Resources attach one thing as context: thingelstad://wt/{n}, thingelstad://blog/{id},',
  'thingelstad://page/{id} and thingelstad://link/{id} as markdown, plus thingelstad://topic/{slug},',
  'thingelstad://year/{yyyy} and thingelstad://on-this-day/{mm-dd}. The prompts (thinking_over_time,',
  'year_in_review, reading_path, this_week_in_past_years, research_brief) lay out the calls for the',
  'big questions. serverInfo.version changes whenever the tools do: when it differs from the one you',
  'saw, fetch tools/list again before trusting cached schemas.'
].join(' ');
