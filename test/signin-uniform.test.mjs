// The sign-in page never says whether an address subscribes to The Weekly
// Thing. These tests hold the rest of what an observer can read to the same
// rule: how long the answer takes, and what a wrong code is told later.
import test from 'node:test';
import assert from 'node:assert/strict';
import { SIGNIN_FLOOR_MS } from '../src/config.mjs';
import { hiddenFlow, makeClient, makeDeps, pkce } from './support/harness.mjs';

const SUBSCRIBER = 'reader@example.com';
const STRANGER = 'lapsed@example.com';

async function start(deps) {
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
  return { client, flow: hiddenFlow(page.text) };
}

// A page with what differs between two readers by design taken out.
const shape = (reply, flow, email) => ({
  status: reply.status,
  location: reply.headers.location,
  text: reply.text.replaceAll(flow, 'FLOW').replaceAll(email, 'EMAIL')
});

async function timed(run) {
  const started = performance.now();
  const reply = await run();
  return { reply, ms: performance.now() - started };
}

test('asking for a code answers at the same floor whether or not the address subscribes', async () => {
  const FLOOR = 200;
  const SEND = 60;
  const deps = makeDeps({ signinFloorMs: FLOOR });
  const send = deps.sendCode;
  deps.sendCode = async (message) => {
    await new Promise((resolve) => setTimeout(resolve, SEND));
    return send(message);
  };
  const ask = async (email) => {
    const { client, flow } = await start(deps);
    const { reply, ms } = await timed(() => client.request('POST', '/authorize/email', { form: { flow, email } }));
    return { ms, page: shape(reply, flow, email) };
  };
  const subscriber = await ask(SUBSCRIBER);
  assert.equal(deps.sent.length, 1);
  const stranger = await ask(STRANGER);
  assert.equal(deps.sent.length, 1);
  // The same page, and neither answers before the floor (timers may fire a
  // millisecond or two early). Without the floor the stranger's answer came
  // SEND milliseconds sooner than the subscriber's.
  assert.deepEqual(stranger.page, subscriber.page);
  assert.ok(subscriber.ms >= FLOOR - 5, `subscriber answered in ${subscriber.ms} ms`);
  assert.ok(stranger.ms >= FLOOR - 5, `stranger answered in ${stranger.ms} ms`);
});

test('the floor is on in production and off only where a test says so', () => {
  assert.ok(SIGNIN_FLOOR_MS >= 1000);
  assert.equal(makeDeps().signinFloorMs, 0);
});

test('a refusal that does not depend on the address does not wait for the floor', async () => {
  const deps = makeDeps({ signinFloorMs: 5000, turnstile: async () => ({ ok: false, reason: 'test' }) });
  const { client, flow } = await start(deps);
  const { reply, ms } = await timed(() =>
    client.request('POST', '/authorize/email', { form: { flow, email: SUBSCRIBER } })
  );
  assert.match(reply.text, /did not pass/);
  assert.ok(ms < 1000);
});

test('a wrong code is told the same thing, before and after fifteen minutes, subscriber or not', async (t) => {
  const deps = makeDeps();
  const realNow = Date.now;
  t.after(() => {
    Date.now = realNow;
  });
  const flows = {};
  for (const email of [SUBSCRIBER, STRANGER]) {
    const { client, flow } = await start(deps);
    await client.request('POST', '/authorize/email', { form: { flow, email } });
    flows[email] = { client, flow };
  }
  assert.equal(deps.sent.length, 1);
  const wrong = deps.sent[0].code === '000000' ? '111111' : '000000';
  const tryWrong = async (email) => {
    const { client, flow } = flows[email];
    return shape(await client.request('POST', '/authorize/code', { form: { flow, code: wrong } }), flow, email);
  };

  const early = { subscriber: await tryWrong(SUBSCRIBER), stranger: await tryWrong(STRANGER) };
  assert.match(early.subscriber.text, /That code is not right/);
  assert.deepEqual(early.stranger, early.subscriber);

  // Sixteen minutes on, the subscriber's code has expired. The stranger never
  // had one, and must not be told apart by a different message.
  Date.now = () => realNow() + 16 * 60_000;
  const late = { subscriber: await tryWrong(SUBSCRIBER), stranger: await tryWrong(STRANGER) };
  assert.match(late.subscriber.text, /That code has expired/);
  assert.deepEqual(late.stranger, late.subscriber);
});
