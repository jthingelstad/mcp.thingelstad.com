import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { memoryStore } from '../src/store.mjs';
import { listConnections, refundCall, spendCall } from '../src/records.mjs';
import { ClientError, resolveClient } from '../src/oauth/clients.mjs';

test('a refund after midnight goes back to the hour and day that were charged', async () => {
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-06T23:59:59Z') });
  try {
    const store = memoryStore();
    const spent = await spendCall(store, 'a', ['reader']);
    assert.equal(spent.ok, true);
    mock.timers.setTime(Date.parse('2026-12-07T00:00:01Z'));
    await refundCall(store, spent);
    const counts = Object.fromEntries([...store.items.values()].map((item) => [`${item.pk} ${item.sk}`, item.count]));
    assert.deepEqual(counts, { 'count#hour#a 2026-12-06T23': 0, 'count#day#a 2026-12-06': 0 });
  } finally {
    mock.timers.reset();
  }
});

test('the owner spends only the hour, and a refused spend charges nothing to refund', async () => {
  const store = memoryStore();
  const owner = await spendCall(store, 'o', ['reader', 'owner']);
  assert.deepEqual(
    owner.windows.map((window) => window.pk),
    ['count#hour#o']
  );
  await refundCall(store, { ok: false });
  await refundCall(store, undefined);
  assert.equal([...store.items.values()].length, 1);
});

test('every connection is listed, past a hundred', async () => {
  const store = memoryStore();
  for (let index = 0; index < 150; index += 1) {
    await store.put({ pk: 'acct#a', sk: `conn#${String(index).padStart(3, '0')}`, connection: String(index) });
  }
  assert.equal((await listConnections(store, 'a')).length, 150);
});

test('a metadata document is read only up to its limit, and the rest is never pulled', async () => {
  let pulls = 0;
  const endless = new ReadableStream({
    pull(controller) {
      pulls += 1;
      controller.enqueue(new Uint8Array(4096).fill(32));
    }
  });
  const url = 'https://big.example.com/client.json';
  await assert.rejects(
    resolveClient(memoryStore(), url, { fetchImpl: async () => new Response(endless) }),
    (error) => error instanceof ClientError && /too large/.test(error.message)
  );
  assert.ok(pulls <= 8, `pulled ${pulls} chunks`);
  const declared = new Response('{}', { headers: { 'content-length': String(10 * 1024 * 1024) } });
  await assert.rejects(resolveClient(memoryStore(), url, { fetchImpl: async () => declared }), /too large/);
});
