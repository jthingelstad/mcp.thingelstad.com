// The one DynamoDB table (pk, sk, ttl). Everything else reads and writes
// through this small interface, so the tests run on memoryStore() with the
// same behaviour, conditions included.
import {
  DynamoDBClient,
  GetItemCommand,
  PutItemCommand,
  DeleteItemCommand,
  UpdateItemCommand,
  QueryCommand,
  BatchWriteItemCommand
} from '@aws-sdk/client-dynamodb';

export class ConditionFailed extends Error {}

const now = () => Math.floor(Date.now() / 1000);

function toAttr(value) {
  if (value === null || value === undefined) return { NULL: true };
  if (typeof value === 'string') return { S: value };
  if (typeof value === 'number') return { N: String(value) };
  if (typeof value === 'boolean') return { BOOL: value };
  if (Array.isArray(value)) return { L: value.map(toAttr) };
  return {
    M: Object.fromEntries(
      Object.entries(value)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => [k, toAttr(v)])
    )
  };
}

function fromAttr(attr) {
  if ('S' in attr) return attr.S;
  if ('N' in attr) return Number(attr.N);
  if ('BOOL' in attr) return attr.BOOL;
  if ('NULL' in attr) return null;
  if ('L' in attr) return attr.L.map(fromAttr);
  if ('M' in attr) return fromItem(attr.M);
  return undefined;
}

function toItem(record) {
  return toAttr(record).M;
}

function fromItem(item) {
  return item ? Object.fromEntries(Object.entries(item).map(([k, v]) => [k, fromAttr(v)])) : null;
}

// An item past its ttl may linger until DynamoDB sweeps it; it is gone here.
function live(item) {
  return item && !(typeof item.ttl === 'number' && item.ttl <= now()) ? item : null;
}

export function dynamoStore(table, client = new DynamoDBClient({ maxAttempts: 3 })) {
  const key = (pk, sk) => ({ pk: { S: pk }, sk: { S: sk } });
  return {
    async get(pk, sk) {
      const out = await client.send(new GetItemCommand({ TableName: table, Key: key(pk, sk), ConsistentRead: true }));
      return live(fromItem(out.Item));
    },
    async put(record, { ifAbsent = false } = {}) {
      try {
        await client.send(
          new PutItemCommand({
            TableName: table,
            Item: toItem(record),
            ...(ifAbsent ? { ConditionExpression: 'attribute_not_exists(pk)' } : {})
          })
        );
      } catch (error) {
        if (error?.name === 'ConditionalCheckFailedException') throw new ConditionFailed('exists');
        throw error;
      }
    },
    // Deletes and returns the item, or null when it was not there: a
    // single-use record (an authorization code) is spent exactly once.
    async take(pk, sk) {
      try {
        const out = await client.send(
          new DeleteItemCommand({
            TableName: table,
            Key: key(pk, sk),
            ConditionExpression: 'attribute_exists(pk)',
            ReturnValues: 'ALL_OLD'
          })
        );
        return live(fromItem(out.Attributes));
      } catch (error) {
        if (error?.name === 'ConditionalCheckFailedException') return null;
        throw error;
      }
    },
    async delete(pk, sk) {
      await client.send(new DeleteItemCommand({ TableName: table, Key: key(pk, sk) }));
    },
    // Deletes many rows, 25 to a request, retrying what DynamoDB hands back
    // unprocessed (one partition takes about 1,000 writes a second).
    async deleteMany(keys) {
      for (let start = 0; start < keys.length; start += 25) {
        let requests = keys.slice(start, start + 25).map(({ pk, sk }) => ({ DeleteRequest: { Key: key(pk, sk) } }));
        for (let attempt = 0; requests.length; attempt += 1) {
          if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, Math.min(1000, 50 * 2 ** attempt)));
          if (attempt > 6) throw new Error('deleteMany: rows left unprocessed');
          const out = await client.send(new BatchWriteItemCommand({ RequestItems: { [table]: requests } }));
          requests = out.UnprocessedItems?.[table] || [];
        }
      }
    },
    // Sets fields; with ifMissing, only when that field is not set yet.
    async update(pk, sk, fields, { ifMissing, ifExists = true } = {}) {
      const names = {};
      const values = {};
      const sets = Object.entries(fields).map(([field, value], index) => {
        names[`#f${index}`] = field;
        values[`:v${index}`] = toAttr(value);
        return `#f${index} = :v${index}`;
      });
      const conditions = [];
      if (ifExists) conditions.push('attribute_exists(pk)');
      if (ifMissing) {
        names['#missing'] = ifMissing;
        conditions.push('attribute_not_exists(#missing)');
      }
      try {
        const out = await client.send(
          new UpdateItemCommand({
            TableName: table,
            Key: key(pk, sk),
            UpdateExpression: `SET ${sets.join(', ')}`,
            ExpressionAttributeNames: names,
            ExpressionAttributeValues: values,
            ...(conditions.length ? { ConditionExpression: conditions.join(' AND ') } : {}),
            ReturnValues: 'ALL_NEW'
          })
        );
        return fromItem(out.Attributes);
      } catch (error) {
        if (error?.name === 'ConditionalCheckFailedException') throw new ConditionFailed('condition');
        throw error;
      }
    },
    // Adds by to a counter, refusing (null) when that would pass max. A row
    // past its ttl that DynamoDB has not swept yet is gone, as it is to get():
    // the count starts again, with the new ttl.
    async increment(pk, sk, { by = 1, max, ttl }) {
      const limited = max !== undefined && by > 0;
      const names = { '#n': 'count', '#ttl': 'ttl' };
      for (let attempt = 0; attempt < 4; attempt += 1) {
        try {
          const out = await client.send(
            new UpdateItemCommand({
              TableName: table,
              Key: key(pk, sk),
              UpdateExpression: 'ADD #n :by SET #ttl = if_not_exists(#ttl, :ttl)',
              ExpressionAttributeNames: names,
              ExpressionAttributeValues: {
                ':by': { N: String(by) },
                ':ttl': { N: String(ttl) },
                ':now': { N: String(now()) },
                ...(limited ? { ':limit': { N: String(max - by) } } : {})
              },
              ConditionExpression: `(attribute_not_exists(#ttl) OR #ttl > :now)${
                limited ? ' AND (attribute_not_exists(#n) OR #n <= :limit)' : ''
              }`,
              ReturnValues: 'ALL_NEW',
              ReturnValuesOnConditionCheckFailure: 'ALL_OLD'
            })
          );
          return Number(out.Attributes.count.N);
        } catch (error) {
          if (error?.name !== 'ConditionalCheckFailedException') throw error;
          const old = fromItem(error.Item);
          // Still counting and at its limit (or nothing to read: refuse).
          if (!old || live(old)) return null;
          if (limited && by > max) return null;
        }
        // The row is past its ttl: replace it, unless someone else just did.
        try {
          await client.send(
            new PutItemCommand({
              TableName: table,
              Item: toItem({ pk, sk, count: by, ttl }),
              ExpressionAttributeNames: { '#ttl': 'ttl' },
              ExpressionAttributeValues: { ':now': { N: String(now()) } },
              ConditionExpression: 'attribute_not_exists(pk) OR #ttl <= :now'
            })
          );
          return by;
        } catch (error) {
          if (error?.name !== 'ConditionalCheckFailedException') throw error;
        }
      }
      return null;
    },
    // DynamoDB applies Limit before this filter drops rows past their ttl, so
    // one page can be all expired rows with more after it: read on until
    // limit live rows are found or the partition ends. limit: Infinity reads
    // every live row. An empty prefix reads the whole partition: DynamoDB
    // refuses begins_with on an empty string.
    async query(pk, prefix, { limit = 100, newestFirst = false } = {}) {
      const found = [];
      let ExclusiveStartKey;
      do {
        const out = await client.send(
          new QueryCommand({
            TableName: table,
            KeyConditionExpression: prefix ? 'pk = :pk AND begins_with(sk, :prefix)' : 'pk = :pk',
            ExpressionAttributeValues: { ':pk': { S: pk }, ...(prefix ? { ':prefix': { S: prefix } } : {}) },
            ScanIndexForward: !newestFirst,
            Limit: Math.min(limit, 500),
            ...(ExclusiveStartKey ? { ExclusiveStartKey } : {})
          })
        );
        for (const item of (out.Items || []).map(fromItem)) {
          if (live(item) && found.length < limit) found.push(item);
        }
        ExclusiveStartKey = out.LastEvaluatedKey;
      } while (ExclusiveStartKey && found.length < limit);
      return found;
    }
  };
}

/** The same interface in memory, for tests and local runs. */
export function memoryStore() {
  const items = new Map();
  const k = (pk, sk) => `${pk}\u0000${sk}`;
  const copy = (value) => (value ? structuredClone(value) : null);
  return {
    items,
    async get(pk, sk) {
      return copy(live(items.get(k(pk, sk))));
    },
    async put(record, { ifAbsent = false } = {}) {
      if (ifAbsent && live(items.get(k(record.pk, record.sk)))) throw new ConditionFailed('exists');
      items.set(k(record.pk, record.sk), copy(record));
    },
    async take(pk, sk) {
      const item = live(items.get(k(pk, sk)));
      items.delete(k(pk, sk));
      return copy(item);
    },
    async delete(pk, sk) {
      items.delete(k(pk, sk));
    },
    async deleteMany(keys) {
      for (const { pk, sk } of keys) items.delete(k(pk, sk));
    },
    async update(pk, sk, fields, { ifMissing, ifExists = true } = {}) {
      const item = live(items.get(k(pk, sk)));
      if (ifExists && !item) throw new ConditionFailed('condition');
      if (ifMissing && item && item[ifMissing] !== undefined) throw new ConditionFailed('condition');
      const next = { ...(item || { pk, sk }), ...copy(fields) };
      items.set(k(pk, sk), next);
      return copy(next);
    },
    async increment(pk, sk, { by = 1, max, ttl }) {
      const item = live(items.get(k(pk, sk))) || { pk, sk, count: 0, ttl };
      if (max !== undefined && by > 0 && item.count + by > max) return null;
      item.count += by;
      items.set(k(pk, sk), item);
      return item.count;
    },
    async query(pk, prefix, { limit = 100, newestFirst = false } = {}) {
      const found = [...items.values()].filter((item) => item.pk === pk && item.sk.startsWith(prefix) && live(item));
      found.sort((a, b) => (a.sk < b.sk ? -1 : a.sk > b.sk ? 1 : 0));
      if (newestFirst) found.reverse();
      return found.slice(0, limit).map(copy);
    }
  };
}
