import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ISSUER, makeClient, makeDeps } from './support/harness.mjs';
import { fakeLibrarian } from './support/fake-librarian.mjs';
import { makeApp } from '../src/http.mjs';
import { makeDispatch } from '../src/app.mjs';

test('the public pages render with the h-card, out of the sites strip, and cache at the edge', async () => {
  const client = makeClient(makeDeps());
  for (const path of ['/', '/connect/', '/tools/']) {
    const reply = await client.request('GET', path);
    assert.equal(reply.status, 200, path);
    assert.match(reply.headers['content-type'], /text\/html/);
    assert.match(reply.headers['cache-control'], /public, max-age=300/, path);
    // Out of the strip, like every site not listed in it (plan section 1, item 4).
    assert.doesNotMatch(reply.text, /sites-strip/, path);
    assert.match(reply.text, /class="h-card"[\s\S]*class="u-url"/, path);
    assert.match(reply.text, /<link rel="me"/, path);
    assert.doesNotMatch(reply.text, /—/, `${path} has an em dash`);
  }
  const connect = await client.request('GET', '/connect/');
  assert.match(connect.text, /claude mcp add --transport http thingelstad https:\/\/mcp\.thingelstad\.com\/mcp/);
  assert.match(connect.text, /codex mcp add thingelstad/);
  // The note for readers of the old address is gone (Jamie, 2026-12-24).
  assert.doesNotMatch(connect.text, /librarian\.thingelstad\.com/);
});

test('the tools page lists the live tools, and is not cached when the Librarian is down', async () => {
  const client = makeClient(makeDeps());
  const tools = await client.request('GET', '/tools/');
  for (const name of ['search_archive', 'get_source', 'fetch_page', 'view_photo'])
    assert.match(tools.text, new RegExp(name));
  const down = makeClient(makeDeps({ librarian: fakeLibrarian({ down: true }) }));
  const reply = await down.request('GET', '/tools/');
  assert.equal(reply.status, 200);
  assert.doesNotMatch(reply.headers['cache-control'] || '', /public/);
  // Escaping Things is this server's own: listed even while the Librarian is down.
  for (const name of ['escape_rooms', 'escape_room', 'escape_stats']) assert.match(reply.text, new RegExp(name));
});

test('the home page, the tools page and llms.txt name Escaping Things', async () => {
  const client = makeClient(makeDeps());
  const home = await client.request('GET', '/');
  assert.match(home.text, /href="https:\/\/escape\.thingelstad\.com\/\?ref=mcp-about">Escaping Things<\/a>/);
  const tools = await client.request('GET', '/tools/');
  assert.match(tools.text, /<h2>Escaping Things<\/h2>/);
  assert.match(tools.text, /escape\.thingelstad\.com\/rooms\.json/);
  const llms = await client.request('GET', '/llms.txt');
  assert.match(llms.text, /escape_rooms, escape_room and escape_stats/);
  assert.match(llms.text, /- \[Escaping Things\]\(https:\/\/escape\.thingelstad\.com\/\): /);
});

test('discovery documents name this server', async () => {
  const client = makeClient(makeDeps());
  const as = await client.request('GET', '/.well-known/oauth-authorization-server');
  assert.equal(as.json.issuer, ISSUER);
  assert.equal(as.json.client_id_metadata_document_supported, true);
  assert.deepEqual(as.json.code_challenge_methods_supported, ['S256']);
  assert.equal(as.json.registration_endpoint, `${ISSUER}/register`);
  for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
    const pr = await client.request('GET', path);
    assert.equal(pr.json.resource, `${ISSUER}/mcp`, path);
    assert.deepEqual(pr.json.authorization_servers, [ISSUER]);
  }
  for (const path of ['/mcp/server-card', '/.well-known/mcp/server-card.json']) {
    const card = await client.request('GET', path);
    assert.equal(card.status, 200, path);
    assert.equal(card.json.name, 'thingelstad');
    assert.equal(card.headers['access-control-allow-origin'], '*');
    assert.ok(card.json.remotes.some((remote) => remote.url === `${ISSUER}/mcp`));
  }
  const preflight = await client.request('OPTIONS', '/token', { headers: { origin: 'https://claude.ai' } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers['access-control-allow-origin'], '*');
});

test('assets, robots, llms.txt, health and the not-found page', async () => {
  const client = makeClient(makeDeps());
  const css = await client.request('GET', '/assets/site.css');
  assert.equal(css.status, 200);
  assert.match(css.headers['content-type'], /text\/css/);
  assert.match(css.headers['cache-control'], /max-age=86400/);
  assert.equal((await client.request('GET', '/assets/../package.json')).status, 404);
  assert.equal((await client.request('GET', '/assets/nope.exe')).status, 404);
  assert.match((await client.request('GET', '/robots.txt')).text, /Disallow: \/account\//);
  assert.match(
    (await client.request('GET', '/robots.txt')).text,
    /Sitemap: https:\/\/mcp\.thingelstad\.com\/sitemap\.xml/
  );
  const map = await client.request('GET', '/sitemap.xml');
  assert.equal(map.status, 200);
  assert.match(map.headers['content-type'], /application\/xml/);
  for (const page of ['/', '/connect/', '/tools/'])
    assert.ok(map.text.includes(`<loc>https://mcp.thingelstad.com${page}</loc>`), page);
  assert.ok(!map.text.includes('/account/'), 'the account page stays out');
  assert.match((await client.request('GET', '/llms.txt')).text, /https:\/\/mcp\.thingelstad\.com\/mcp/);
  const health = await client.request('GET', '/health');
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);
  const probe = await client.request('GET', '/health?probe=librarian');
  assert.equal(probe.json.librarian.ok, true);
  const down = makeClient(makeDeps({ librarian: fakeLibrarian({ down: true }) }));
  assert.equal((await down.request('GET', '/health?probe=librarian')).status, 503);
  const missing = await client.request('GET', '/nowhere');
  assert.equal(missing.status, 404);
  assert.match(missing.text, /Not found/);
  const slash = await client.request('GET', '/connect');
  assert.equal(slash.status, 301);
  assert.equal(slash.headers.location, '/connect/');
  assert.equal((await client.request('DELETE', '/')).status, 405);
});

function assertSecure(headers, label) {
  assert.match(headers.get('content-security-policy') || '', /frame-ancestors 'none'/, label);
  assert.equal(headers.get('x-frame-options'), 'DENY', label);
  assert.equal(headers.get('x-content-type-options'), 'nosniff', label);
  assert.equal(headers.get('referrer-policy'), 'strict-origin-when-cross-origin', label);
  assert.match(headers.get('strict-transport-security') || '', /max-age=63072000/, label);
}

test('every response carries the security headers, set at the HTTP boundary', async () => {
  const app = makeApp(makeDispatch(makeDeps()));
  for (const [method, path] of [
    ['GET', '/'],
    ['GET', '/account/'],
    ['GET', '/authorize?client_id=x'],
    ['GET', '/site.css'],
    ['GET', '/nope'],
    ['POST', '/mcp']
  ]) {
    const response = await app.request(new URL(path, ISSUER), { method });
    assertSecure(response.headers, `${method} ${path}`);
  }
});

test('an error and an oversized body carry the security headers too', async () => {
  const failing = makeApp(async () => {
    throw new Error('the table is down');
  });
  const broken = await failing.request(new URL('/account/', ISSUER));
  assert.equal(broken.status, 500);
  assertSecure(broken.headers, 'route error');

  const app = makeApp(makeDispatch(makeDeps()));
  const big = await app.request(new URL('/mcp', ISSUER), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-length': String(2 * 1024 * 1024) },
    body: 'x'.repeat(2 * 1024 * 1024)
  });
  assert.equal(big.status, 413);
  assertSecure(big.headers, 'body limit');
});

test('Tinylytics loads on the public pages only, never sign-in, consent or the account page', async () => {
  const client = makeClient(makeDeps());
  for (const path of ['/', '/connect/', '/tools/']) {
    const reply = await client.request('GET', path);
    assert.match(reply.text, /<script src="\/assets\/analytics\.js" defer><\/script>/, path);
  }
  for (const path of ['/account/', '/authorize?client_id=x', '/nope']) {
    const reply = await client.request('GET', path);
    assert.doesNotMatch(reply.text, /analytics\.js|tinylytics/, path);
  }
  const loader = await client.request('GET', '/assets/analytics.js');
  assert.equal(loader.status, 200);
  assert.match(loader.headers['content-type'], /text\/javascript/);
  assert.match(loader.text, /location\.hostname === 'mcp\.thingelstad\.com'/);
  assert.match(loader.text, /7g7P4d2_RWysPdnmvt_v/);
});
