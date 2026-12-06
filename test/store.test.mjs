import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dynamoStore } from '../src/store.mjs';

const now = () => Math.floor(Date.now() / 1000);
const row = (sk, ttl) => ({ pk: { S: 'acct#a' }, sk: { S: sk }, ttl: { N: String(ttl) } });

test('a query reads past a page of expired rows that DynamoDB has not swept yet', async () => {
  const pages = [
    { Items: [row('call#1', now() - 10), row('call#2', now() - 10)], LastEvaluatedKey: { k: 1 } },
    { Items: [row('call#3', now() - 10)], LastEvaluatedKey: { k: 2 } },
    { Items: [row('conn#x', now() + 600), row('profile', now() + 600)] }
  ];
  const sent = [];
  const client = {
    async send(command) {
      sent.push(command.input);
      return pages[sent.length - 1];
    }
  };
  const store = dynamoStore('t', client);
  const rows = await store.query('acct#a', '', { limit: 2 });
  assert.deepEqual(
    rows.map((item) => item.sk),
    ['conn#x', 'profile']
  );
  assert.equal(sent.length, 3);
  assert.deepEqual(sent[1].ExclusiveStartKey, { k: 1 });
  // And it stops reading once it has enough.
  const first = await dynamoStore('t', {
    async send() {
      return { Items: [row('a', now() + 60), row('b', now() + 60)], LastEvaluatedKey: { k: 9 } };
    }
  }).query('acct#a', '', { limit: 2 });
  assert.equal(first.length, 2);
});

test('deleteMany sends 25 rows a request and retries what comes back unprocessed', async () => {
  const sent = [];
  const client = {
    async send(command) {
      const requests = command.input.RequestItems.t;
      sent.push(requests.length);
      // The first request has its last two rows throttled.
      return sent.length === 1 ? { UnprocessedItems: { t: requests.slice(-2) } } : {};
    }
  };
  const keys = Array.from({ length: 30 }, (_, index) => ({ pk: 'acct#a', sk: `call#${index}` }));
  await dynamoStore('t', client).deleteMany(keys);
  assert.deepEqual(sent, [25, 2, 5]);
});
