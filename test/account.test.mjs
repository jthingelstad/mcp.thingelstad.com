import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect, hiddenFlow, ISSUER, makeClient, makeDeps, pkce, rpc } from './support/harness.mjs';
import { deleteAccount } from '../src/account.mjs';
import { accountId } from '../src/records.mjs';

async function signIn(deps, client, email) {
  const start = await client.request('GET', '/account/');
  assert.match(start.text, /action="\/account\/email"/);
  const sent = await client.request('POST', '/account/email', { form: { email } });
  const flow = hiddenFlow(sent.text);
  assert.ok(flow, 'the code page carries the flow');
  const code = deps.sent.at(-1).code;
  const done = await client.request('POST', '/account/code', { form: { flow, code } });
  assert.equal(done.status, 303);
  assert.equal(done.headers.location, '/account/');
  return client.request('GET', '/account/');
}

const callsLeft = (deps, prefix) => [...deps.store.items.values()].filter((item) => String(item.pk).startsWith(prefix));

test('a reader signs in, sees a connection, and disconnecting it ends its token', async () => {
  const deps = makeDeps();
  const client = makeClient(deps);
  const { tokens } = await connect(deps, client, { email: 'reader@example.com' });
  assert.equal((await rpc(client, tokens.access_token, { id: 1, method: 'tools/list' })).status, 200);

  const browser = makeClient(deps);
  const dashboard = await signIn(deps, browser, 'reader@example.com');
  assert.match(dashboard.text, /Signed in as <strong>reader@example.com<\/strong>/);
  assert.match(dashboard.text, /Test Client/);
  const connection = /name="connection" value="([^"]+)"/.exec(dashboard.text)[1];

  const gone = await browser.request('POST', '/account/disconnect', { form: { connection } });
  assert.equal(gone.headers.location, '/account/?notice=disconnected');
  assert.match((await browser.request('GET', '/account/?notice=disconnected')).text, /Disconnected\./);
  assert.equal((await rpc(client, tokens.access_token, { id: 2, method: 'tools/list' })).status, 401);
});

test('an app set up by hand gives its settings, and only its owner may connect it', async () => {
  const deps = makeDeps();
  const owner = makeClient(deps);
  await signIn(deps, owner, 'reader@example.com');
  const redirectUri = 'https://agent.example.com/oauth/callback';
  const added = await owner.request('POST', '/account/add-app', {
    form: { name: 'My Agent', redirect_uri: redirectUri }
  });
  assert.equal(added.headers.location, '/account/?notice=app');
  const page = await owner.request('GET', '/account/?notice=app');
  const clientId = /<dt>Client ID<\/dt><dd><code>(dcr_[^<]+)<\/code>/.exec(page.text)[1];
  assert.match(page.text, new RegExp(`<dt>Token URL</dt><dd><code>${ISSUER}/token</code>`));

  const refusedApp = await owner.request('POST', '/account/add-app', {
    form: { name: 'Bad', redirect_uri: 'javascript:alert(1)' }
  });
  assert.equal(refusedApp.status, 200);
  assert.match(refusedApp.text, /not acceptable/);

  // Another reader tries to connect it.
  const other = makeClient(deps);
  const { challenge } = pkce();
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 's',
    resource: `${ISSUER}/mcp`
  });
  let step = await other.request('GET', `/authorize?${query}`);
  let flow = hiddenFlow(step.text);
  step = await other.request('POST', '/authorize/email', { form: { flow, email: 'someone@example.com' } });
  flow = hiddenFlow(step.text) || flow;
  step = await other.request('POST', '/authorize/code', { form: { flow, code: deps.sent.at(-1).code } });
  assert.equal(step.status, 403);
  assert.match(step.text, /belongs to another reader/);
  assert.equal(step.headers.location, undefined);

  // The owner consents, then deletes the app before it exchanges the code.
  const own = pkce();
  query.set('code_challenge', own.challenge);
  const consent = await owner.request('GET', `/authorize?${query}`);
  let ownStep = consent;
  let ownFlow = hiddenFlow(consent.text);
  if (/action="\/authorize\/email"/.test(consent.text)) {
    ownStep = await owner.request('POST', '/authorize/email', { form: { flow: ownFlow, email: 'reader@example.com' } });
    ownFlow = hiddenFlow(ownStep.text) || ownFlow;
    ownStep = await owner.request('POST', '/authorize/code', { form: { flow: ownFlow, code: deps.sent.at(-1).code } });
  } else {
    ownStep = await owner.request('POST', '/authorize/allow', { form: { flow: ownFlow } });
  }
  const code = new URL(ownStep.headers.location).searchParams.get('code');
  assert.ok(code, 'the owner may connect the app');

  const deleted = await owner.request('POST', '/account/delete-app', { form: { client: clientId } });
  assert.equal(deleted.headers.location, '/account/?notice=app-deleted');
  assert.equal(callsLeft(deps, 'client#').length, 0);
  const late = await owner.request('POST', '/token', {
    form: {
      grant_type: 'authorization_code',
      code,
      client_id: clientId,
      redirect_uri: redirectUri,
      code_verifier: own.verifier,
      resource: `${ISSUER}/mcp`
    },
    headers: { origin: undefined }
  });
  assert.equal(late.status, 400);
  assert.equal(late.json.error, 'invalid_grant');
  assert.equal(callsLeft(deps, 'acct#').filter((item) => item.sk.startsWith('conn#')).length, 0);
});

test('deleting the account removes everything it held and signs out', async () => {
  const deps = makeDeps();
  const client = makeClient(deps);
  const { tokens } = await connect(deps, client, { email: 'reader@example.com' });
  await rpc(client, tokens.access_token, {
    id: 1,
    method: 'tools/call',
    params: { name: 'search_archive', arguments: { query: 'x' } }
  });
  const browser = makeClient(deps);
  await signIn(deps, browser, 'reader@example.com');
  await browser.request('POST', '/account/add-app', {
    form: { name: 'Mine', redirect_uri: 'https://a.example.com/cb' }
  });

  const page = await browser.request('GET', '/account/');
  assert.match(page.text, /any calls left over are hidden at once and expire within 45 days/);
  const unticked = await browser.request('POST', '/account/delete', { form: {} });
  assert.match(unticked.text, /Tick the box/);
  const done = await browser.request('POST', '/account/delete', { form: { confirm: 'yes' } });
  assert.equal(done.headers.location, '/account/?notice=deleted');
  assert.equal(callsLeft(deps, 'acct#').length, 0);
  // The app set up by hand goes; a self-registered client belongs to no account and stays.
  assert.deepEqual(
    callsLeft(deps, 'client#').map((item) => item.kind),
    ['dcr']
  );
  assert.equal(callsLeft(deps, 'session#').length, 0);
  assert.match((await browser.request('GET', '/account/?notice=deleted')).text, /Your account is deleted/);
  assert.equal((await rpc(client, tokens.access_token, { id: 2, method: 'tools/list' })).status, 401);
});

test('a call record too long for one request: access goes first, what is left stays hidden', async () => {
  const deps = makeDeps();
  const client = makeClient(deps);
  const { tokens } = await connect(deps, client, { email: 'heavy@example.com' });
  const browser = makeClient(deps);
  await signIn(deps, browser, 'heavy@example.com');
  const account = accountId('heavy@example.com');
  const old = '2026-11-01T12:00:00.000Z';
  await deps.store.put({ pk: `acct#${account}`, sk: `call#${old}#r1`, name: 'leftover_tool', argument_keys: [] });

  // No time for the call record at all: everything that grants access is gone anyway.
  assert.equal(await deleteAccount(deps.store, account, { budgetMs: 0 }), false);
  assert.deepEqual(
    callsLeft(deps, `acct#${account}`).map((item) => item.sk),
    [`call#${old}#r1`]
  );
  assert.equal(callsLeft(deps, 'session#').length, 0);
  assert.equal((await rpc(client, tokens.access_token, { id: 1, method: 'tools/list' })).status, 401);

  // The same address signs up again: the old account's calls are not its own.
  const again = await signIn(deps, makeClient(deps), 'heavy@example.com');
  assert.doesNotMatch(again.text, /leftover_tool/);
});

test('the account forms refuse a post from another site and an unknown step', async () => {
  const deps = makeDeps();
  const browser = makeClient(deps);
  const foreign = await browser.request('POST', '/account/email', {
    form: { email: 'reader@example.com' },
    headers: { origin: 'https://evil.example' }
  });
  assert.equal(foreign.status, 403);
  assert.equal(deps.sent.length, 0);
  assert.equal((await browser.request('POST', '/account/nothing', { form: {} })).status, 404);
});
