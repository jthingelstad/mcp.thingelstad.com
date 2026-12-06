// A stand-in for the Librarian's tools/v1: two tools, one retired name, and
// the same reply shapes, so the server and the pages run with no AWS.
import { LibrarianRejected, LibrarianUnavailable } from '../../src/librarian.mjs';

const TOOLS = [
  {
    name: 'search_archive',
    title: 'Search the archive',
    description: 'Searches the archive.',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string' }, limit: { type: 'integer' } },
      required: ['query'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: true }
  },
  {
    name: 'get_source',
    title: 'Read one source',
    description: 'Reads one source.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, format: { type: 'string' }, offset: { type: 'integer' } },
      required: ['id'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: true }
  },
  {
    name: 'fetch_page',
    title: 'Fetch a page',
    description: 'Fetches a page from the open web.',
    inputSchema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
    annotations: { readOnlyHint: true, openWorldHint: true }
  }
];

export function fakeLibrarian({ down = false } = {}) {
  const calls = [];
  const librarian = {
    calls,
    down,
    async list() {
      if (librarian.down) throw new LibrarianUnavailable('down');
      return {
        contract: 'tools/v1',
        tools: TOOLS,
        retired_tools: { web_search: 'web_search was retired: the archive is about the archive.' },
        fingerprint: 'abcdef0123456789',
        librarian_version: '9.9.9+tools.test'
      };
    },
    async call(name, args, options) {
      if (librarian.down) throw new LibrarianUnavailable('down');
      if (librarian.rejects) throw new LibrarianRejected('status_400_bad_request');
      calls.push({ name, args, options });
      if (!TOOLS.some((tool) => tool.name === name)) return { unknown: true };
      if (name === 'search_archive') {
        if (typeof args.query !== 'string') {
          return { outcome: 'invalid_arguments', is_error: true, truncated: false, text: 'query is required.' };
        }
        return {
          outcome: 'ok',
          is_error: false,
          truncated: false,
          text: `Results for ${args.query}`,
          structured: { results: [{ id: 'wt-351', title: 'WT351' }] }
        };
      }
      if (name === 'get_source') {
        if (args.id === 'wt-404') {
          return { outcome: 'tool_error', is_error: true, truncated: false, text: 'No source wt-404.' };
        }
        // The live reply's shape (probed 2026-12-06): { applied, source, server_version, truncated }.
        const payload = {
          applied: { id: args.id },
          source: {
            id: args.id,
            source_kind: 'weekly_thing',
            subject: `Source ${args.id}`,
            publish_date: '2026-11-29T12:00:00Z',
            date: '2026-11-29',
            url: `https://weekly.thingelstad.com/archive/${args.id.replace(/^wt-/, '')}/`,
            description: `What ${args.id} is about.`,
            body: `The body of ${args.id}.`
          },
          server_version: '0.0.0-test',
          truncated: false
        };
        return { outcome: 'ok', is_error: false, truncated: false, text: JSON.stringify(payload), structured: payload };
      }
      return { outcome: 'ok', is_error: false, truncated: false, text: 'ok' };
    }
  };
  return librarian;
}
