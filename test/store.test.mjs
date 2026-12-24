import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dynamoStore, memoryStore } from '../src/store.mjs';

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
  // DynamoDB refuses begins_with on an empty string, so the whole partition is asked for by its key alone.
  assert.equal(sent[0].KeyConditionExpression, 'pk = :pk');
  assert.deepEqual(sent[0].ExpressionAttributeValues, { ':pk': { S: 'acct#a' } });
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

// A fake table of one row that answers increment's two commands as DynamoDB
// does: the update fails its condition (handing back the old row) when the
// row is past its ttl or at its limit, and the put replaces an expired row.
function counterTable(row) {
  const sent = [];
  const failed = (item) =>
    Object.assign(new Error('condition'), { name: 'ConditionalCheckFailedException', Item: item });
  const client = {
    row,
    sent,
    async send(command) {
      const input = command.input;
      sent.push(command.constructor.name);
      const at = Number(input.ExpressionAttributeValues[':now'].N);
      const current = client.row;
      const expired = current && Number(current.ttl.N) <= at;
      if (command.constructor.name === 'UpdateItemCommand') {
        assert.match(input.ConditionExpression, /attribute_not_exists\(#ttl\) OR #ttl > :now/);
        assert.equal(input.ReturnValuesOnConditionCheckFailure, 'ALL_OLD');
        const by = Number(input.ExpressionAttributeValues[':by'].N);
        const limit = input.ExpressionAttributeValues[':limit'];
        if (expired) throw failed(current);
        if (current && limit && Number(current.count.N) > Number(limit.N)) throw failed(current);
        client.row = {
          ...input.Key,
          count: { N: String((current ? Number(current.count.N) : 0) + by) },
          ttl: current ? current.ttl : input.ExpressionAttributeValues[':ttl']
        };
        return { Attributes: client.row };
      }
      assert.equal(command.constructor.name, 'PutItemCommand');
      assert.equal(input.ConditionExpression, 'attribute_not_exists(pk) OR #ttl <= :now');
      if (current && !expired) throw failed();
      client.row = input.Item;
      return {};
    }
  };
  return client;
}

const counterRow = (count, ttl) => ({
  pk: { S: 'count#code#f' },
  sk: { S: 'attempts' },
  count: { N: String(count) },
  ttl: { N: String(ttl) }
});

test('a counter past its ttl starts again in DynamoDB, as it does in the memory store', async () => {
  // Five wrong tries, then the row expired and DynamoDB has not swept it.
  const memory = memoryStore();
  memory.items.set('count#code#f\u0000attempts', { pk: 'count#code#f', sk: 'attempts', count: 5, ttl: now() - 10 });
  const table = counterTable(counterRow(5, now() - 10));
  const dynamo = dynamoStore('t', table);
  const next = { max: 5, ttl: now() + 600 };
  assert.equal(await memory.increment('count#code#f', 'attempts', next), 1);
  assert.equal(await dynamo.increment('count#code#f', 'attempts', next), 1);
  assert.deepEqual(table.sent, ['UpdateItemCommand', 'PutItemCommand']);
  // The new row carries the new ttl, not the expired one.
  assert.equal(Number(table.row.ttl.N), next.ttl);
  assert.equal(memory.items.get('count#code#f\u0000attempts').ttl, next.ttl);
  // And it counts on from there in both, to the limit and no further.
  for (const expected of [2, 3, 4, 5, null, null]) {
    assert.equal(await memory.increment('count#code#f', 'attempts', next), expected);
    assert.equal(await dynamo.increment('count#code#f', 'attempts', next), expected);
  }
  assert.equal(Number(table.row.count.N), 5);
});

test('a live counter at its limit is refused and nothing is replaced', async () => {
  const table = counterTable(counterRow(5, now() + 300));
  assert.equal(await dynamoStore('t', table).increment('count#code#f', 'attempts', { max: 5, ttl: now() + 600 }), null);
  assert.deepEqual(table.sent, ['UpdateItemCommand']);
  assert.equal(Number(table.row.count.N), 5);
  assert.ok(Number(table.row.ttl.N) <= now() + 300);
});

test('a refund reaches a live counter, and a counter that does not exist yet starts at one', async () => {
  const table = counterTable(counterRow(3, now() + 300));
  const store = dynamoStore('t', table);
  assert.equal(await store.increment('count#code#f', 'attempts', { by: -1, ttl: now() + 600 }), 2);
  const empty = counterTable(null);
  assert.equal(await dynamoStore('t', empty).increment('count#x', 'w', { max: 5, ttl: now() + 600 }), 1);
  assert.deepEqual(empty.sent, ['UpdateItemCommand']);
});

test('when another request replaces the expired counter first, this one counts on from it', async () => {
  const table = counterTable(counterRow(5, now() - 10));
  const send = table.send;
  let raced = false;
  table.send = async (command) => {
    // Between this request's failed update and its put, another request puts.
    if (command.constructor.name === 'PutItemCommand' && !raced) {
      raced = true;
      table.row = counterRow(1, now() + 600);
    }
    return send(command);
  };
  assert.equal(await dynamoStore('t', table).increment('count#code#f', 'attempts', { max: 5, ttl: now() + 600 }), 2);
  assert.deepEqual(table.sent, ['UpdateItemCommand', 'PutItemCommand', 'UpdateItemCommand']);
});
