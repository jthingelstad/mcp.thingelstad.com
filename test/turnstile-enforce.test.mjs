// Turnstile when the mode is enforce, as production runs: every way the check
// can fail refuses the sign-in form, and no code is made and no mail sent.
// The mode is read when config loads, so it is set before anything is imported.
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.MCP_TURNSTILE_MODE = 'enforce';
const { TURNSTILE_MODE } = await import('../src/config.mjs');
const { verifyTurnstile } = await import('../src/turnstile.mjs');
const { hiddenFlow, makeClient, makeDeps, pkce } = await import('./support/harness.mjs');

const READER = 'reader@example.com';
const REFUSED = /The check that you are a person did not pass/;
const good = (action) => ({ success: true, hostname: 'mcp.thingelstad.com', action });

// Deps whose Turnstile check is the real one, with siteverify answered here.
function enforcing(siteverify, overrides = {}) {
  const asked = [];
  const deps = makeDeps({
    turnstile: (params) =>
      verifyTurnstile({
        ...params,
        fetchImpl: async (url, init) => {
          asked.push({ url, form: Object.fromEntries(init.body) });
          return { json: async () => siteverify() };
        }
      }),
    ...overrides
  });
  deps.asked = asked;
  return deps;
}

async function authorizeForm(deps) {
  const client = makeClient(deps);
  const registered = await client.request('POST', '/register', {
    json: { client_name: 'X', redirect_uris: ['https://example.com/cb'] }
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
  return (token) =>
    client.request('POST', '/authorize/email', {
      form: { flow, email: READER, ...(token === undefined ? {} : { 'cf-turnstile-response': token }) },
      headers: { 'cloudfront-viewer-address': '203.0.113.9:50000' }
    });
}

async function accountForm(deps) {
  const client = makeClient(deps);
  await client.request('GET', '/account/');
  return (token) =>
    client.request('POST', '/account/email', {
      form: { email: READER, ...(token === undefined ? {} : { 'cf-turnstile-response': token }) }
    });
}

// Nothing was made of the request: no mail, no code on any sign-in under way.
function nothingSent(deps) {
  assert.equal(deps.sent.length, 0);
  const flows = [...deps.store.items.values()].filter((item) => item.pk.startsWith('pending#'));
  for (const flow of flows) assert.equal(flow.code_hash ?? null, null);
}

test('these tests run with Turnstile enforced', () => {
  assert.equal(TURNSTILE_MODE, 'enforce');
});

test('a token Turnstile accepts for this form and hostname sends the code', async () => {
  const deps = enforcing(() => good('mcp-signin'));
  const submit = await authorizeForm(deps);
  const reply = await submit('token-1');
  assert.doesNotMatch(reply.text, REFUSED);
  assert.equal(deps.sent.length, 1);
  assert.equal(deps.asked.length, 1);
  assert.equal(deps.asked[0].url, 'https://challenges.cloudflare.com/turnstile/v0/siteverify');
  assert.deepEqual(deps.asked[0].form, { secret: 'test', response: 'token-1', remoteip: '203.0.113.9' });
});

test('no token is refused without asking Turnstile, and no code is sent', async () => {
  const deps = enforcing(() => good('mcp-signin'));
  const submit = await authorizeForm(deps);
  for (const token of [undefined, '', 'x'.repeat(4097)]) {
    assert.match((await submit(token)).text, REFUSED);
  }
  assert.equal(deps.asked.length, 0);
  nothingSent(deps);
});

test('a token Turnstile rejects is refused, and no code is sent', async () => {
  const deps = enforcing(() => ({ success: false, 'error-codes': ['invalid-input-response'] }));
  const submit = await authorizeForm(deps);
  assert.match((await submit('forged')).text, REFUSED);
  assert.equal(deps.asked.length, 1);
  nothingSent(deps);
});

test('a token solved on another hostname is refused, and no code is sent', async () => {
  const deps = enforcing(() => ({ ...good('mcp-signin'), hostname: 'weekly.thingelstad.com' }));
  const submit = await authorizeForm(deps);
  assert.match((await submit('token-1')).text, REFUSED);
  nothingSent(deps);
});

test('a token solved for another form is refused, on both forms, and no code is sent', async () => {
  // The account form's token on the connect form, and the other way round.
  const connect = enforcing(() => good('mcp-account'));
  assert.match((await (await authorizeForm(connect))('token-1')).text, REFUSED);
  nothingSent(connect);
  const account = enforcing(() => good('mcp-signin'));
  assert.match((await (await accountForm(account))('token-1')).text, REFUSED);
  nothingSent(account);
  // Its own token passes the account form.
  const own = enforcing(() => good('mcp-account'));
  assert.doesNotMatch((await (await accountForm(own))('token-1')).text, REFUSED);
  assert.equal(own.sent.length, 1);
});

test('siteverify out of reach, or answering nonsense, is refused, and no code is sent', async () => {
  const down = enforcing(() => {
    throw new Error('connect ETIMEDOUT');
  });
  assert.match((await (await authorizeForm(down))('token-1')).text, REFUSED);
  nothingSent(down);
  const empty = enforcing(() => null);
  assert.match((await (await authorizeForm(empty))('token-1')).text, REFUSED);
  nothingSent(empty);
});

test('with no secret to ask with, the form is refused, and no code is sent', async () => {
  const deps = enforcing(() => good('mcp-signin'), {
    secrets: async () => ({ buttondown_api_key: 'test', turnstile_secret_key: '' })
  });
  assert.match((await (await authorizeForm(deps))('token-1')).text, REFUSED);
  assert.equal(deps.asked.length, 0);
  nothingSent(deps);
});

test('a refused check spends none of the address or IP limits', async () => {
  const deps = enforcing(() => ({ success: false }));
  const submit = await authorizeForm(deps);
  for (let i = 0; i < 30; i += 1) assert.match((await submit('forged')).text, REFUSED);
  assert.equal([...deps.store.items.values()].filter((item) => item.pk.startsWith('count#signin#')).length, 0);
});

test('each reason is told apart in the log, not to the reader', async () => {
  const check = (outcome, extra = {}) =>
    verifyTurnstile({
      token: 't',
      action: 'mcp-signin',
      secret: 's',
      fetchImpl: async () => ({ json: async () => outcome() }),
      ...extra
    });
  assert.deepEqual(await check(() => good('mcp-signin')), { ok: true });
  assert.equal((await check(() => good('mcp-signin'), { token: '' })).reason, 'missing');
  assert.equal((await check(() => good('mcp-signin'), { secret: '' })).reason, 'not_configured');
  assert.equal((await check(() => ({ success: false }))).reason, 'rejected');
  assert.equal((await check(() => ({ ...good('mcp-signin'), hostname: 'example.com' }))).reason, 'hostname');
  assert.equal((await check(() => good('mcp-account'))).reason, 'action');
  assert.equal(
    (
      await check(() => {
        throw new Error('down');
      })
    ).reason,
    'unreachable'
  );
});
