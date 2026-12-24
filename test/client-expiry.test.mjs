// Registered clients nobody connected with expire; one a reader connected
// with never does.
import test from 'node:test';
import assert from 'node:assert/strict';
import { keepClient, registerClient, renewUnusedClient } from '../src/oauth/clients.mjs';
import { sha256 } from '../src/records.mjs';
import { connect, makeClient, makeDeps, pkce } from './support/harness.mjs';

const DAY = 86400;
const now = () => Math.floor(Date.now() / 1000);

// Moves the clock; the test puts it back when it ends.
function clock(t) {
  const real = Date.now;
  t.after(() => {
    Date.now = real;
  });
  return (seconds) => {
    Date.now = () => real() + seconds * 1000;
  };
}

const refresh = (client, clientId, token) =>
  client.request('POST', '/token', {
    form: { grant_type: 'refresh_token', refresh_token: token, client_id: clientId }
  });

const clientRow = (deps, clientId) => deps.store.items.get(`client#${sha256(clientId)}\u0000meta`);

async function register(client, redirectUri = 'https://example.com/cb') {
  const reply = await client.request('POST', '/register', {
    json: { client_name: 'Unused', redirect_uris: [redirectUri] }
  });
  return reply.json.client_id;
}

const authorizeUrl = (clientId, redirectUri = 'https://example.com/cb') =>
  `/authorize?${new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: pkce().challenge,
    code_challenge_method: 'S256'
  })}`;

test('a registered client nobody connects with is forgotten after thirty days', async (t) => {
  const deps = makeDeps();
  const client = makeClient(deps);
  const travel = clock(t);
  const clientId = await register(client);
  const row = clientRow(deps, clientId);
  assert.ok(row.ttl > now() + 30 * DAY - 60 && row.ttl <= now() + 30 * DAY);
  travel(29 * DAY);
  // Unused but not yet expired: read straight from the store, so nothing renews it.
  assert.ok(await deps.store.get(`client#${sha256(clientId)}`, 'meta'));
  travel(30 * DAY + 60);
  const page = await client.request('GET', authorizeUrl(clientId));
  assert.equal(page.status, 400);
  assert.equal(page.headers.location, undefined);
  assert.match(page.text, /Unknown client: register again/);
});

test('a client a reader connected with never expires', async (t) => {
  const deps = makeDeps();
  const client = makeClient(deps);
  const travel = clock(t);
  const { clientId } = await connect(deps, client);
  const row = clientRow(deps, clientId);
  assert.equal(row.ttl, null);
  assert.ok(row.used_at > 0);
  assert.equal(row.client_id, clientId);
  travel(400 * DAY);
  const page = await client.request('GET', authorizeUrl(clientId, 'http://127.0.0.1:33418/callback'));
  assert.equal(page.status, 200);
  assert.equal(clientRow(deps, clientId).ttl, null);
});

test('sending a reader to /authorize keeps an unused client another thirty days', async (t) => {
  const deps = makeDeps();
  const client = makeClient(deps);
  const travel = clock(t);
  const clientId = await register(client);
  const issued = clientRow(deps, clientId).ttl;
  // In the first week nothing is written.
  travel(3 * DAY);
  assert.equal((await client.request('GET', authorizeUrl(clientId))).status, 200);
  assert.equal(clientRow(deps, clientId).ttl, issued);
  // A wrong redirect_uri renews nothing.
  travel(25 * DAY);
  assert.equal((await client.request('GET', authorizeUrl(clientId, 'https://evil.example/cb'))).status, 400);
  assert.equal(clientRow(deps, clientId).ttl, issued);
  // A real start does.
  assert.equal((await client.request('GET', authorizeUrl(clientId))).status, 200);
  assert.ok(clientRow(deps, clientId).ttl >= issued + 25 * DAY);
  travel(50 * DAY);
  assert.equal((await client.request('GET', authorizeUrl(clientId))).status, 200);
  travel(81 * DAY);
  assert.equal((await client.request('GET', authorizeUrl(clientId))).status, 400);
});

test('a renewal that read the client before its first exchange cannot put the ttl back', async (t) => {
  const deps = makeDeps();
  const travel = clock(t);
  const clientId = await register(makeClient(deps));
  travel(25 * DAY);
  // One /authorize request reads the unused client, old enough to renew...
  const stale = await deps.store.get(`client#${sha256(clientId)}`, 'meta');
  assert.equal(typeof stale.ttl, 'number');
  // ...another request's first code exchange keeps it for good...
  await keepClient(deps.store, await deps.store.get(`client#${sha256(clientId)}`, 'meta'));
  const kept = clientRow(deps, clientId);
  assert.equal(kept.ttl, null);
  assert.ok(kept.used_at > 0);
  // ...and then the first request's renewal runs, with the copy it read.
  await renewUnusedClient(deps.store, stale);
  assert.deepEqual(clientRow(deps, clientId), kept);
  travel(400 * DAY);
  assert.equal((await makeClient(deps).request('GET', authorizeUrl(clientId))).status, 200);
  assert.deepEqual(clientRow(deps, clientId), kept);
});

test('a refresh clears a ttl found on a client that is in use', async (t) => {
  const deps = makeDeps();
  const client = makeClient(deps);
  const travel = clock(t);
  const { clientId, tokens } = await connect(deps, client);
  // However it got there, a connected client carries a ttl again.
  await deps.store.update(`client#${sha256(clientId)}`, 'meta', { ttl: now() + 20 * DAY });
  const next = await refresh(client, clientId, tokens.refresh_token);
  assert.equal(next.status, 200);
  assert.equal(clientRow(deps, clientId).ttl, null);
  travel(21 * DAY);
  assert.equal((await refresh(client, clientId, next.json.refresh_token)).status, 200);
});

test('an app a reader set up by hand, and a metadata document, keep their own lifetimes', async () => {
  const deps = makeDeps();
  await registerClient(
    deps.store,
    { client_name: 'Mine', redirect_uris: ['https://a.example.com/cb'] },
    { owner: 'a1' }
  );
  const manual = [...deps.store.items.values()].find((item) => item.kind === 'manual');
  assert.equal('ttl' in manual, false);
  // The registration answer promises nothing about expiry and carries no ttl.
  const reply = await makeClient(deps).request('POST', '/register', {
    json: { client_name: 'X', redirect_uris: ['https://example.com/cb'] }
  });
  assert.equal(reply.status, 201);
  assert.equal('ttl' in reply.json, false);
  assert.deepEqual(Object.keys(reply.json).sort(), [
    'application_type',
    'client_id',
    'client_id_issued_at',
    'client_name',
    'grant_types',
    'redirect_uris',
    'response_types',
    'token_endpoint_auth_method'
  ]);
});
