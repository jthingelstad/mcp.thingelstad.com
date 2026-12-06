// The prompts: each big question this archive answers well, with the calls
// that answer it. They instruct the calling model, name Jamie (never "I"),
// and never speak as Jamie.
import { isCalendarDate } from './resources.mjs';

const CITE =
  'Cite each source as a markdown link to its url: [WT351](url) for a Weekly Thing issue, the title for a blog post, page or podcast episode.';

const PROMPTS = [
  {
    name: 'thinking_over_time',
    title: "How Jamie's thinking changed",
    description: "How Jamie's own view of a topic moved across the years, in Jamie's words, with dated citations.",
    arguments: [
      { name: 'topic', description: 'A topic, person or product, e.g. "RSS" or "Mastodon".', required: true }
    ],
    text: ({ topic }) => [
      `Trace how Jamie Thingelstad's thinking about "${topic}" changed over time, with the thingelstad.com MCP tools.`,
      '',
      `1. archive_lens with topic "${topic}", operation "by_year" and voice "jamie": the years Jamie wrote about it, in Jamie's own words, and how much.`,
      '2. Choose three to five turning points (the first mention, the busiest years, any year the view shifts, the latest mention) and read each with get_source.',
      `3. compare_eras on "${topic}" with an early span as year_a and a recent one as year_b, voice "jamie", to set the two views side by side.`,
      "4. Write a short, dated account of the change. Quote only Jamie's own words, and say so when a passage is a link Jamie shared rather than Jamie's opinion.",
      '',
      `${CITE} When the archive holds little, say that plainly instead of stretching it.`
    ]
  },
  {
    name: 'year_in_review',
    title: 'A year in review',
    description:
      'One year of the archive: what Jamie published, the themes, what Jamie was into and the links that mattered.',
    arguments: [{ name: 'year', description: 'A four-digit year, e.g. "2021".', required: true }],
    check: ({ year }) => (/^(19|20)\d{2}$/.test(year) ? '' : 'year must be a four-digit year'),
    text: ({ year }) => [
      `Review ${year} in Jamie Thingelstad's archive with the thingelstad.com MCP tools.`,
      '',
      `1. corpus_stats with year_range [${year}, ${year}]: how much came out where, and the year's distinctive terms and domains.`,
      `2. list_content with year_range [${year}, ${year}], once with source_kind "weekly_thing" for the issues and once with "blog" for the posts.`,
      `3. currently_history for ${year}: what Jamie was reading, watching, playing and building.`,
      `4. top_references for ${year}: the sites Jamie linked to most.`,
      `5. media_search with year ${year} and no query for the year's photos, newest first; view_photo before describing any.`,
      "6. Read two or three of the year's defining issues or posts with get_source.",
      '',
      `Then write the review: the themes, the moments, what Jamie was into and the links that mattered. ${CITE}`
    ]
  },
  {
    name: 'reading_path',
    title: 'A reading path',
    description: 'An ordered reading list through one theme, saying why each piece comes where it does.',
    arguments: [
      { name: 'theme', description: 'The theme, e.g. "personal knowledge management".', required: true },
      { name: 'length', description: 'How many pieces, 3 to 12 (6 if not given).', required: false }
    ],
    check: ({ length }) =>
      !length || (/^\d+$/.test(length) && Number(length) >= 3 && Number(length) <= 12)
        ? ''
        : 'length must be a whole number from 3 to 12',
    text: ({ theme, length }) => [
      `Build a reading path of ${length || 6} pieces through "${theme}" in Jamie Thingelstad's archive, in the order a newcomer should read them.`,
      '',
      `1. archive_lens with topic "${theme}" and operation "reading_path".`,
      `2. When the path is thin, add candidates from archive_gems with theme "${theme}" or search_archive for "${theme}".`,
      "3. Choose from each candidate's skim (its description or abstract) and open the strongest with get_source.",
      '4. Give the path as a numbered list: the title as a markdown link to its url, its date, and one sentence on why it comes there. Mix issues, posts and episodes where the archive has them.'
    ]
  },
  {
    name: 'this_week_in_past_years',
    title: 'This week in past years',
    description: 'What Jamie published around this date in earlier years: on this day, a week wide.',
    arguments: [
      { name: 'date', description: 'MM-DD or YYYY-MM-DD (today in America/Chicago if not given).', required: false }
    ],
    check: ({ date }) => (!date || isCalendarDate(date) ? '' : 'date must be a calendar day as MM-DD or YYYY-MM-DD'),
    text: ({ date }) => [
      `Show what Jamie Thingelstad published this week in earlier years${date ? `, around ${date}` : ''}, with the thingelstad.com MCP tools.`,
      '',
      `1. on_this_day with ${date ? `date "${date}" and ` : ''}window_days 3.`,
      '2. For each year that has something, choose the one or two most interesting items, and read one with get_source when its excerpt is not enough.',
      '3. An item with a photo can be shown with view_photo; embed a chosen photo as [![alt](image_url)](source_url).',
      '4. Newest year first: the year, how many years ago it was, and each item as a markdown link to its url with a line on what it was.'
    ]
  },
  {
    name: 'research_brief',
    title: 'Research brief',
    description: 'A brief on a person, product, company or project, from what the archive holds about it.',
    arguments: [{ name: 'subject', description: 'The subject, e.g. "Obsidian" or "Ben Thompson".', required: true }],
    text: ({ subject }) => [
      `Write a research brief on "${subject}" from Jamie Thingelstad's archive, with the thingelstad.com MCP tools.`,
      '',
      `1. archive_lens with topic "${subject}" and operation "first_last": when and where it first and last appears.`,
      `2. archive_lens with topic "${subject}", operation "timeline" and voice "jamie": what Jamie said about it, apart from what Jamie linked.`,
      `3. find_links with topic "${subject}" (or domain, when it has a website): the links Jamie shared about it.`,
      `4. quote_search for "${subject}" when a point rests on an exact mention.`,
      '5. Read the two or three most substantial sources with get_source.',
      '',
      `Then write the brief: what ${subject} is according to the archive (not general knowledge), when and how Jamie came to it, Jamie's view in Jamie's own words, the best links shared, and what is still open. ${CITE}`
    ]
  }
];

export function listPrompts() {
  return PROMPTS.map(({ name, title, description, arguments: args }) => ({
    name,
    title,
    description,
    arguments: args
  }));
}

export class PromptArgumentError extends Error {}

/** prompts/get: the expanded prompt, null for an unknown name, or a PromptArgumentError. */
export function getPrompt(name, rawArgs) {
  const prompt = PROMPTS.find((entry) => entry.name === name);
  if (!prompt) return null;
  const given = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};
  const unknown = Object.keys(given).find((key) => !prompt.arguments.some((argument) => argument.name === key));
  if (unknown) throw new PromptArgumentError(`Unknown argument "${unknown}".`);
  const args = {};
  for (const argument of prompt.arguments) {
    const value = String(given[argument.name] ?? '')
      .trim()
      .slice(0, 200);
    if (argument.required && !value) throw new PromptArgumentError(`${argument.name} is required.`);
    if (value) args[argument.name] = value;
  }
  const problem = prompt.check?.(args) || '';
  if (problem) throw new PromptArgumentError(`${problem.charAt(0).toUpperCase()}${problem.slice(1)}.`);
  return {
    description: prompt.description,
    messages: [{ role: 'user', content: { type: 'text', text: prompt.text(args).join('\n') } }]
  };
}
