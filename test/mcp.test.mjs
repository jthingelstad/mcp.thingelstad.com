import test from 'node:test';
import assert from 'node:assert/strict';
import { connect, makeClient, makeDeps, rpc } from './support/harness.mjs';
import { listResources, parseResourceUri, readResource } from '../src/mcp/resources.mjs';
import { INSTRUCTIONS, INSTRUCTIONS_MAX } from '../src/mcp/instructions.mjs';
import { fetchPhotos } from '../src/mcp/photos.mjs';

const MODERN = '2026-07-28';
const META = 'io.modelcontextprotocol/';

async function connected(overrides = {}, options = {}) {
  const deps = makeDeps(overrides);
  const client = makeClient(deps);
  const { tokens } = await connect(deps, client, options);
  return { deps, client, token: tokens.access_token };
}

function modern(client, token, id, method, params = {}, extraHeaders = {}) {
  const name =
    method === 'tools/call' || method === 'prompts/get' ? params.name : method === 'resources/read' ? params.uri : null;
  return rpc(
    client,
    token,
    {
      id,
      method,
      params: { ...params, _meta: { [`${META}protocolVersion`]: MODERN, [`${META}clientCapabilities`]: {} } }
    },
    {
      'mcp-protocol-version': MODERN,
      'mcp-method': method,
      ...(name ? { 'mcp-name': name } : {}),
      ...extraHeaders
    }
  );
}

test('without a token the server answers 401 with the discovery challenge', async () => {
  const client = makeClient(makeDeps());
  const reply = await client.request('POST', '/mcp', { json: { jsonrpc: '2.0', id: 1, method: 'ping' } });
  assert.equal(reply.status, 401);
  assert.match(
    reply.headers['www-authenticate'],
    /resource_metadata="https:\/\/mcp\.thingelstad\.com\/\.well-known\/oauth-protected-resource\/mcp"/
  );
  const bogus = await rpc(client, 'nope', { id: 1, method: 'ping' });
  assert.equal(bogus.status, 401);
  assert.match(bogus.headers['www-authenticate'], /error="invalid_token"/);
});

test('GET opens no stream, and a foreign http Origin is refused', async () => {
  const { client, token } = await connected();
  const get = await client.request('GET', '/mcp', { headers: { authorization: `Bearer ${token}` } });
  assert.equal(get.status, 405);
  const foreign = await rpc(client, token, { id: 1, method: 'ping' }, { origin: 'http://evil.example' });
  assert.equal(foreign.status, 403);
  const local = await rpc(client, token, { id: 1, method: 'ping' }, { origin: 'http://localhost:6274' });
  assert.equal(local.status, 200);
});

test('a legacy client: initialize, tools/list, tools/call', async () => {
  const { deps, client, token } = await connected();
  const init = await rpc(client, token, {
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } }
  });
  assert.equal(init.status, 200);
  assert.equal(init.json.result.protocolVersion, '2025-06-18');
  assert.equal(init.json.result.serverInfo.name, 'thingelstad');
  assert.equal(init.json.result.serverInfo.title, 'thingelstad.com MCP');
  assert.match(init.json.result.serverInfo.version, /^\d+\.\d+\.\d+\+tools\.abcdef01$/);
  assert.match(init.json.result.instructions, /thingelstad:\/\//);
  const unknownVersion = await rpc(client, token, {
    id: 2,
    method: 'initialize',
    params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } }
  });
  assert.equal(unknownVersion.json.result.protocolVersion, '2025-11-25');

  const note = await rpc(client, token, { method: 'notifications/initialized' });
  assert.equal(note.status, 202);

  const list = await rpc(client, token, { id: 3, method: 'tools/list' }, { 'mcp-protocol-version': '2025-06-18' });
  const names = list.json.result.tools.map((tool) => tool.name);
  assert.deepEqual(names, [
    'search_archive',
    'get_source',
    'fetch_page',
    'view_photo',
    'escape_rooms',
    'escape_room',
    'escape_stats'
  ]);
  for (const tool of list.json.result.tools) {
    assert.equal(tool.annotations.readOnlyHint, true, tool.name);
  }
  assert.equal(list.json.result.tools.find((t) => t.name === 'fetch_page').annotations.openWorldHint, true);
  assert.equal(list.json.result.resultType, undefined);

  const call = await rpc(client, token, {
    id: 4,
    method: 'tools/call',
    params: { name: 'search_archive', arguments: { query: 'rss secret words' } }
  });
  assert.equal(call.json.result.isError, false);
  assert.equal(call.json.result.content[0].text, 'Results for rss secret words');
  assert.deepEqual(call.json.result.structuredContent, { results: [{ id: 'wt-351', title: 'WT351' }] });
  const sent = deps.librarian.calls.at(-1);
  assert.equal(sent.options.caller.client, 'Test Client');
  assert.ok(sent.options.caller.account);

  const badHeader = await rpc(client, token, { id: 5, method: 'ping' }, { 'mcp-protocol-version': '1999-01-01' });
  assert.equal(badHeader.status, 400);
});

test('a 2026-07-28 client: discover, headers checked, results complete and cacheable', async () => {
  const { client, token } = await connected();
  const discover = await modern(client, token, 1, 'server/discover');
  assert.equal(discover.status, 200);
  assert.ok(discover.json.result.supportedVersions.includes(MODERN));
  assert.equal(discover.json.result.resultType, 'complete');
  assert.equal(discover.json.result._meta[`${META}serverInfo`].name, 'thingelstad');

  const list = await modern(client, token, 2, 'tools/list');
  assert.equal(list.json.result.resultType, 'complete');
  assert.equal(list.json.result.ttlMs, 60000);
  assert.equal(list.json.result.cacheScope, 'public');

  const call = await modern(client, token, 3, 'tools/call', { name: 'search_archive', arguments: { query: 'x' } });
  assert.equal(call.json.result.resultType, 'complete');
  assert.equal(call.json.result.ttlMs, undefined);

  const mismatch = await modern(
    client,
    token,
    4,
    'tools/call',
    { name: 'search_archive', arguments: { query: 'x' } },
    {
      'mcp-name': 'get_source'
    }
  );
  assert.equal(mismatch.status, 400);
  assert.equal(mismatch.json.error.code, -32020);

  const encoded = await modern(
    client,
    token,
    5,
    'tools/call',
    { name: 'search_archive', arguments: { query: 'x' } },
    {
      'mcp-name': `=?base64?${Buffer.from('search_archive').toString('base64')}?=`
    }
  );
  assert.equal(encoded.status, 200);

  const init = await modern(client, token, 6, 'initialize', { protocolVersion: MODERN, capabilities: {} });
  assert.equal(init.json.error.code, -32601);
  assert.equal(init.status, 404);

  const old = await rpc(
    client,
    token,
    {
      id: 7,
      method: 'tools/list',
      params: { _meta: { [`${META}protocolVersion`]: '2099-01-01', [`${META}clientCapabilities`]: {} } }
    },
    { 'mcp-protocol-version': '2099-01-01', 'mcp-method': 'tools/list' }
  );
  assert.equal(old.status, 400);
  assert.equal(old.json.error.code, -32022);
});

test('unknown tools are protocol errors; retired tools and upstream failures are tool errors', async () => {
  const { deps, client, token } = await connected();
  const unknown = await rpc(client, token, { id: 1, method: 'tools/call', params: { name: 'nope', arguments: {} } });
  assert.equal(unknown.json.error.code, -32602);
  const retired = await rpc(client, token, {
    id: 2,
    method: 'tools/call',
    params: { name: 'web_search', arguments: {} }
  });
  assert.equal(retired.json.result.isError, true);
  assert.match(retired.json.result.content[0].text, /retired/);
  const toolError = await rpc(client, token, {
    id: 3,
    method: 'tools/call',
    params: { name: 'get_source', arguments: { id: 'wt-404' } }
  });
  assert.equal(toolError.json.result.isError, true);

  // A 400 from tools/v1 is this server's bug: said and recorded as one, not as an outage.
  deps.librarian.rejects = true;
  const rejected = await rpc(client, token, {
    id: 6,
    method: 'tools/call',
    params: { name: 'search_archive', arguments: { query: 'x' } }
  });
  assert.equal(rejected.json.result.isError, true);
  assert.equal(JSON.parse(rejected.json.result.content[0].text).code, 'server_error');
  const outcomes = () =>
    [...deps.store.items.values()].filter((item) => String(item.sk).startsWith('call#')).map((item) => item.outcome);
  assert.equal(outcomes().at(-1), 'failed');
  deps.librarian.rejects = false;

  deps.librarian.down = true;
  const down = await rpc(client, token, {
    id: 4,
    method: 'tools/call',
    params: { name: 'search_archive', arguments: { query: 'x' } }
  });
  assert.equal(down.status, 200);
  assert.match(down.json.error.message, /unavailable/);
  // tools/list needs the Librarian too: a JSON-RPC error, not a crash.
  const listDown = await rpc(client, token, { id: 5, method: 'ping' });
  assert.equal(listDown.status, 200);
});

test('a tool retired since the list was read says what replaced it; a new one is found by reading again', async () => {
  const { deps, client, token } = await connected();
  const { list, call } = deps.librarian;
  const invoke = (name) => rpc(client, token, { id: 1, method: 'tools/call', params: { name, arguments: {} } });

  deps.librarian.call = async () => ({ unknown: 'get_source was retired: use read_source.' });
  const retired = await invoke('get_source');
  const said = JSON.parse(retired.json.result.content[0].text);
  assert.equal(said.code, 'not_found');
  assert.match(said.error, /use read_source/);

  const asked = [];
  deps.librarian.list = async (options) => {
    asked.push(options.maxAgeMs);
    const now = await list();
    return options.maxAgeMs ? { ...now, tools: [...now.tools, { ...now.tools[0], name: 'new_tool' }] } : now;
  };
  deps.librarian.call = async () => ({ outcome: 'ok', is_error: false, truncated: false, text: 'new' });
  assert.equal((await invoke('new_tool')).json.result.content[0].text, 'new');
  assert.deepEqual(asked, [undefined, 15_000]);
  Object.assign(deps.librarian, { list, call });
});

test('view_photo answers while the Librarian is down', async () => {
  const { deps, client, token } = await connected();
  deps.librarian.down = true;
  const reply = await rpc(client, token, {
    id: 1,
    method: 'tools/call',
    params: { name: 'view_photo', arguments: { image_urls: ['https://example.com/not-a-photo-host.jpg'] } }
  });
  assert.equal(reply.json.error, undefined);
  assert.equal(JSON.parse(reply.json.result.content[0].text).refused.length, 1);
});

test('the account page shows calls: tool names and argument keys, never values', async () => {
  const { deps, client, token } = await connected();
  await rpc(client, token, {
    id: 1,
    method: 'tools/call',
    params: { name: 'search_archive', arguments: { query: 'my private words' } }
  });
  const page = await client.request('GET', '/account/');
  assert.equal(page.status, 200);
  assert.match(page.text, /search_archive/);
  assert.match(page.text, /query/);
  assert.doesNotMatch(page.text, /my private words/);
  const stored = JSON.stringify([...deps.store.items.values()]);
  assert.doesNotMatch(stored, /my private words/);
});

test('the daily quota answers -32029 with when it resets, and refunds what failed', async () => {
  const { deps, client, token } = await connected();
  const call = () =>
    rpc(client, token, { id: 1, method: 'tools/call', params: { name: 'search_archive', arguments: { query: 'x' } } });
  const invalid = () =>
    rpc(client, token, { id: 1, method: 'tools/call', params: { name: 'search_archive', arguments: {} } });
  // An invalid call is refunded: it never counts.
  await invalid();
  const first = await call();
  assert.equal(first.json.result.isError, false);
  const counters = [...deps.store.items.values()].filter((item) => String(item.pk).startsWith('count#day#'));
  assert.equal(counters.length, 1, JSON.stringify(counters));
  assert.equal(counters[0].count, 1);
  counters[0].count = 500;
  const refused = await call();
  assert.equal(refused.json.error.code, -32029);
  assert.equal(refused.json.error.data.limit, 500);
  assert.match(refused.json.error.data.resets_at, /T00:00:00/);
  // The refused call gave its hour back: only the one good call is counted.
  const hourly = [...deps.store.items.values()].filter((item) => String(item.pk).startsWith('count#hour#'));
  assert.deepEqual(
    hourly.map((item) => item.count),
    [1]
  );
});

test('resources and prompts', async () => {
  const { deps, client, token } = await connected();
  const today = () =>
    [...deps.store.items.values()].filter((item) => String(item.pk).startsWith('count#day#'))[0]?.count || 0;
  const templates = await rpc(client, token, { id: 1, method: 'resources/templates/list' });
  assert.ok(templates.json.result.resourceTemplates.every((t) => t.uriTemplate.startsWith('thingelstad://')));
  const read = await rpc(client, token, { id: 2, method: 'resources/read', params: { uri: 'thingelstad://wt/351' } });
  assert.equal(read.json.result.contents[0].uri, 'thingelstad://wt/351');
  assert.match(read.json.result.contents[0].text, /The body of wt-351/);
  const missing = await rpc(client, token, {
    id: 3,
    method: 'resources/read',
    params: { uri: 'thingelstad://wt/404' }
  });
  assert.equal(missing.json.error.code, -32602);
  // The Librarian ran get_source for both reads, so both count, as through tools/call.
  assert.equal(today(), 2);
  const bad = await rpc(client, token, { id: 4, method: 'resources/read', params: { uri: 'librarian://wt/351' } });
  assert.equal(bad.json.error.code, -32602);
  // A URI this server cannot parse reaches no one and costs nothing.
  assert.equal(today(), 2);

  const prompts = await rpc(client, token, { id: 5, method: 'prompts/list' });
  assert.deepEqual(
    prompts.json.result.prompts.map((p) => p.name),
    ['thinking_over_time', 'year_in_review', 'reading_path', 'this_week_in_past_years', 'research_brief']
  );
  const got = await rpc(client, token, {
    id: 6,
    method: 'prompts/get',
    params: { name: 'year_in_review', arguments: { year: '2024' } }
  });
  assert.match(got.json.result.messages[0].content.text, /2024/);
  const badYear = await rpc(client, token, {
    id: 7,
    method: 'prompts/get',
    params: { name: 'year_in_review', arguments: { year: 'soon' } }
  });
  assert.equal(badYear.json.error.code, -32602);
});

test('view_photo refuses hosts outside the archive', async () => {
  const { client, token } = await connected();
  const reply = await rpc(client, token, {
    id: 1,
    method: 'tools/call',
    params: { name: 'view_photo', arguments: { image_urls: ['https://evil.example/a.jpg'] } }
  });
  assert.equal(reply.json.result.isError, true);
});

test('a source whose continuation fails keeps the cut notice and the offset to read on from', async () => {
  const pages = {
    0: { source: { id: 'wt-9', subject: 'Long', body: 'first half ' }, truncated: { next_offset: 100, clipped: [] } },
    100: { source: { id: 'wt-9', subject: 'Long', body: 'second part ' }, truncated: { next_offset: 200, clipped: [] } }
  };
  const call = async (_name, args) => {
    const payload = pages[args.offset || 0];
    if (!payload) return { outcome: 'tool_error', is_error: true, text: '{"error":"offset out of range"}' };
    return { outcome: 'ok', is_error: false, text: JSON.stringify(payload), structured: payload };
  };
  const read = await readResource(parseResourceUri('thingelstad://wt/9'), call);
  assert.match(read.text, /first half second part/);
  assert.match(read.text, /Cut to fit\. get_source with id wt-9 and offset 200 reads the rest\./);
});

test('view_photo says why nothing was shown, so the quota refunds only what was not the archive', async () => {
  const photo = 'https://www.thingelstad.com/uploads/2026/a.jpg';
  const answer = (status) => async () => new Response('nope', { status });
  assert.equal((await fetchPhotos(undefined)).failure, 'invalid_arguments');
  assert.equal((await fetchPhotos(['https://evil.example/a.jpg'])).failure, 'invalid_arguments');
  const offline = async () => {
    throw new TypeError('fetch failed');
  };
  assert.equal((await fetchPhotos([photo], { fetchImpl: offline })).failure, 'unavailable');
  assert.equal((await fetchPhotos([photo], { fetchImpl: answer(503) })).failure, 'unavailable');
  assert.equal((await fetchPhotos([photo], { fetchImpl: answer(404) })).failure, 'tool_error');
  assert.equal((await fetchPhotos([photo], { fetchImpl: answer(200) })).failure, 'tool_error');
  const gif = Buffer.from('GIF89a' + '\0'.repeat(20), 'latin1');
  const shown = await fetchPhotos([photo], { fetchImpl: async () => new Response(gif, { status: 200 }) });
  assert.equal(shown.failure, null);
  assert.equal(shown.photos.length, 1);
});

test('a view_photo call with no usable addresses is refunded', async () => {
  const { deps, client, token } = await connected();
  for (let id = 1; id <= 2; id += 1) {
    await rpc(client, token, {
      id,
      method: 'tools/call',
      params: { name: 'view_photo', arguments: { image_urls: ['https://evil.example/a.jpg'] } }
    });
  }
  const counters = [...deps.store.items.values()].filter((item) => /^count#(hour|day)#/.test(String(item.pk)));
  assert.equal(counters.length, 2, 'both windows were charged before the refund');
  assert.deepEqual(
    counters.map((item) => item.count),
    counters.map(() => 0)
  );
});

test('resources/list keeps no empty list when the archive answers with an error', async () => {
  const failed = async () => ({ outcome: 'tool_error', is_error: true, text: '{"error":"no"}' });
  assert.equal(await listResources(failed), null);
  const empty = async () => ({ outcome: 'ok', is_error: false, text: '{"results":[]}' });
  assert.deepEqual(await listResources(empty), []);
  const one = { results: [{ issue_number: 351, subject: 'An issue' }, { title: 'not an issue' }] };
  const good = async () => ({ outcome: 'ok', is_error: false, text: JSON.stringify(one), structured: one });
  assert.deepEqual(
    (await listResources(good)).map((resource) => resource.uri),
    ['thingelstad://wt/351']
  );
});

test('the instructions fit what a client keeps, and end with the rules that used to be cut', () => {
  assert.ok(INSTRUCTIONS.length <= INSTRUCTIONS_MAX, `${INSTRUCTIONS.length} characters`);
  for (const kept of [/say whose they are/, /thingelstad:\/\//, /fetch tools\/list again/, /note_voice is jamie/]) {
    assert.match(INSTRUCTIONS, kept);
  }
});
