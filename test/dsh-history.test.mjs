import assert from 'node:assert/strict';
import { test } from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { decodeDshHistory } from '../src/dsh-history.mjs';

test('DSH history reads independent frames and only displays user messages and visible answers', () => {
  const cwd = process.cwd();
  const id = 'saved-dsh-1';
  const record = (type, data) => ({ type, data });
  const text = value => [{ type: 'text', text: value }];
  const frame = rows => zstdCompressSync(Buffer.from(rows.map(row => JSON.stringify(row)).join('\n') + '\n'));
  const encoded = Buffer.concat([
    frame([{ type: 'session', version: 4, id, cwd }]),
    frame([record('user/message', { role: 'user', content: text('Visible input'), source: { kind: 'user' } }),
      record('user/message', { role: 'user', content: text('Hidden input'), source: { kind: 'agent-instructions' } })]),
    frame([record('assistant/message', { message: { role: 'assistant', content: [
      { type: 'reasoning', text: 'Private reasoning' }, ...text('Answer\n  indented'),
    ] } })]),
    frame([{ type: 'turn/end' }]).subarray(0, 7),
  ]);
  assert.deepEqual(decodeDshHistory(encoded, true, id, cwd), [
    { role: 'user', text: 'Visible input' }, { role: 'assistant', text: 'Answer\n  indented' },
  ]);
  assert.equal(decodeDshHistory(encoded, true, id, cwd + '-different'), null);
  assert.equal(decodeDshHistory(encoded, true, 'different-id', cwd), null);
});
