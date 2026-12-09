import assert from 'node:assert/strict';
import { test } from 'node:test';
import { advance, conversation, conversationUrl, conversationCompleteness, stripAssistantLabel } from '../adapters/browser.mjs';

test('old assistant text is never attributed to an unconfirmed send', () => {
  const baseline = { users: 1, assistants: 1, reply: 'old', lastUser: 'previous' };
  assert.deepEqual(advance(baseline, baseline, 'new'), { changed: false, confirmed: false });
  assert.deepEqual(advance({ ...baseline, users: 2, lastUser: 'new' }, baseline, 'new'),
    { changed: false, confirmed: true });
  assert.deepEqual(advance({ ...baseline, users: 2, assistants: 2, lastUser: 'new' }, baseline, 'new'),
    { changed: true, confirmed: true });
});

test('a virtualized response must follow the matching new user message', () => {
  const baseline = { users: 4, assistants: 4, userId: 'u1', assistantId: 'a1', reply: 'old', lastUser: 'previous' };
  const rendered = { ...baseline, userId: 'u2', assistantId: 'a2', reply: 'new response', lastUser: 'hello\n world' };
  assert.deepEqual(advance(rendered, baseline, 'hello world'), { changed: true, confirmed: true });
  assert.deepEqual(advance(rendered, baseline, 'another message'), { changed: true, confirmed: false });
});

test('conversation matching rejects ambiguous redirects and unrelated sites', () => {
  assert.equal(conversation('https://gemini.google.com/u/2/app/abc', 'gemini'), 'abc');
  assert.equal(conversation('https://gemini.google.com/app', 'gemini'), null);
  assert.equal(conversation('https://chatgpt.com/c/abc', 'chatgpt'), 'abc');
  assert.equal(conversation('https://other.example/c/abc', 'chatgpt'), null);
  assert.equal(conversationUrl('https://gemini.google.com/u/2/app/abc/?foo=bar#section', 'gemini'),
    'https://gemini.google.com/u/2/app/abc');
  assert.equal(conversationUrl('https://chatgpt.com/g/g-p-example/c/abc', 'chatgpt'), 'https://chatgpt.com/g/g-p-example/c/abc');
  assert.equal(conversationUrl('https://chatgpt.com/share/abc', 'chatgpt'), null);
  assert.equal(conversationUrl('https://gemini.google.com:444/app/abc', 'gemini'), null);
  assert.equal(conversationUrl('https://user@gemini.google.com/app/abc', 'gemini'), null);
});

test('assistant accessibility labels never become history text', () => {
  assert.equal(stripAssistantLabel('ChatGPT 说：\n\n正文内容'), '正文内容');
  assert.equal(stripAssistantLabel('ChatGPT 说：'), '');
  assert.equal(stripAssistantLabel('Gemini said: hello'), 'hello');
  assert.equal(stripAssistantLabel('正常正文'), '正常正文');
});

test('history completeness reports missing assistant, streaming and virtualized bounds', () => {
  const pair = [{ role: 'user', text: 'q' }, { role: 'assistant', text: 'a' }];
  assert.deepEqual(conversationCompleteness({ messages: pair }), { complete: true });
  assert.deepEqual(conversationCompleteness({ messages: [], busy: true }),
    { complete: false, incomplete_reason: 'streaming' });
  assert.deepEqual(conversationCompleteness({ messages: [], pendingAssistants: 1 }),
    { complete: false, incomplete_reason: 'assistant_body_missing' });
  assert.deepEqual(conversationCompleteness({ messages: [] }),
    { complete: false, incomplete_reason: 'empty' });
  assert.deepEqual(conversationCompleteness({ messages: pair, reachedTop: false }),
    { complete: false, incomplete_reason: 'history_start_not_reached' });
  assert.deepEqual(conversationCompleteness({ messages: pair, reachedBottom: false }),
    { complete: false, incomplete_reason: 'history_end_not_reached' });
  assert.deepEqual(conversationCompleteness({ messages: [{ role: 'user', text: 'q' }] }),
    { complete: false, incomplete_reason: 'awaiting_assistant' });
});
