import test from 'node:test';
import assert from 'node:assert/strict';
import { LibrarianRejected, LibrarianUnavailable, makeLibrarian } from '../src/librarian.mjs';
import { fetchPhotos } from '../src/mcp/photos.mjs';
import { FLOW_COOKIE, startFlow } from '../src/signin.mjs';
import { memoryStore } from '../src/store.mjs';

const credentials = async () => ({ accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret' });
const call = { caller: { account: 'a' }, maxChars: 48000, serverVersion: 'test' };

test('a Librarian call never waits past the request deadline', async () => {
  let fetched = 0;
  const hang = (_url, { signal }) => {
    fetched += 1;
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  };
  const librarian = makeLibrarian({ endpoint: 'https://librarian.example', credentials, fetchImpl: hang });
  const started = Date.now();
  await assert.rejects(
    librarian.call('search_archive', {}, { ...call, deadline: Date.now() + 1200 }),
    (error) => error instanceof LibrarianUnavailable && error.message === 'timeout'
  );
  assert.ok(Date.now() - started < 3000, 'gave up at the deadline, not at the 55-second cap');
  await assert.rejects(
    librarian.call('search_archive', {}, { ...call, deadline: Date.now() + 500 }),
    (error) => error instanceof LibrarianUnavailable && error.message === 'out_of_time'
  );
  assert.equal(fetched, 1, 'no request is sent with too little time left');
});

test('view_photo fetches nothing once the deadline has passed, and refunds', async () => {
  let fetched = 0;
  const result = await fetchPhotos(['https://www.thingelstad.com/uploads/2026/a.jpg'], {
    fetchImpl: async () => {
      fetched += 1;
      return new Response('', { status: 200 });
    },
    deadline: Date.now() - 1
  });
  assert.equal(fetched, 0);
  assert.equal(result.failure, 'unavailable');
  assert.match(result.refused[0].reason, /out of time/);
});

test('a redirect chain for one photo shares one timeout', async () => {
  const slowRedirect = (_url, { signal }) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(
        () =>
          resolve(
            new Response(null, { status: 302, headers: { location: 'https://www.thingelstad.com/uploads/next.jpg' } })
          ),
        800
      );
      signal.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(signal.reason);
      });
    });
  const started = Date.now();
  const result = await fetchPhotos(['https://www.thingelstad.com/uploads/2026/a.jpg'], {
    fetchImpl: slowRedirect,
    deadline: Date.now() + 1200
  });
  assert.ok(Date.now() - started < 1700, `took ${Date.now() - started} ms`);
  assert.equal(result.failure, 'unavailable');
});

test('starting another sign-in renews the flow cookie with the same value', async () => {
  const store = memoryStore();
  const first = await startFlow(store, { cookies: {} }, { kind: 'account' });
  const value = first.cookies[0].match(new RegExp(`^${FLOW_COOKIE}=([^;]+)`))[1];
  const second = await startFlow(store, { cookies: { [FLOW_COOKIE]: value } }, { kind: 'account' });
  assert.equal(second.cookies.length, 1);
  assert.match(second.cookies[0], new RegExp(`^${FLOW_COOKIE}=${value};.*Max-Age=1800`));
});

test('a 400 from tools/v1 is a rejection, not an outage', async () => {
  const answer = (status, body) => async () => new Response(JSON.stringify(body), { status });
  const rejecting = makeLibrarian({
    endpoint: 'https://librarian.example',
    credentials,
    fetchImpl: answer(400, { error: { code: 'bad_request', message: 'max_chars' } })
  });
  await assert.rejects(
    rejecting.call('search_archive', {}, call),
    (error) => error instanceof LibrarianRejected && error.message === 'status_400_bad_request'
  );
  const failing = makeLibrarian({ endpoint: 'https://librarian.example', credentials, fetchImpl: answer(502, {}) });
  await assert.rejects(failing.call('search_archive', {}, call), (error) => error instanceof LibrarianUnavailable);
});
