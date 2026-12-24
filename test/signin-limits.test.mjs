// How many codes an hour: five for one address from one requesting IP, twenty
// for one address from everywhere, twenty from one IP for any address.
import test from 'node:test';
import assert from 'node:assert/strict';
import { SIGNIN_CODES_PER_ADDRESS, SIGNIN_CODES_PER_IP, SIGNIN_CODES_PER_PLACE } from '../src/config.mjs';
import { hiddenFlow, makeClient, makeDeps, pkce } from './support/harness.mjs';

const READER = 'reader@example.com';
const TOO_MANY = /Too many codes for that address this hour/;

// One browser, with its sign-in under way; ask() asks for a code from an IP.
async function browser(deps) {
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
  const flow = hiddenFlow((await client.request('GET', `/authorize?${query}`)).text);
  return (email, ip) =>
    client.request('POST', '/authorize/email', {
      form: { flow, email },
      headers: ip ? { 'cloudfront-viewer-address': `${ip}:50000` } : {}
    });
}

const sentTo = (deps, email) => deps.sent.filter((message) => message.to === email).length;

test('the limits are the ones Jamie approved', () => {
  assert.equal(SIGNIN_CODES_PER_PLACE, 5);
  assert.equal(SIGNIN_CODES_PER_ADDRESS, 20);
  assert.equal(SIGNIN_CODES_PER_IP, 20);
});

test('a stranger who spends five codes for an address does not stop its reader elsewhere', async () => {
  const deps = makeDeps();
  const stranger = await browser(deps);
  for (let i = 0; i < 5; i += 1) {
    assert.doesNotMatch((await stranger(READER, '198.51.100.7')).text, TOO_MANY);
  }
  assert.equal(sentTo(deps, READER), 5);
  // The stranger's sixth is refused and nothing is sent.
  const sixth = await stranger(READER, '198.51.100.7');
  assert.match(sixth.text, TOO_MANY);
  assert.equal(sentTo(deps, READER), 5);
  // The reader, at home, still gets a code, and five of them.
  const reader = await browser(deps);
  for (let i = 0; i < 5; i += 1) {
    assert.doesNotMatch((await reader(READER, '203.0.113.9')).text, TOO_MANY);
  }
  assert.equal(sentTo(deps, READER), 10);
  assert.match((await reader(READER, '203.0.113.9')).text, TOO_MANY);
});

test('the sixth code in an hour for one address from the same IP is refused', async () => {
  const deps = makeDeps();
  const ask = await browser(deps);
  for (let i = 0; i < 5; i += 1) await ask(READER, '2001:db8::1');
  assert.equal(sentTo(deps, READER), 5);
  const sixth = await ask(READER, '2001:db8::1');
  assert.equal(sixth.status, 200);
  assert.match(sixth.text, TOO_MANY);
  assert.equal(sentTo(deps, READER), 5);
  // Another address from the same IP is not that address's business.
  assert.doesNotMatch((await ask('paid@example.com', '2001:db8::1')).text, TOO_MANY);
  assert.equal(sentTo(deps, 'paid@example.com'), 1);
});

test('the twenty-first code in an hour for one address is refused from any IP', async () => {
  const deps = makeDeps();
  const ask = await browser(deps);
  for (const ip of ['192.0.2.1', '192.0.2.2', '192.0.2.3', '192.0.2.4']) {
    for (let i = 0; i < 5; i += 1) assert.doesNotMatch((await ask(READER, ip)).text, TOO_MANY);
  }
  assert.equal(sentTo(deps, READER), 20);
  for (const ip of ['192.0.2.5', '192.0.2.1', '']) {
    assert.match((await ask(READER, ip)).text, TOO_MANY);
  }
  assert.equal(sentTo(deps, READER), 20);
  // The refusals read the same as the per-place one, and another address is untouched.
  assert.doesNotMatch((await ask('paid@example.com', '192.0.2.5')).text, TOO_MANY);
});

test('a refusal at the place takes nothing from the address ceiling', async () => {
  const deps = makeDeps();
  const ask = await browser(deps);
  // One IP asks fifteen times: five sent, and only five counted for the address.
  for (let i = 0; i < 15; i += 1) await ask(READER, '192.0.2.50');
  assert.equal(sentTo(deps, READER), 5);
  for (const ip of ['192.0.2.51', '192.0.2.52', '192.0.2.53']) {
    for (let i = 0; i < 5; i += 1) assert.doesNotMatch((await ask(READER, ip)).text, TOO_MANY);
  }
  assert.equal(sentTo(deps, READER), 20);
});

test('a request with no viewer address is one place: five an hour, as before', async () => {
  const deps = makeDeps();
  const ask = await browser(deps);
  for (let i = 0; i < 5; i += 1) assert.doesNotMatch((await ask(READER)).text, TOO_MANY);
  assert.match((await ask(READER)).text, TOO_MANY);
  assert.equal(sentTo(deps, READER), 5);
});

test('one IP still gets twenty sign-ins an hour, whatever the addresses', async () => {
  const deps = makeDeps();
  const ask = await browser(deps);
  for (let i = 0; i < 20; i += 1) {
    assert.doesNotMatch((await ask(`reader${i}@example.com`, '192.0.2.77')).text, /Too many/);
  }
  assert.match((await ask('reader20@example.com', '192.0.2.77')).text, /Too many sign-ins from here this hour/);
  assert.equal(deps.sent.length, 20);
});

test('a stranger is refused at the same counts as a subscriber', async () => {
  const deps = makeDeps();
  const ask = await browser(deps);
  for (let i = 0; i < 5; i += 1) assert.doesNotMatch((await ask('lapsed@example.com', '192.0.2.90')).text, TOO_MANY);
  assert.match((await ask('lapsed@example.com', '192.0.2.90')).text, TOO_MANY);
  assert.equal(deps.sent.length, 0);
});
