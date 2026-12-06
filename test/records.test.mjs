import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { memoryStore } from '../src/store.mjs';
import { refundCall, spendCall } from '../src/records.mjs';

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
