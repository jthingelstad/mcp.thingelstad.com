// What a second use ends, and what expires: a replayed authorization code,
// and sign-ins left under way.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ISSUER, connect, hiddenFlow, makeClient, makeDeps, pkce, rpc } from './support/harness.mjs';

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

const works = async (client, token) => (await rpc(client, token, { id: 1, method: 'ping' })).status;

function exchange(client, { code, clientId, redirectUri = 'http://127.0.0.1:33418/callback', verifier }) {
  return client.request('POST', '/token', {
    form: {
      grant_type: 'authorization_code',
      code,
      client_id: clientId,
      redirect_uri: redirectUri,
      code_verifier: verifier,
      resource: `${ISSUER}/mcp`
    }
  });
}

const refresh = (client, clientId, token) =>
  client.request('POST', '/token', {
    form: { grant_type: 'refresh_token', refresh_token: token, client_id: clientId }
  });

test('a replayed authorization code is refused, and the tokens its first use issued stop working', async () => {
  const deps = makeDeps();
  const client = makeClient(deps);
  const first = await connect(deps, client);
  // A second connection of the same reader, from another code.
  const second = await connect(deps, client);
  assert.equal(await works(client, first.tokens.access_token), 200);
  assert.equal(await works(client, second.tokens.access_token), 200);

  // The code again, from anyone, with any verifier: refused as before.
  const replay = await exchange(makeClient(deps), {
    code: first.location.searchParams.get('code'),
    clientId: first.clientId,
    verifier: pkce().verifier
  });
  assert.equal(replay.status, 400);
  assert.equal(replay.json.error, 'invalid_grant');
  assert.equal(replay.json.error_description, 'The code is unknown, expired or already used.');
  assert.equal(replay.json.access_token, undefined);

  // What the first use issued is dead: the access token and the refresh token.
  assert.equal(await works(client, first.tokens.access_token), 401);
  const refreshed = await refresh(client, first.clientId, first.tokens.refresh_token);
  assert.equal(refreshed.status, 400);
  assert.equal(refreshed.json.error, 'invalid_grant');
  // The reader's other connection is untouched.
  assert.equal(await works(client, second.tokens.access_token), 200);
  assert.equal((await refresh(client, second.clientId, second.tokens.refresh_token)).status, 200);
});

test('a replay also ends tokens that were refreshed since the first use', async () => {
  const deps = makeDeps();
  const client = makeClient(deps);
  const { clientId, tokens, location } = await connect(deps, client);
  const rotated = await refresh(client, clientId, tokens.refresh_token);
  assert.equal(rotated.status, 200);
  assert.equal(await works(client, rotated.json.access_token), 200);
  const replay = await exchange(client, {
    code: location.searchParams.get('code'),
    clientId,
    verifier: pkce().verifier
  });
  assert.equal(replay.status, 400);
  assert.equal(await works(client, rotated.json.access_token), 401);
  assert.equal((await refresh(client, clientId, rotated.json.refresh_token)).status, 400);
});

test('a code whose first use failed issued nothing, and its replay is only refused', async () => {
  const deps = makeDeps();
  const client = makeClient(deps);
  const other = await connect(deps, client);
  const redirectUri = 'http://127.0.0.1:9999/cb';
  const registered = await client.request('POST', '/register', {
    json: { client_name: 'P', redirect_uris: [redirectUri] }
  });
  const clientId = registered.json.client_id;
  const { verifier, challenge } = pkce();
  const page = await client.request(
    'GET',
    `/authorize?${new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: 'S256'
    })}`
  );
  const allowed = await client.request('POST', '/authorize/allow', { form: { flow: hiddenFlow(page.text) } });
  const code = new URL(allowed.headers.location).searchParams.get('code');
  const bad = await exchange(client, { code, clientId, redirectUri, verifier: pkce().verifier });
  assert.equal(bad.status, 400);
  const late = await exchange(client, { code, clientId, redirectUri, verifier });
  assert.equal(late.status, 400);
  assert.equal(late.json.error, 'invalid_grant');
  assert.equal(await works(client, other.tokens.access_token), 200);
  // An unknown code is refused the same way.
  const unknown = await exchange(client, { code: 'never-issued', clientId, redirectUri, verifier });
  assert.deepEqual(unknown.json, late.json);
});

test('a used code is remembered for a day, not for the five minutes it could be used', async (t) => {
  const deps = makeDeps();
  const client = makeClient(deps);
  const travel = clock(t);
  const { clientId, tokens, location } = await connect(deps, client);
  const codes = [...deps.store.items.values()].filter((item) => item.pk.startsWith('code#'));
  assert.equal(codes.length, 1);
  const marker = codes[0];
  assert.equal(marker.sk, 'meta');
  assert.ok(marker.spent_at > 0 && marker.connection);
  assert.ok(marker.ttl > now() + DAY - 60 && marker.ttl <= now() + DAY);
  // Half an hour on, long after the code itself would have expired.
  travel(1800);
  assert.equal(await works(client, tokens.access_token), 200);
  const replay = await exchange(client, {
    code: location.searchParams.get('code'),
    clientId,
    verifier: pkce().verifier
  });
  assert.equal(replay.status, 400);
  assert.equal(await works(client, tokens.access_token), 401);
});

test('a replay that arrives while the first use is under way leaves no working tokens', async () => {
  const deps = makeDeps();
  const client = makeClient(deps);
  const other = await connect(deps, client);
  const redirectUri = 'http://127.0.0.1:9999/cb';
  const clientId = await register(client, redirectUri);
  const { verifier, challenge } = pkce();
  const page = await client.request(
    'GET',
    `/authorize?${new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: 'S256'
    })}`
  );
  const allowed = await client.request('POST', '/authorize/allow', { form: { flow: hiddenFlow(page.text) } });
  const code = new URL(allowed.headers.location).searchParams.get('code');
  const connections = () => [...deps.store.items.values()].filter((item) => item.sk.startsWith('conn#')).length;
  const before = connections();

  // The first use has marked the code spent and made its connection; just
  // before it names that connection on the code, the same code comes again.
  const update = deps.store.update.bind(deps.store);
  let replay;
  deps.store.update = async (pk, sk, fields, options) => {
    if (pk.startsWith('code#') && fields.connection && !replay) {
      replay = await exchange(makeClient(deps), { code, clientId, redirectUri, verifier });
    }
    return update(pk, sk, fields, options);
  };
  const first = await exchange(client, { code, clientId, redirectUri, verifier });
  deps.store.update = update;

  assert.equal(replay.status, 400);
  assert.equal(replay.json.error, 'invalid_grant');
  assert.equal(first.status, 400);
  assert.deepEqual(first.json, replay.json);
  assert.equal(first.json.access_token, undefined);
  assert.equal(connections(), before);
  assert.equal(await works(client, other.tokens.access_token), 200);
});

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

test('a sign-in left under way expires after thirty minutes', async (t) => {
  const deps = makeDeps();
  const client = makeClient(deps);
  const travel = clock(t);
  const clientId = await register(client);
  const page = await client.request('GET', authorizeUrl(clientId));
  const flow = hiddenFlow(page.text);
  const pending = [...deps.store.items.values()].filter((item) => item.pk.startsWith('pending#'));
  assert.equal(pending.length, 1);
  assert.ok(pending[0].ttl > now() + 1740 && pending[0].ttl <= now() + 1800);
  // Entering an address does not push the end out.
  await client.request('POST', '/authorize/email', { form: { flow, email: 'reader@example.com' } });
  assert.equal(deps.store.items.get(`${pending[0].pk}\u0000meta`).ttl, pending[0].ttl);
  travel(1801);
  const late = await client.request('POST', '/authorize/code', { form: { flow, code: deps.sent.at(-1).code } });
  assert.equal(late.status, 400);
  assert.equal(late.headers.location, undefined);
  assert.match(late.text, /This sign-in has expired/);
});

test('a refresh that failed on our side can be tried again', async () => {
  const deps = makeDeps();
  const client = makeClient(deps);
  const first = await connect(deps, client);
  const { put } = deps.store;
  let failed = false;
  deps.store.put = async (row, options) => {
    if (!failed && row.pk.startsWith('refresh#')) {
      failed = true;
      throw new Error('dynamodb blinked');
    }
    return put(row, options);
  };
  await assert.rejects(refresh(client, first.clientId, first.tokens.refresh_token), /blinked/);
  const again = await refresh(client, first.clientId, first.tokens.refresh_token);
  assert.equal(again.status, 200);
  assert.equal(await works(client, again.json.access_token), 200);
  // And once used it is used.
  assert.equal((await refresh(client, first.clientId, first.tokens.refresh_token)).status, 400);
});

test('a long state comes back whole, and one past the limit is refused before the reader signs in', async () => {
  const deps = makeDeps();
  const client = makeClient(deps);
  const { clientId } = await connect(deps, client);
  const ask = (state) =>
    client.request(
      'GET',
      `/authorize?${new URLSearchParams({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: 'http://127.0.0.1:33418/callback',
        code_challenge: pkce().challenge,
        code_challenge_method: 'S256',
        resource: `${ISSUER}/mcp`,
        state
      })}`
    );
  const state = 's'.repeat(3000);
  const page = await ask(state);
  assert.equal(page.status, 200);
  const back = await client.request('POST', '/authorize/cancel', { form: { flow: hiddenFlow(page.text) } });
  assert.equal(new URL(back.headers.location).searchParams.get('state'), state);
  assert.equal((await ask('s'.repeat(4001))).status, 400);
});
