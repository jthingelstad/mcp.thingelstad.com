import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { makeZip } from '../tools/zip.mjs';

test('the zip is byte-for-byte the same for the same files, and readable', () => {
  const entries = [
    { name: 'index.js', data: Buffer.from('export const x = 1;\n'.repeat(200)) },
    { name: 'site/a.txt', data: Buffer.from('a') }
  ];
  const one = makeZip(entries);
  const two = makeZip(entries.map((entry) => ({ ...entry })));
  assert.ok(one.equals(two));
  // The central directory's end record says two entries.
  const end = one.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.equal(one.readUInt16LE(end + 10), 2);
  // The first entry inflates back to its bytes.
  const nameLength = one.readUInt16LE(26);
  const extraLength = one.readUInt16LE(28);
  const size = one.readUInt32LE(18);
  const method = one.readUInt16LE(8);
  const data = one.subarray(30 + nameLength + extraLength, 30 + nameLength + extraLength + size);
  const out = method === 8 ? zlib.inflateRawSync(data) : data;
  assert.ok(out.equals(entries[0].data));
});
