// Resources: one thing from the archive, attached as context without a tool
// round trip. Every read goes through the Librarian's own tools (tools/v1),
// so a resource and a tool call always agree; each read is one call of the
// reader's quota, however many pages it takes.
//
//   thingelstad://wt/{n}              a Weekly Thing issue, markdown
//   thingelstad://blog/{id}           a blog post by its micro.blog id, markdown
//   thingelstad://page/{id}           a thingelstad.com page, markdown
//   thingelstad://link/{id}           a link saved on Linking Things, markdown
//   thingelstad://topic/{slug}        a topic's card and its timeline
//   thingelstad://year/{yyyy}         what the archive holds for a year
//   thingelstad://on-this-day/{mm-dd} one calendar day in every year
//
// resources/list offers the newest issues. A stateless server cannot notify,
// so neither listChanged nor subscribe is declared.
import { URI_SCHEME } from '../config.mjs';

const WEEKLY = 'https://weekly.thingelstad.com';

export const RESOURCE_TEMPLATES = [
  {
    uriTemplate: `${URI_SCHEME}://wt/{n}`,
    name: 'weekly-thing-issue',
    title: 'Weekly Thing issue',
    description: `One Weekly Thing issue as markdown, e.g. ${URI_SCHEME}://wt/351.`,
    mimeType: 'text/markdown'
  },
  {
    uriTemplate: `${URI_SCHEME}://blog/{id}`,
    name: 'blog-post',
    title: 'Blog post',
    description: `One thingelstad.com blog post by its micro.blog id (the number in blog-<id>), e.g. ${URI_SCHEME}://blog/6034145.`,
    mimeType: 'text/markdown'
  },
  {
    uriTemplate: `${URI_SCHEME}://page/{id}`,
    name: 'page',
    title: 'Page',
    description: `One thingelstad.com page (About, a list, a collection, an Open Loop episode) by the number in page-<id>, e.g. ${URI_SCHEME}://page/57851.`,
    mimeType: 'text/markdown'
  },
  {
    uriTemplate: `${URI_SCHEME}://link/{id}`,
    name: 'saved-link',
    title: 'Saved link',
    description: `One link Jamie saved on Linking Things by the 12 characters in link-<id>, e.g. ${URI_SCHEME}://link/734afb8ff14f: the page, the day it was saved, its tags, the issues that shared it and its note.`,
    mimeType: 'text/markdown'
  },
  {
    uriTemplate: `${URI_SCHEME}://topic/{slug}`,
    name: 'topic',
    title: 'Topic',
    description: `A topic by the slug of its page or cluster (${URI_SCHEME}://topic/apple, ${URI_SCHEME}://topic/ai-and-agents): its catalogue card and its timeline.`,
    mimeType: 'application/json'
  },
  {
    uriTemplate: `${URI_SCHEME}://year/{yyyy}`,
    name: 'year',
    title: 'A year of the archive',
    description: "What the archive holds for one year: counts by source, the year's distinctive terms and domains.",
    mimeType: 'application/json'
  },
  {
    uriTemplate: `${URI_SCHEME}://on-this-day/{mm-dd}`,
    name: 'on-this-day',
    title: 'On this day',
    description: `What Jamie published on one calendar day in every year, this one included, e.g. ${URI_SCHEME}://on-this-day/09-29.`,
    mimeType: 'application/json'
  }
];

const PATTERNS = {
  wt: /^(\d{1,4}(?:-[a-z]+)?)$/,
  blog: /^(\d{1,12})$/,
  page: /^(\d{1,12})$/,
  link: /^([0-9a-f]{12})$/,
  topic: /^([a-z0-9]+(?:-[a-z0-9]+)*)$/,
  year: /^((?:19|20)\d{2})$/,
  'on-this-day': /^((?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))$/
};

/** MM-DD or YYYY-MM-DD that falls on the calendar (02-29 counts without a year). */
export function isCalendarDate(value) {
  const match = /^(?:(\d{4})-)?(\d{2})-(\d{2})$/.exec(String(value ?? ''));
  if (!match) return false;
  const year = match[1] ? Number(match[1]) : 2024;
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** A URI this server serves, as { uri, kind, value }, or null. */
export function parseResourceUri(uri) {
  const match = String(uri || '').match(new RegExp(`^${URI_SCHEME}://([a-z-]+)/([^/?#]+)/?$`));
  if (!match || !Object.hasOwn(PATTERNS, match[1])) return null;
  let decoded;
  try {
    decoded = decodeURIComponent(match[2]).toLowerCase();
  } catch {
    return null;
  }
  const value = decoded.match(PATTERNS[match[1]]);
  if (!value) return null;
  if (match[1] === 'on-this-day' && !isCalendarDate(value[1])) return null;
  return { uri: String(uri), kind: match[1], value: value[1] };
}

export function topicSlug(name) {
  return String(name)
    .toLowerCase()
    .replace(/['‘’]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function clock(seconds) {
  const whole = Math.round(seconds);
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  const two = (value) => String(value).padStart(2, '0');
  return h ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`;
}

function absolute(url) {
  if (!url) return '';
  const value = String(url);
  return value.startsWith('/') ? `${WEEKLY}${value}` : value;
}

/** One source (get_source's source) as a markdown document. */
export function sourceMarkdown(source, { cut = false, nextOffset = 0 } = {}) {
  const saved = source.source_kind === 'link';
  const shared = Array.isArray(source.shared_in_issues) ? source.shared_in_issues : [];
  const seconds = Number(source.audio_duration_seconds);
  const chapters = Array.isArray(source.audio_chapters) ? source.audio_chapters.length : 0;
  const listen = source.audio_url
    ? [Number.isFinite(seconds) && seconds > 0 ? clock(seconds) : '', chapters ? `${chapters} chapters` : ''].filter(
        Boolean
      )
    : null;
  const facts = [
    source.id && `- id: ${source.id}`,
    source.publish_date && `- ${saved ? 'Saved' : 'Published'}: ${String(source.publish_date).slice(0, 10)}`,
    source.url && `- URL: ${absolute(source.url)}`,
    saved && source.link_url && `- Saved page: ${source.link_url}`,
    saved && shared.length && `- Shared in: ${shared.map((number) => `WT${number}`).join(', ')}`,
    listen && `- Listen: ${source.audio_url}${listen.length ? ` (${listen.join(', ')})` : ''}`
  ].filter(Boolean);
  const skim = String(source.description || source.abstract || '').trim();
  const note = cut
    ? `\n\n_Cut to fit. get_source with id ${source.id}${nextOffset ? ` and offset ${nextOffset}` : ''} reads the rest._`
    : '';
  return [
    `# ${source.subject || source.title || source.id || 'Untitled'}`,
    facts.join('\n'),
    skim && `> ${skim}`,
    `${String(source.body || '').trim()}${note}`
  ]
    .filter(Boolean)
    .join('\n\n');
}

/**
 * A URI that names nothing. outcome is the Librarian's (tool_error,
 * invalid_arguments) when a call said so, so the quota treats the read as it
 * treats the same tools/call.
 */
export class ResourceNotFound extends Error {
  constructor(message, outcome = 'not_found') {
    super(message);
    this.outcome = outcome;
  }
}

function payloadOf(reply) {
  if (reply?.structured && typeof reply.structured === 'object') return reply.structured;
  try {
    return JSON.parse(reply?.text || 'null') || {};
  } catch {
    return {};
  }
}

const MAX_PAGES = 8;

async function readSource(resource, id, call) {
  const reply = await call('get_source', { id, format: 'text' });
  let payload = payloadOf(reply);
  if (reply.is_error || !payload.source) {
    throw new ResourceNotFound(`Nothing at ${resource.uri}.`, reply.is_error ? reply.outcome : 'not_found');
  }
  const source = { ...payload.source };
  let body = String(source.body || '');
  for (let page = 1; page < MAX_PAGES; page += 1) {
    const offset = Number(payload.truncated?.next_offset) || 0;
    const bodyCut = (payload.truncated?.clipped || []).includes('source.body');
    if (!offset || bodyCut) break;
    // A continuation that fails leaves payload at the last page read, so
    // its truncated block still says where the unread part starts.
    const nextReply = await call('get_source', { id, format: 'text', offset });
    const nextPayload = payloadOf(nextReply);
    if (nextReply.is_error || !nextPayload.source) break;
    payload = nextPayload;
    body += String(payload.source.body || '');
  }
  source.body = body;
  const truncated = payload.truncated || {};
  const cut = Boolean(truncated.next_offset) || (truncated.clipped || []).includes('source.body');
  return {
    uri: resource.uri,
    mimeType: 'text/markdown',
    text: sourceMarkdown(source, { cut, nextOffset: Number(truncated.next_offset) || 0 })
  };
}

// A resource is one fixed page and takes no offset, so a cut result's hint
// names the tool call that reads the rest.
function fixedPage(payload, name, input) {
  if (payload.truncated) {
    const kept = { ...payload.truncated };
    delete kept.next_offset;
    payload.truncated = {
      ...kept,
      hint: `This resource is one fixed page. For the rest, call ${name} with ${JSON.stringify(input)} and follow its truncated hint.`
    };
  }
  return JSON.stringify(payload);
}

async function readTool(resource, name, input, call, extra = {}) {
  const reply = await call(name, input);
  if (reply.is_error) throw new ResourceNotFound(`Nothing at ${resource.uri}.`, reply.outcome);
  return {
    uri: resource.uri,
    mimeType: 'application/json',
    text: fixedPage({ ...extra, ...payloadOf(reply) }, name, input)
  };
}

/**
 * resources/read. call(name, args) runs one Librarian tool and resolves its
 * tools/v1 reply. Throws ResourceNotFound when the URI names nothing.
 */
export async function readResource(resource, call) {
  switch (resource.kind) {
    case 'wt':
      return readSource(resource, `wt-${resource.value.replace(/^0+(?=\d)/, '')}`, call);
    case 'blog':
    case 'page':
    case 'link':
      return readSource(resource, `${resource.kind}-${resource.value}`, call);
    case 'year': {
      const year = Number(resource.value);
      return readTool(resource, 'corpus_stats', { year_range: [year, year] }, call);
    }
    case 'on-this-day':
      return readTool(resource, 'on_this_day', { date: resource.value }, call);
    case 'topic': {
      const catalogue = payloadOf(
        await call('list_topics', { query: resource.value.replaceAll('-', ' '), limit: 100 })
      );
      const cards = [
        ...(catalogue.clusters || []).map((card) => ({ kind: 'cluster', ...card })),
        ...(catalogue.topics || []).map((card) => ({ kind: 'topic', ...card }))
      ];
      const card = cards.find(
        (entry) =>
          String(entry.url || '').endsWith(`/topics/${resource.value}/`) ||
          topicSlug(entry.name || '') === resource.value
      );
      if (!card) throw new ResourceNotFound(`No topic at ${resource.uri}; list_topics names them.`);
      return readTool(resource, 'archive_lens', { topic: card.name, limit: 12 }, call, { topic_card: card });
    }
    default:
      throw new ResourceNotFound(`Nothing at ${resource.uri}.`);
  }
}

/**
 * resources/list: the newest Weekly Thing issues, or null when the archive
 * answered with an error, so the caller keeps no empty list in its place.
 */
export async function listResources(call) {
  const reply = await call('latest_content', { source_kind: 'weekly_thing', limit: 12 });
  const latest = payloadOf(reply);
  if (reply?.is_error || !Array.isArray(latest.results)) return null;
  return latest.results
    .filter((item) => item.issue_number)
    .map((issue) => ({
      uri: `${URI_SCHEME}://wt/${issue.issue_number}`,
      name: `WT${issue.issue_number}`,
      title: String(issue.subject || `WT${issue.issue_number}`),
      ...(issue.description ? { description: String(issue.description) } : {}),
      mimeType: 'text/markdown'
    }));
}
