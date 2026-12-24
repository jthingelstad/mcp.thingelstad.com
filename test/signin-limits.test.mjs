// The one sign-in standard: how many codes an hour, and how many wrong codes a day.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as config from '../src/config.mjs';
import { network } from '../src/http.mjs';
import { limitAddress, saveAccount } from '../src/records.mjs';
import { hiddenFlow, makeClient, makeDeps, pkce } from './support/harness.mjs';

const READER = 'reader@example.com';
const TOO_MANY = /Too many codes for that address this hour/;

// One browser, with its sign-in under way.
async function signin(deps) {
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
  return { client, flow: hiddenFlow((await client.request('GET', `/authorize?${query}`)).text) };
}

// ask() asks for a code from an IP.
async function browser(deps) {
  const { client, flow } = await signin(deps);
  return (email, ip) =>
    client.request('POST', '/authorize/email', {
      form: { flow, email },
      headers: ip ? { 'cloudfront-viewer-address': `${ip}:50000` } : {}
    });
}

const sentTo = (deps, email) => deps.sent.filter((message) => message.to === email).length;

test('the limits are the one sign-in standard Jamie approved', () => {
  assert.equal(config.SIGNIN_CODE_SECONDS, 900);
  assert.equal(config.SIGNIN_CODE_ATTEMPTS, 5);
  assert.equal(config.SIGNIN_CODES_PER_PLACE, 5);
  assert.equal(config.SIGNIN_CODES_PER_ADDRESS, 20);
  assert.equal(config.SIGNIN_CODES_PER_NETWORK, 20);
  assert.equal(config.SIGNIN_CODES_NEW_ADDRESSES, 200);
  assert.equal(config.WRONG_CODES_PER_PLACE, 20);
  assert.equal(config.WRONG_CODES_PER_ADDRESS, 100);
});

test('a network is an IPv4 address or an IPv6 /64, however it is written', () => {
  assert.equal(network('192.0.2.7'), '192.0.2.7');
  assert.equal(network('2001:db8:5::1'), '2001:db8:5:0::/64');
  assert.equal(network('2001:DB8:5:0:a:b:c:d'), '2001:db8:5:0::/64');
  assert.notEqual(network('2001:db8:5:1::1'), network('2001:db8:5::1'));
});

test('a +tag, and dots at Gmail, are the same inbox', () => {
  assert.equal(limitAddress('reader+a@example.com'), 'reader@example.com');
  assert.equal(limitAddress('re.ader@example.com'), 're.ader@example.com');
  assert.equal(limitAddress('re.a.der+x@googlemail.com'), 'reader@gmail.com');
});

test('one IPv6 /64 is one network', async () => {
  const deps = makeDeps();
  const ask = await browser(deps);
  for (let i = 0; i < 5; i += 1) await ask(READER, `2001:db8:0:1::${i + 1}`);
  assert.match((await ask(READER, '2001:db8:0:1::99')).text, TOO_MANY);
  assert.doesNotMatch((await ask(READER, '2001:db8:0:2::1')).text, TOO_MANY);
});

test('two hundred codes an hour go to addresses with no account; a reader with one still gets theirs', async () => {
  const deps = makeDeps();
  await saveAccount(deps.store, { email: READER, status: 'active', entitlements: [] });
  const ask = await browser(deps);
  let place = 0;
  const from = () => `192.0.2.${Math.floor(place++ / 20) + 1}`;
  for (let i = 0; i < 200; i += 1) await ask(`new${i}@example.com`, from());
  assert.equal(deps.sent.length, 200);
  // Past it nothing goes, and the page does not say so.
  const over = await ask('new200@example.com', from());
  assert.doesNotMatch(over.text, /Too many/);
  assert.equal(sentTo(deps, 'new200@example.com'), 0);
  await ask(READER, from());
  assert.equal(sentTo(deps, READER), 1);
});

test('twenty wrong codes a day from one network stop there, right code or not; another network still signs in', async () => {
  const deps = makeDeps();
  const tryCodes = async (ip, count) => {
    const headers = { 'cloudfront-viewer-address': `${ip}:50000` };
    const { client, flow } = await signin(deps);
    await client.request('POST', '/authorize/email', { form: { flow, email: READER }, headers });
    const right = deps.sent.at(-1).code;
    const wrong = right === '000000' ? '111111' : '000000';
    for (let i = 0; i < count; i += 1) {
      await client.request('POST', '/authorize/code', { form: { flow, code: wrong }, headers });
    }
    return () => client.request('POST', '/authorize/code', { form: { flow, code: right }, headers });
  };
  for (let i = 0; i < 4; i += 1) await tryCodes('198.51.100.7', 5);
  const blocked = await (await tryCodes('198.51.100.7', 0))();
  assert.match(blocked.text, /Too many wrong codes for that address today/);
  const home = await (await tryCodes('203.0.113.9', 1))();
  assert.doesNotMatch(home.text, /wrong codes|not right/);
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
