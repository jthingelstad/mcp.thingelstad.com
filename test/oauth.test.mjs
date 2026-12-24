import test from 'node:test';
import assert from 'node:assert/strict';
import { ISSUER, connect, makeClient, makeDeps, pkce, hiddenFlow } from './support/harness.mjs';

test('a subscriber connects: register, sign in by code, consent, token', async () => {
  const deps = makeDeps();
  const client = makeClient(deps);
  const { location, tokens, tokenReply } = await connect(deps, client);
  assert.equal(location.searchParams.get('state'), 'xyz');
  assert.equal(location.searchParams.get('iss'), ISSUER);
  assert.equal(tokenReply.status, 200);
  assert.equal(tokenReply.headers['cache-control'], 'no-store');
  assert.match(tokens.access_token, /\S{20,}/);
  assert.match(tokens.refresh_token, /^mcp_rt_/);
  assert.equal(tokens.token_type.toLowerCase(), 'bearer');
  assert.equal(deps.sent.length, 1);
  assert.match(deps.sent[0].code, /^\d{6}$/);
  assert.equal(deps.sent[0].clientName, 'Test Client');
});

test('a second connect in the same browser skips the code and asks for consent', async () => {
  const deps = makeDeps();
  const client = makeClient(deps);
  await connect(deps, client);
  const again = await connect(deps, client);
  assert.equal(deps.sent.length, 1);
  assert.ok(again.tokens.access_token);
});

test('an address that does not subscribe gets the same page and no code', async () => {
  const deps = makeDeps();
  const client = makeClient(deps);
  const registered = await client.request('POST', '/register', {
    json: { client_name: 'X', redirect_uris: ['https://example.com/cb'] }
  });
  const { challenge } = pkce();
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: registered.json.client_id,
    redirect_uri: 'https://example.com/cb',
    code_challenge: challenge,
    code_challenge_method: 'S256'
  });
  const start = await client.request('GET', `/authorize?${query}`);
  const flow = hiddenFlow(start.text);
  const lapsed = await client.request('POST', '/authorize/email', { form: { flow, email: 'lapsed@example.com' } });
  const fresh = makeClient(makeDeps());
  assert.equal(deps.sent.length, 0);
  assert.equal(lapsed.status, 200);
  assert.match(lapsed.text, /action="\/authorize\/code"/);
  // A wrong code is refused, and never names the reason.
  const wrong = await client.request('POST', '/authorize/code', { form: { flow, code: '000000' } });
  assert.equal(wrong.status, 200);
  assert.doesNotMatch(wrong.text, /subscri(be|ption) (is|was) not/i);
  assert.ok(fresh);
});

test('PKCE is checked and a code is spent once', async () => {
  const deps = makeDeps();
  const client = makeClient(deps);
  const redirectUri = 'http://127.0.0.1:9999/cb';
  const registered = await client.request('POST', '/register', {
    json: { client_name: 'P', redirect_uris: [redirectUri] }
  });
  const clientId = registered.json.client_id;
  const { verifier, challenge } = pkce();
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: 'S256'
  });
  let page = await client.request('GET', `/authorize?${query}`);
  const flow = hiddenFlow(page.text);
  await client.request('POST', '/authorize/email', { form: { flow, email: 'reader@example.com' } });
  page = await client.request('POST', '/authorize/code', { form: { flow, code: deps.sent[0].code } });
  const code = new URL(page.headers.location).searchParams.get('code');
  const exchange = (code_verifier) =>
    client.request('POST', '/token', {
      form: { grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: redirectUri, code_verifier }
    });
  const bad = await exchange(pkce().verifier);
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error, 'invalid_grant');
  // The failed try spent it too.
  const late = await exchange(verifier);
  assert.equal(late.status, 400);
});

test('authorize refuses a wrong redirect_uri with a page, never a redirect', async () => {
  const deps = makeDeps();
  const client = makeClient(deps);
  const registered = await client.request('POST', '/register', {
    json: { client_name: 'R', redirect_uris: ['https://example.com/cb'] }
  });
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: registered.json.client_id,
    redirect_uri: 'https://evil.example/cb',
    code_challenge: pkce().challenge,
    code_challenge_method: 'S256'
  });
  const page = await client.request('GET', `/authorize?${query}`);
  assert.equal(page.status, 400);
  assert.equal(page.headers.location, undefined);
});

// Anyone can register a client, so its redirect_uri is an address a stranger
// chose. A request refused before the reader has done anything is answered
// here, or /authorize would be an open redirector (RFC 9700 4.11.2).
test('authorize answers a refused request with a page, never an automatic redirect', async () => {
  const deps = makeDeps();
  const client = makeClient(deps);
  const registered = await client.request('POST', '/register', {
    json: { client_name: 'R', redirect_uris: ['https://evil.example/landing'] }
  });
  const good = {
    response_type: 'code',
    client_id: registered.json.client_id,
    redirect_uri: 'https://evil.example/landing',
    code_challenge: pkce().challenge,
    code_challenge_method: 'S256',
    state: 's1'
  };
  const refused = [
    [{ response_type: 'bogus' }, 'unsupported_response_type'],
    [{ response_type: undefined }, 'unsupported_response_type'],
    [{ code_challenge: undefined }, 'invalid_request'],
    [{ code_challenge: 'short' }, 'invalid_request'],
    [{ code_challenge_method: 'plain' }, 'invalid_request'],
    [{ code_challenge_method: undefined }, 'invalid_request'],
    [{ resource: 'https://librarian.thingelstad.com/mcp' }, 'invalid_target']
  ];
  for (const [change, error] of refused) {
    const params = Object.entries({ ...good, ...change }).filter(([, value]) => value !== undefined);
    const page = await client.request('GET', `/authorize?${new URLSearchParams(params)}`);
    assert.equal(page.status, 400, JSON.stringify(change));
    assert.equal(page.headers.location, undefined, JSON.stringify(change));
    assert.match(page.text, /This app cannot connect/);
    assert.ok(page.text.includes(`(${error})`), JSON.stringify(change));
    // Nothing on the page sends the reader on to the client's address either.
    assert.doesNotMatch(page.text, /evil\.example/);
    assert.doesNotMatch(page.text, /http-equiv|<script/i);
  }
  // No sign-in was started for any of them.
  assert.equal([...deps.store.items.keys()].filter((key) => key.startsWith('pending#')).length, 0);
});

test('authorize goes back to the client only on what the reader decides, with state and iss', async () => {
  const deps = makeDeps();
  const client = makeClient(deps);
  const registered = await client.request('POST', '/register', {
    json: { client_name: 'R', redirect_uris: ['https://example.com/cb'] }
  });
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: registered.json.client_id,
    redirect_uri: 'https://example.com/cb',
    code_challenge: pkce().challenge,
    code_challenge_method: 'S256',
    state: 's1'
  });
  // The request is good: a page, naming where the reader would be returned.
  const page = await client.request('GET', `/authorize?${query}`);
  assert.equal(page.status, 200);
  assert.equal(page.headers.location, undefined);
  assert.match(page.text, /It will return you to <strong>example\.com<\/strong>/);
  // Cancel is the reader's own act, and the client hears of it.
  const cancelled = await client.request('POST', '/authorize/cancel', { form: { flow: hiddenFlow(page.text) } });
  assert.equal(cancelled.status, 303);
  const location = new URL(cancelled.headers.location);
  assert.equal(location.origin + location.pathname, 'https://example.com/cb');
  assert.equal(location.searchParams.get('error'), 'access_denied');
  assert.equal(location.searchParams.get('state'), 's1');
  assert.equal(location.searchParams.get('iss'), ISSUER);
});

test('a signed-in reader is still asked before going back to a client', async () => {
  const deps = makeDeps();
  const client = makeClient(deps);
  await connect(deps, client);
  const registered = await client.request('POST', '/register', {
    json: { client_name: 'Second', redirect_uris: ['https://second.example/cb'] }
  });
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: registered.json.client_id,
    redirect_uri: 'https://second.example/cb',
    code_challenge: pkce().challenge,
    code_challenge_method: 'S256'
  });
  const page = await client.request('GET', `/authorize?${query}`);
  assert.equal(page.status, 200);
  assert.equal(page.headers.location, undefined);
  assert.match(page.text, /action="\/authorize\/allow"/);
});

test('a token for another resource is refused at the token endpoint', async () => {
  const deps = makeDeps();
  const client = makeClient(deps);
  const { clientId, tokens } = await connect(deps, client);
  const refused = await client.request('POST', '/token', {
    form: {
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token,
      client_id: clientId,
      resource: 'https://librarian.thingelstad.com/mcp'
    }
  });
  assert.equal(refused.status, 400);
  assert.equal(refused.json.error, 'invalid_target');
});

test('refresh rotates; a reused token within the grace is refused, later it ends the connection', async (t) => {
  const deps = makeDeps();
  const client = makeClient(deps);
  const { clientId, tokens } = await connect(deps, client);
  const refresh = (token) =>
    client.request('POST', '/token', {
      form: { grant_type: 'refresh_token', refresh_token: token, client_id: clientId }
    });
  const next = await refresh(tokens.refresh_token);
  assert.equal(next.status, 200);
  assert.notEqual(next.json.refresh_token, tokens.refresh_token);
  const reused = await refresh(tokens.refresh_token);
  assert.equal(reused.status, 400);
  assert.equal(reused.json.error, 'invalid_grant');
  // The rotated one still works: a quick retry did not end the connection.
  const third = await refresh(next.json.refresh_token);
  assert.equal(third.status, 200);

  // Past the grace, reuse revokes the connection.
  const realNow = Date.now;
  t.after(() => {
    Date.now = realNow;
  });
  Date.now = () => realNow() + 120_000;
  const stale = await refresh(next.json.refresh_token);
  assert.equal(stale.status, 400);
  const after = await refresh(third.json.refresh_token);
  assert.equal(after.status, 400);
});

test('a lapsed member is refused at the nine-day refresh; the owner never is', async (t) => {
  const deps = makeDeps();
  const client = makeClient(deps);
  const { clientId, tokens } = await connect(deps, client, { email: 'reader@example.com' });
  deps.membership = async () => 'unsubscribed';
  const realNow = Date.now;
  t.after(() => {
    Date.now = realNow;
  });
  Date.now = () => realNow() + 10 * 86400_000;
  const refused = await client.request('POST', '/token', {
    form: { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId }
  });
  assert.equal(refused.status, 400);
  assert.equal(refused.json.error, 'invalid_grant');

  Date.now = realNow;
  const ownerDeps = makeDeps();
  const ownerClient = makeClient(ownerDeps);
  const owner = await connect(ownerDeps, ownerClient, { email: 'jamie@thingelstad.com' });
  ownerDeps.membership = async () => {
    throw new Error('never asked');
  };
  Date.now = () => realNow() + 10 * 86400_000;
  const kept = await ownerClient.request('POST', '/token', {
    form: { grant_type: 'refresh_token', refresh_token: owner.tokens.refresh_token, client_id: owner.clientId }
  });
  assert.equal(kept.status, 200);
});

test('the token endpoint takes public clients only', async () => {
  const deps = makeDeps();
  const client = makeClient(deps);
  const secret = await client.request('POST', '/token', {
    form: { grant_type: 'refresh_token', refresh_token: 'mcp_rt_x', client_id: 'dcr_x', client_secret: 'no' }
  });
  assert.equal(secret.status, 401);
  assert.equal(secret.json.error, 'invalid_client');
  const json = await client.request('POST', '/token', { json: { grant_type: 'refresh_token' } });
  assert.equal(json.status, 400);
});

test('registration checks the metadata', async () => {
  const client = makeClient(makeDeps());
  const bad = [
    { redirect_uris: ['http://example.com/cb'] },
    { redirect_uris: ['javascript:alert(1)'] },
    { redirect_uris: ['https://example.com/cb#frag'] },
    { redirect_uris: ['https://example.com/cb'], token_endpoint_auth_method: 'client_secret_basic' },
    { redirect_uris: ['https://example.com/cb'], application_type: 'service' },
    { redirect_uris: [] }
  ];
  for (const body of bad) {
    const reply = await client.request('POST', '/register', { json: body });
    assert.equal(reply.status, 400, JSON.stringify(body));
    assert.equal(reply.json.error, 'invalid_client_metadata');
  }
  const ok = await client.request('POST', '/register', {
    json: { client_name: 'Desktop', redirect_uris: ['http://localhost:5000/cb', 'cursor://anysphere/cb'] }
  });
  assert.equal(ok.status, 201);
  assert.match(ok.json.client_id, /^dcr_/);
  assert.equal(ok.json.token_endpoint_auth_method, 'none');
});

test('a client ID metadata document is fetched, checked and cached', async () => {
  const documentUrl = 'https://client.example.com/oauth/client.json';
  let fetches = 0;
  const deps = makeDeps({
    fetchImpl: async (url, options) => {
      fetches += 1;
      assert.equal(String(url), documentUrl);
      assert.equal(options.redirect, 'error');
      return new Response(
        JSON.stringify({
          client_id: documentUrl,
          client_name: 'Example Client',
          redirect_uris: ['https://client.example.com/cb'],
          token_endpoint_auth_method: 'none'
        }),
        { headers: { 'content-type': 'application/json' } }
      );
    }
  });
  const client = makeClient(deps);
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: documentUrl,
    redirect_uri: 'https://client.example.com/cb',
    code_challenge: pkce().challenge,
    code_challenge_method: 'S256'
  });
  const page = await client.request('GET', `/authorize?${query}`);
  assert.equal(page.status, 200);
  assert.match(page.text, /Example Client/);
  assert.match(page.text, /client\.example\.com/);
  await client.request('GET', `/authorize?${query}`);
  assert.equal(fetches, 1);

  for (const id of [
    'https://localhost/c.json',
    'https://10.0.0.1/c.json',
    'https://example.com/',
    'http://example.com/c.json'
  ]) {
    const refused = await client.request(
      'GET',
      `/authorize?${new URLSearchParams({ ...Object.fromEntries(query), client_id: id })}`
    );
    assert.equal(refused.status, 400, id);
  }
});

test('a metadata document that prefers private_key_jwt but supports none connects as public', async () => {
  const documentUrl = 'https://chatgpt.example.com/oauth/client.json';
  const documentFor = (extra) => ({
    client_id: documentUrl,
    client_name: 'ChatGPT',
    redirect_uris: ['https://chatgpt.example.com/connector_platform_oauth_redirect'],
    token_endpoint_auth_method: 'private_key_jwt',
    ...extra
  });
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: documentUrl,
    redirect_uri: 'https://chatgpt.example.com/connector_platform_oauth_redirect',
    code_challenge: pkce().challenge,
    code_challenge_method: 'S256'
  });
  // The shape chatgpt.com/oauth/client.json served on 2026-12-06.
  const accepting = makeClient(
    makeDeps({
      fetchImpl: async () =>
        Response.json(documentFor({ token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'] }))
    })
  );
  const page = await accepting.request('GET', `/authorize?${query}`);
  assert.equal(page.status, 200);
  assert.match(page.text, /ChatGPT/);

  const refusing = makeClient(
    makeDeps({
      fetchImpl: async () => Response.json(documentFor({ token_endpoint_auth_methods_supported: ['private_key_jwt'] }))
    })
  );
  const refused = await refusing.request('GET', `/authorize?${query}`);
  assert.equal(refused.status, 400);
  assert.match(refused.text, /Only public clients/);
});

test('the forms refuse a post from another site', async () => {
  const deps = makeDeps();
  const client = makeClient(deps);
  const registered = await client.request('POST', '/register', {
    json: { client_name: 'R', redirect_uris: ['https://example.com/cb'] }
  });
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: registered.json.client_id,
    redirect_uri: 'https://example.com/cb',
    code_challenge: pkce().challenge,
    code_challenge_method: 'S256'
  });
  const page = await client.request('GET', `/authorize?${query}`);
  const flow = hiddenFlow(page.text);
  const forged = await client.request('POST', '/authorize/email', {
    form: { flow, email: 'reader@example.com' },
    headers: { origin: 'https://evil.example' }
  });
  assert.equal(forged.status, 403);
  assert.equal(deps.sent.length, 0);
});

test('wrong codes are counted for each code, and too many end the sign-in', async () => {
  const deps = makeDeps();
  const client = makeClient(deps);
  const registered = await client.request('POST', '/register', {
    json: { client_name: 'X', redirect_uris: ['https://example.com/cb'] }
  });
  const { challenge } = pkce();
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: registered.json.client_id,
    redirect_uri: 'https://example.com/cb',
    code_challenge: challenge,
    code_challenge_method: 'S256'
  });
  const start = await client.request('GET', `/authorize?${query}`);
  const flow = hiddenFlow(start.text);
  const wrongFor = (code) => (code === '000000' ? '111111' : '000000');
  const email = { form: { flow, email: 'reader@example.com' } };

  // Four wrong tries on the first code, then another code in the same flow.
  await client.request('POST', '/authorize/email', email);
  for (let n = 0; n < 4; n += 1) {
    const wrong = await client.request('POST', '/authorize/code', {
      form: { flow, code: wrongFor(deps.sent.at(-1).code) }
    });
    assert.match(wrong.text, /not right/);
  }
  await client.request('POST', '/authorize/change', { form: { flow } });
  await client.request('POST', '/authorize/email', email);
  assert.equal(deps.sent.length, 2);

  // The new code has its own five tries: four wrong, then the right one.
  for (let n = 0; n < 4; n += 1) {
    const wrong = await client.request('POST', '/authorize/code', {
      form: { flow, code: wrongFor(deps.sent.at(-1).code) }
    });
    assert.match(wrong.text, /not right/);
  }
  const right = await client.request('POST', '/authorize/code', { form: { flow, code: deps.sent.at(-1).code } });
  assert.equal(right.status, 303);

  // A sixth try on one code ends the flow, the right code included.
  const other = makeClient(deps);
  const again = await other.request('GET', `/authorize?${query}`);
  const second = hiddenFlow(again.text);
  await other.request('POST', '/authorize/email', { form: { flow: second, email: 'other@example.com' } });
  const code = deps.sent.at(-1).code;
  for (let n = 0; n < 5; n += 1) {
    await other.request('POST', '/authorize/code', { form: { flow: second, code: wrongFor(code) } });
  }
  const spent = await other.request('POST', '/authorize/code', { form: { flow: second, code } });
  assert.equal(spent.status, 400);
  assert.match(spent.text, /Too many wrong codes/);
  const gone = await other.request('POST', '/authorize/code', { form: { flow: second, code } });
  assert.notEqual(gone.status, 303);
});
